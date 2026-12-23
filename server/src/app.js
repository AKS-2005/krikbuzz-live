const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const config = require('./config');
const { getDb } = require('./db');
const { authenticateToken, optionalAuth, requireAdmin, signup, login } = require('./auth');
const { formatBall, computeScorecard } = require('./scorecard');
const { submitPrediction, getLeaderboard, getUserPredictions } = require('./predictions');
const { moderateChatMessage, askMatch } = require('./ai');
const { WsHub } = require('./wsHub');
const { MatchSimulator } = require('./simulator');

class ChatRateLimiter {
  constructor(maxMessages = 5, windowMs = 10000) {
    this.maxMessages = maxMessages;
    this.windowMs = windowMs;
    this.buckets = new Map();
  }

  checkAndRecord(userId) {
    const now = Date.now();
    const timestamps = (this.buckets.get(userId) || []).filter((ts) => now - ts < this.windowMs);
    if (timestamps.length >= this.maxMessages) {
      this.buckets.set(userId, timestamps);
      return false;
    }
    timestamps.push(now);
    this.buckets.set(userId, timestamps);
    return true;
  }
}

function createApp(options = {}) {
  getDb();

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '256kb' }));

  const server = http.createServer(app);
  const wsHub = new WsHub();
  wsHub.attachToServer(server);

  const simulator = new MatchSimulator(wsHub, options.simulatorIntervalMs || config.simulatorIntervalMs);
  const chatRateLimiter = new ChatRateLimiter(5, 10000);

  // Health
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Auth
  app.post('/api/auth/signup', (req, res, next) => {
    try {
      const result = signup(req.body || {});
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/login', (req, res, next) => {
    try {
      const result = login(req.body || {});
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/auth/me', authenticateToken, (req, res) => {
    res.json({ user: req.user });
  });

  // Matches
  app.get('/api/matches', (_req, res) => {
    const db = getDb();
    const matches = db.prepare('SELECT * FROM matches ORDER BY created_at ASC').all();
    const enriched = matches.map((m) => {
      const balls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(m.id);
      const scorecard = computeScorecard(m, balls);
      return {
        ...scorecard,
        simulatorRunning: simulator.isRunning(m.id),
      };
    });
    res.json({ matches: enriched });
  });

  app.get('/api/matches/:id', (req, res) => {
    const db = getDb();
    const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    const balls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(match.id);
    const scorecard = computeScorecard(match, balls);
    const summaries = db
      .prepare('SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY innings ASC')
      .all(match.id)
      .map((s) => ({
        innings: s.innings,
        battingTeam: s.batting_team,
        totalRuns: s.total_runs,
        wickets: s.wickets,
        overs: s.overs,
        highlights: JSON.parse(s.highlights_json),
        createdAt: s.created_at,
      }));

    return res.json({
      match: {
        ...scorecard,
        simulatorRunning: simulator.isRunning(match.id),
      },
      inningsSummaries: summaries,
    });
  });

  // Balls replay
  app.get('/api/matches/:id/balls', (req, res) => {
    const db = getDb();
    const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    const since = Number(req.query.since || 0);
    const safeSince = Number.isFinite(since) ? since : 0;
    const rows = db
      .prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC')
      .all(req.params.id, safeSince);
    return res.json({ balls: rows.map(formatBall) });
  });

  // Predictions & Leaderboard
  app.post('/api/matches/:id/predictions', authenticateToken, (req, res, next) => {
    try {
      const { innings, over, bucket } = req.body || {};
      const prediction = submitPrediction({
        matchId: req.params.id,
        userId: req.user.id,
        innings,
        over,
        bucket,
      });
      res.status(201).json({ prediction });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/matches/:id/predictions/me', authenticateToken, (req, res) => {
    const predictions = getUserPredictions(req.params.id, req.user.id);
    res.json({ predictions });
  });

  app.get('/api/matches/:id/leaderboard', (req, res) => {
    const db = getDb();
    const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    return res.json({ leaderboard: getLeaderboard(req.params.id) });
  });

  // Fan Chat
  app.get('/api/matches/:id/chat', (req, res) => {
    const db = getDb();
    const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    const rows = db
      .prepare(
        `SELECT id, match_id AS matchId, user_id AS userId, user_name AS userName, text, created_at AS createdAt
         FROM chat_messages
         WHERE match_id = ?
         ORDER BY id DESC
         LIMIT 50`
      )
      .all(req.params.id)
      .reverse();
    return res.json({ messages: rows });
  });

  app.post('/api/matches/:id/chat', authenticateToken, async (req, res, next) => {
    try {
      const db = getDb();
      const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
      if (!match) {
        return res.status(404).json({ error: 'Match not found' });
      }
      const text = String(req.body?.text || '').trim();
      if (!text || text.length > 300) {
        return res.status(400).json({ error: 'text is required (1-300 chars)' });
      }

      if (!chatRateLimiter.checkAndRecord(req.user.id)) {
        return res.status(429).json({ error: 'Rate limit exceeded: max 5 messages per 10 seconds' });
      }

      const mod = await moderateChatMessage(text);
      if (!mod.allowed) {
        return res.status(422).json({ error: mod.reason || 'Message blocked by moderation' });
      }

      const now = new Date().toISOString();
      const result = db
        .prepare(
          `INSERT INTO chat_messages (match_id, user_id, user_name, text, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(req.params.id, req.user.id, req.user.name, text, now);

      const message = {
        id: Number(result.lastInsertRowid),
        matchId: req.params.id,
        userId: req.user.id,
        userName: req.user.name,
        text,
        createdAt: now,
      };

      wsHub.broadcast(req.params.id, { type: 'chat', message });
      return res.status(201).json({ message });
    } catch (err) {
      return next(err);
    }
  });

  // Ask the Match
  app.post('/api/matches/:id/ask', optionalAuth, async (req, res, next) => {
    try {
      const question = String(req.body?.question || '').trim();
      if (!question) {
        return res.status(400).json({ error: 'question is required' });
      }
      const answer = await askMatch(req.params.id, question);
      return res.json({ answer });
    } catch (err) {
      return next(err);
    }
  });

  // Admin simulator control
  app.post('/api/matches/:id/simulate', authenticateToken, requireAdmin, (req, res) => {
    const db = getDb();
    const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    const action = String(req.body?.action || 'step').toLowerCase();
    if (action === 'start') {
      simulator.start(req.params.id);
      return res.json({ status: 'started', running: true });
    }
    if (action === 'stop') {
      simulator.stop(req.params.id);
      return res.json({ status: 'stopped', running: false });
    }
    if (action === 'reset') {
      simulator.resetMatchCycle(req.params.id);
      return res.json({ status: 'reset', running: simulator.isRunning(req.params.id) });
    }
    const ball = simulator.step(req.params.id);
    return res.json({ status: 'stepped', ball, running: simulator.isRunning(req.params.id) });
  });

  // Serve built React frontend if present
  const clientDist = path.resolve(__dirname, '../../client/dist');
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get(/^(?!\/api\/|\/ws).*/, (_req, res) => {
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  // Error handler
  app.use((err, _req, res, _next) => {
    const status = err.status || 500;
    res.status(status).json({ error: err.message || 'Internal server error' });
  });

  if (options.startSimulator) {
    simulator.start('demo');
  }

  return { app, server, wsHub, simulator };
}

module.exports = { createApp, ChatRateLimiter };
