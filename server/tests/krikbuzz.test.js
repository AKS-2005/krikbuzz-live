const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

const { resetDbForTests } = require('../src/db');
const { createApp } = require('../src/app');
const { bucketForRuns, scoreBucket } = require('../src/predictions');
const { computeScorecard } = require('../src/scorecard');

let appCtx;
let baseUrl;
let wsBaseUrl;
let tempDbPath;

async function reqJson(urlPath, options = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test.before(async () => {
  tempDbPath = path.join(os.tmpdir(), `krikbuzz-test-${Date.now()}.db`);
  resetDbForTests(tempDbPath);
  appCtx = createApp({ startSimulator: false });
  await new Promise((resolve) => {
    appCtx.server.listen(0, '127.0.0.1', () => {
      const addr = appCtx.server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (appCtx) {
    appCtx.simulator.stop('demo');
    appCtx.wsHub.close();
    await new Promise((resolve) => appCtx.server.close(resolve));
  }
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(tempDbPath + suffix)) {
      fs.unlinkSync(tempDbPath + suffix);
    }
  }
});

test('Unit: prediction bucket & scoring logic', () => {
  assert.equal(bucketForRuns(0), '0-5');
  assert.equal(bucketForRuns(5), '0-5');
  assert.equal(bucketForRuns(6), '6-10');
  assert.equal(bucketForRuns(10), '6-10');
  assert.equal(bucketForRuns(11), '11+');
  assert.equal(scoreBucket('6-10', '6-10'), 10);
  assert.equal(scoreBucket('0-5', '6-10'), 3);
  assert.equal(scoreBucket('11+', '6-10'), 3);
  assert.equal(scoreBucket('0-5', '11+'), 0);
});

test('Unit: scorecard ignores illegal balls in overs count', () => {
  const match = {
    id: 'm1',
    title: 'Test',
    team_a: 'India',
    team_b: 'Australia',
    team_a_short: 'IND',
    team_b_short: 'AUS',
    overs_limit: 5,
    status: 'live',
    current_innings: 1,
    cycle: 1,
  };
  const balls = [
    {
      id: 1,
      match_id: 'm1',
      seq: 1,
      innings: 1,
      over_num: 1,
      ball_in_over: 1,
      legal_ball: 0,
      batsman: 'A',
      non_striker: 'B',
      bowler: 'C',
      runs_off_bat: 0,
      extras: 1,
      extra_type: 'wd',
      total_runs: 1,
      is_wicket: 0,
      batting_team: 'India',
      bowling_team: 'Australia',
    },
    {
      id: 2,
      match_id: 'm1',
      seq: 2,
      innings: 1,
      over_num: 1,
      ball_in_over: 1,
      legal_ball: 1,
      batsman: 'A',
      non_striker: 'B',
      bowler: 'C',
      runs_off_bat: 4,
      extras: 0,
      extra_type: null,
      total_runs: 4,
      is_wicket: 0,
      batting_team: 'India',
      bowling_team: 'Australia',
    },
  ];
  const sc = computeScorecard(match, balls);
  assert.equal(sc.innings[1].runs, 5);
  assert.equal(sc.innings[1].overs, '0.1');
  assert.equal(sc.innings[1].runRate, 30);
});

test('Contract: health, signup, login, and role enforcement', async () => {
  const health = await reqJson('/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { status: 'ok' });

  const signup = await reqJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ email: 'fan1@example.com', password: 'password123', name: 'Fan One' }),
  });
  assert.equal(signup.status, 201);
  assert.ok(signup.body.token);
  assert.equal(signup.body.user.role, 'fan');

  const fanSim = await reqJson('/api/matches/demo/simulate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${signup.body.token}` },
    body: JSON.stringify({ action: 'step' }),
  });
  assert.equal(fanSim.status, 403);

  const adminLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'admin123' }),
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.body.user.role, 'admin');
});

