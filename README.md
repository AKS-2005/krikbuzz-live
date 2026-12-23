# Krikbuzz Live

Real-time mobile-first cricket match centre with live WebSocket ball-by-ball updates, reconnect replay, over predictions & leaderboard, AI-moderated fan chat, non-blocking AI commentary, and grounded "Ask the Match" Q&A.

## Quick Start

```bash
# 1. Install dependencies
npm install
npm --prefix client install

# 2. (Optional) Configure environment variables
cp .env.example .env

# 3. Run tests (unit + contract + 50-client WS fan-out + replay)
npm test

# 4. Build frontend & start production server (serves API + WS + React PWA)
npm run build
npm start
```

For development with hot reload:
```bash
npm run dev:server   # Backend + WS + Demo Simulator on http://localhost:3001
npm run dev:client   # Vite React frontend on http://localhost:5173
```

Default seeded admin account for `POST /api/matches/:id/simulate`:
- **Email:** `admin@krikbuzz.live`
- **Password:** `admin123`

## API Contract

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{email, password, name}` → `{ "token", "user" }`
- `POST /api/auth/login` `{email, password}` → `{ "token", "user" }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → `{ "balls": [...] }`
- `WS /ws?matchId=<id>&since=<seq>` → `{ "type": "ball", "seq": <int>, ... }`
- `POST /api/matches/:id/predictions` `{innings, over, bucket}` (`0-5`, `6-10`, `11+`)
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` `{text}` (rate-limited 5/10s → `429`, AI-moderated → `422`)
- `POST /api/matches/:id/ask` `{question}` → `{ "answer": "..." }`
- `POST /api/matches/:id/simulate` (admin only)

## Architecture & Walkthrough Notes

### 1. How a reconnecting fan gets missed balls
Every delivery is persisted in SQLite (`balls` table) with a monotonically increasing `seq` per match (`UNIQUE(match_id, seq)`). When a client reconnects to `/ws?matchId=<id>&since=<seq>`, the server synchronously queries `SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC` and sends every missed ball in order before adding the socket to the live room. Each socket also tracks `lastSentSeq` to deduplicate any boundary overlap.

### 2. How we stop the AI from inventing stats
"Ask the Match" (`POST /api/matches/:id/ask`) computes an exact JSON snapshot directly from stored SQLite deliveries (`computeScorecard`). When an LLM key (`GEMINI_API_KEY`, `OPENAI_API_KEY`, or `GROQ_API_KEY`) is configured, the model receives strict instructions to answer **only** from that JSON and refuse missing data. When no key is configured, a deterministic grounded stats engine answers directly from the computed scorecard and explicitly refuses out-of-scope questions (weather, pitch, future matches, etc.). Ball commentary is generated from the single ball payload and enriched asynchronously so it never blocks the live feed.

### 3. What breaks first at 100,000 fans
1. **Single-process WebSocket fan-out & event loop saturation:** Serializing and sending 100k WebSocket frames from one Node.js event loop will spike CPU and tail latency beyond 1 second. **Fix:** Horizontally scale WebSocket gateway nodes behind a load balancer and fan out ball events via Redis Pub/Sub (or NATS/Kafka) so each node handles ~10k–20k sockets.
2. **SQLite write/read contention & per-ball scorecard queries:** On reconnect storms (100k fans reconnecting after a network blip), querying SQLite for `since=<seq>` and recomputing scorecards per request will bottleneck. **Fix:** Move to PostgreSQL + Redis cache for the latest scorecard and recent `N` balls in memory, and stagger reconnects with jittered exponential backoff.
3. **LLM API rate limits:** Calling an external LLM per ball or per fan chat message at 100k scale hits provider RPM/TPM limits. **Fix:** Generate commentary once per ball (shared across all 100k fans), and run fast local/edge moderation classifiers before invoking an LLM.
