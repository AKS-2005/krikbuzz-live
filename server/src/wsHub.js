const { WebSocketServer, WebSocket } = require('ws');
const { getDb } = require('./db');
const { formatBall } = require('./scorecard');

class WsHub {
  constructor() {
    this.wss = new WebSocketServer({ noServer: true });
    this.rooms = new Map(); // matchId -> Set<WebSocket>
    this.setupWss();
  }

  setupWss() {
    this.wss.on('connection', (ws, req) => {
      const url = new URL(req.url, 'http://localhost');
      const matchId = url.searchParams.get('matchId') || 'demo';
      const sinceParam = url.searchParams.get('since');
      const sinceSeq = sinceParam !== null && sinceParam !== '' ? Number(sinceParam) : 0;

      ws.matchId = matchId;
      ws.lastSentSeq = Number.isFinite(sinceSeq) ? sinceSeq : 0;
      ws.isAlive = true;

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      // Replay missed balls in order synchronously before registering for live broadcasts
      if (sinceParam !== null && sinceParam !== '' && Number.isFinite(sinceSeq)) {
        const db = getDb();
        const missed = db
          .prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC')
          .all(matchId, sinceSeq);

        for (const row of missed) {
          const msg = { type: 'ball', ...formatBall(row) };
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(msg));
            ws.lastSentSeq = row.seq;
          }
        }
      }

      if (!this.rooms.has(matchId)) {
        this.rooms.set(matchId, new Set());
      }
      this.rooms.get(matchId).add(ws);

      ws.on('close', () => {
        const set = this.rooms.get(matchId);
        if (set) {
          set.delete(ws);
          if (set.size === 0) this.rooms.delete(matchId);
        }
      });

      ws.on('error', () => {
        const set = this.rooms.get(matchId);
        if (set) set.delete(ws);
      });
    });

    this.heartbeatTimer = setInterval(() => {
      for (const clients of this.rooms.values()) {
        for (const ws of clients) {
          if (!ws.isAlive) {
            ws.terminate();
            continue;
          }
          ws.isAlive = false;
          ws.ping();
        }
      }
    }, 30000);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  attachToServer(httpServer) {
    httpServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/ws') {
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.wss.emit('connection', ws, req);
        });
      } else {
        socket.destroy();
      }
    });
  }

  broadcast(matchId, payload) {
    const clients = this.rooms.get(matchId);
    if (!clients || clients.size === 0) return;

    const serialized = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (payload.type === 'ball' && typeof payload.seq === 'number') {
        if (payload.seq <= ws.lastSentSeq) continue;
        ws.lastSentSeq = payload.seq;
      }
      ws.send(serialized);
    }
  }

  close() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.wss.close();
  }
}

module.exports = { WsHub };