test('Contract: predictions locking, no duplicates, scoring, and leaderboard', async () => {
  const fanLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'fan1@example.com', password: 'password123' }),
  });
  const fanToken = fanLogin.body.token;

  const adminLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'admin123' }),
  });
  const adminToken = adminLogin.body.token;

  // Predict over 1 before over 1 starts
  const pred1 = await reqJson('/api/matches/demo/predictions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
  });
  assert.equal(pred1.status, 201);

  // Duplicate prediction for same over -> 409
  const dup = await reqJson('/api/matches/demo/predictions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
  });
  assert.equal(dup.status, 409);

  // Bowl 1 ball -> over 1 is now locked for another user
  await reqJson('/api/matches/demo/simulate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ action: 'step' }),
  });

  const fan2 = await reqJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ email: 'fan2@example.com', password: 'password123', name: 'Fan Two' }),
  });
  const locked = await reqJson('/api/matches/demo/predictions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${fan2.body.token}` },
    body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
  });
  assert.equal(locked.status, 409);

  // Complete over 1 (bowl until at least 6 legal balls)
  for (let i = 0; i < 10; i += 1) {
    const m = await reqJson('/api/matches/demo');
    if (m.body.match.innings[1].legalBalls >= 6) break;
    await reqJson('/api/matches/demo/simulate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'step' }),
    });
  }

  const lb = await reqJson('/api/matches/demo/leaderboard');
  assert.equal(lb.status, 200);
  assert.equal(lb.body.leaderboard.length, 1);
  assert.equal(lb.body.leaderboard[0].name, 'Fan One');
});

test('Contract: fan chat moderation (422) and rate limit (429)', async () => {
  const fan3 = await reqJson('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ email: 'fan3@example.com', password: 'password123', name: 'Fan Three' }),
  });
  const token = fan3.body.token;

  const abusive = await reqJson('/api/matches/demo/chat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ text: 'you are a fucking idiot' }),
  });
  assert.equal(abusive.status, 422);

  for (let i = 0; i < 5; i += 1) {
    const ok = await reqJson('/api/matches/demo/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: `Go India! #${i}` }),
    });
    assert.equal(ok.status, 201);
  }

  const limited = await reqJson('/api/matches/demo/chat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ text: '6th message too fast' }),
  });
  assert.equal(limited.status, 429);
});

test('Contract: Ask the Match grounded answers & refusal for missing data', async () => {
  const topScorer = await reqJson('/api/matches/demo/ask', {
    method: 'POST',
    body: JSON.stringify({ question: 'Who is the top scorer?' }),
  });
  assert.equal(topScorer.status, 200);
  assert.match(topScorer.body.answer, /top scorer|runs/i);

  const weather = await reqJson('/api/matches/demo/ask', {
    method: 'POST',
    body: JSON.stringify({ question: 'What is the weather forecast at the stadium?' }),
  });
  assert.equal(weather.status, 200);
  assert.match(weather.body.answer, /cannot answer/i);
});

test('Realtime: 50 WebSocket clients receive ball within 1s and reconnect replay works', async () => {
  const adminLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'admin123' }),
  });
  const adminToken = adminLogin.body.token;

  const beforeBalls = await reqJson('/api/matches/demo/balls?since=0');
  const currentMaxSeq = beforeBalls.body.balls[beforeBalls.body.balls.length - 1].seq;

  // Connect 50 clients
  const clients = await Promise.all(
    Array.from({ length: 50 }, () => {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=demo`);
        const received = [];
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'ball') received.push(msg);
        });
        ws.on('open', () => resolve({ ws, received }));
        ws.on('error', reject);
      });
    })
  );

  const t0 = Date.now();
  await reqJson('/api/matches/demo/simulate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ action: 'step' }),
  });

  // Wait up to 900ms for all 50 clients to receive the new ball
  const deadline = t0 + 900;
  while (Date.now() < deadline) {
    if (clients.every((c) => c.received.some((b) => b.seq === currentMaxSeq + 1))) {
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  const elapsed = Date.now() - t0;

  for (const c of clients) {
    assert.ok(
      c.received.some((b) => b.seq === currentMaxSeq + 1),
      'Client did not receive new ball'
    );
    c.ws.close();
  }
  assert.ok(elapsed < 1000, `Fan-out took ${elapsed}ms (>= 1000ms)`);

  // Reconnect replay test: connect with since=1 and verify balls 2..currentMaxSeq+1 arrive in order
  const replayed = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=1`);
    const msgs = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'ball') {
        msgs.push(msg);
        if (msg.seq >= currentMaxSeq + 1) {
          ws.close();
          resolve(msgs);
        }
      }
    });
    ws.on('error', reject);
    setTimeout(() => {
      ws.close();
      resolve(msgs);
    }, 1000);
  });

  assert.equal(replayed.length, currentMaxSeq);
  for (let i = 0; i < replayed.length; i += 1) {
    assert.equal(replayed[i].seq, i + 2);
  }
});
