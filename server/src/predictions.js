const { getDb } = require('./db');
const { computeScorecard } = require('./scorecard');

const VALID_BUCKETS = ['0-5', '6-10', '11+'];
const BUCKET_INDEX = { '0-5': 0, '6-10': 1, '11+': 2 };

function bucketForRuns(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

function scoreBucket(predictedBucket, actualBucket) {
  const diff = Math.abs(BUCKET_INDEX[predictedBucket] - BUCKET_INDEX[actualBucket]);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

function submitPrediction({ matchId, userId, innings, over, bucket }) {
  const inn = Number(innings);
  const ov = Number(over);
  if (![1, 2].includes(inn) || !Number.isInteger(ov) || ov < 1) {
    const err = new Error('Valid innings (1 or 2) and over (>= 1) are required');
    err.status = 400;
    throw err;
  }
  if (!VALID_BUCKETS.includes(bucket)) {
    const err = new Error('bucket must be one of: 0-5, 6-10, 11+');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) {
    const err = new Error('Match not found');
    err.status = 404;
    throw err;
  }
  if (ov > match.overs_limit) {
    const err = new Error(`Over must be between 1 and ${match.overs_limit}`);
    err.status = 400;
    throw err;
  }

  const rawBalls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
  const scorecard = computeScorecard(match, rawBalls);

  if (inn < scorecard.currentInnings) {
    const err = new Error('Predictions for a completed innings are locked');
    err.status = 409;
    throw err;
  }

  const overAlreadyStarted = rawBalls.some((b) => b.innings === inn && b.over_num === ov);
  if (overAlreadyStarted || (inn === scorecard.currentInnings && ov < scorecard.activeInnings.currentOver)) {
    const err = new Error(`Predictions for innings ${inn}, over ${ov} are locked`);
    err.status = 409;
    throw err;
  }

  const existing = db
    .prepare('SELECT id FROM predictions WHERE match_id = ? AND user_id = ? AND innings = ? AND over_num = ?')
    .get(matchId, userId, inn, ov);
  if (existing) {
    const err = new Error('One prediction per fan per over is allowed');
    err.status = 409;
    throw err;
  }

  const now = new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO predictions (match_id, user_id, innings, over_num, bucket, points, scored, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, 0, ?)`
    )
    .run(matchId, userId, inn, ov, bucket, now);

  return {
    id: Number(result.lastInsertRowid),
    matchId,
    userId,
    innings: inn,
    over: ov,
    bucket,
    points: null,
    scored: false,
    createdAt: now,
  };
}

function scoreCompletedOver(matchId, innings, overNum) {
  const db = getDb();
  const rows = db
    .prepare('SELECT total_runs FROM balls WHERE match_id = ? AND innings = ? AND over_num = ?')
    .all(matchId, innings, overNum);
  const overRuns = rows.reduce((sum, r) => sum + r.total_runs, 0);
  const actualBucket = bucketForRuns(overRuns);

  const pending = db
    .prepare(
      'SELECT id, bucket FROM predictions WHERE match_id = ? AND innings = ? AND over_num = ? AND scored = 0'
    )
    .all(matchId, innings, overNum);

  if (pending.length === 0) return { scoredCount: 0, overRuns, actualBucket };

  const updateStmt = db.prepare('UPDATE predictions SET points = ?, scored = 1 WHERE id = ?');
  for (const p of pending) {
    const pts = scoreBucket(p.bucket, actualBucket);
    updateStmt.run(pts, p.id);
  }

  return { scoredCount: pending.length, overRuns, actualBucket };
}

function getLeaderboard(matchId) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT u.id AS userId, u.name,
              COALESCE(SUM(p.points), 0) AS points,
              COUNT(p.id) AS predictionsCount,
              SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS exactHits
       FROM predictions p
       JOIN users u ON u.id = p.user_id
       WHERE p.match_id = ?
       GROUP BY u.id, u.name
       ORDER BY points DESC, exactHits DESC, u.name ASC
       LIMIT 50`
    )
    .all(matchId);

  return rows.map((r, index) => ({
    rank: index + 1,
    userId: r.userId,
    name: r.name,
    points: Number(r.points || 0),
    predictionsCount: Number(r.predictionsCount || 0),
    exactHits: Number(r.exactHits || 0),
  }));
}

function getUserPredictions(matchId, userId) {
  const db = getDb();
  return db
    .prepare(
      `SELECT id, match_id AS matchId, innings, over_num AS over, bucket, points, scored, created_at AS createdAt
       FROM predictions
       WHERE match_id = ? AND user_id = ?
       ORDER BY innings DESC, over_num DESC`
    )
    .all(matchId, userId)
    .map((r) => ({ ...r, scored: Boolean(r.scored) }));
}

module.exports = {
  VALID_BUCKETS,
  bucketForRuns,
  scoreBucket,
  submitPrediction,
  scoreCompletedOver,
  getLeaderboard,
  getUserPredictions,
};
