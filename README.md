# Krikbuzz Live

A mobile-first live cricket centre with a persistent ball simulator, sequenced WebSocket feed, fan predictions, leaderboard, moderated chat, and match-data Q&A.

## Run locally

Requires Node.js 20 or newer.

```powershell
npm install
npm run dev
```

Open `http://localhost:5173`. The API listens on `http://localhost:4000`; Vite proxies `/api` and `/ws`. A demo ball is generated every three seconds. Each T20 match has at most two innings; the second ends when the target is chased, ten wickets fall, or 20 overs are bowled. Each innings is capped below 300 runs. A level score uses the demo toss winner as a tie-break so each match records a winner. The winner is shown for ten seconds, then a new match begins with the teams alternating who bats first. Completed matches are kept in the local store. Store data is written to `server/data/store.json` and survives restarts.

For a production build, run `npm run build`, then `npm start`. The API serves the generated `dist` frontend when it exists, as well as the API contract at `/api/health`.

Run `npm test` for the API contract smoke test. It starts an isolated local API process and removes its temporary data after the test. Set `TEST_DATABASE_URL` to a disposable PostgreSQL database to run the restart-persistence integration test.

## Vercel deployment

The Vercel configuration runs the frontend, API, WebSocket hub, and simulator together in a container service. Set a unique `JWT_SECRET` and a PostgreSQL `DATABASE_URL` in the Vercel production environment before deploying. Production startup fails if either is missing. Accounts, prediction results, and fan chat messages are stored in PostgreSQL, so they remain available across sign-ins, browser sessions, and service restarts. The fan leaderboard ranks scored predictions across matches. Live match state and balls still use the container-local JSON store and can reset when the service is replaced; use shared durable match storage and pub/sub before scaling to multiple instances.

## Configuration

Set these environment variables before starting the API:

| Variable | Purpose |
| --- | --- |
| `PORT` | API port (default `4000`) |
| `JWT_SECRET` | Secret used to sign bearer tokens. Set a unique secret outside local development. |
| `DATABASE_URL` | PostgreSQL connection URL. Required in production for persistent accounts, predictions, and fan chat; without it, local development uses the JSON store. |
| `ADMIN_EMAIL` | Optional email for the admin account provisioned at startup. |
| `ADMIN_PASSWORD` | Password for that admin account; use a strong value. |
| `GEMINI_API_KEY` | Optional Gemini key for asynchronous commentary enrichment and chat moderation. |

Without a Gemini key, the match still runs: commentary is generated from the delivery facts, and chat uses a local abuse-phrase filter. Match Q&A is answered from stored deliveries and supports innings scorecards, batter runs/balls/strike rate/boundaries, bowler overs/runs/wickets/economy/wides, over summaries, wickets, extras, and team run rates. It also answers demo playing-XI and coach questions; these are sample match details, not official live selections. Unsupported questions are refused rather than guessed.

## API and realtime contract

- `GET /api/health`
- `POST /api/auth/signup` `{ "email", "password", "name" }`
- `POST /api/auth/login` `{ "email", "password" }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>`
- `WS /ws?matchId=demo&since=<seq>`
- `POST /api/matches/:id/predictions` `{ "innings", "over", "bucket" }`
- `GET /api/matches/:id/predictions/mine` (bearer token required)
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` `{ "text" }`
- `GET /api/matches/:id/chat`
- `POST /api/matches/:id/ask` `{ "question" }`
- `POST /api/matches/:id/simulate` (admin bearer token only)

WebSocket clients receive missed balls in increasing sequence order before joining the live fan-out. Sequence numbers continue across the demo's successive matches. Each ball is stored before broadcast; AI commentary enrichment, when configured, is asynchronous and never holds up delivery fan-out. Chat accepts five messages per user in any rolling ten-second window and its latest 50 messages reload from PostgreSQL. Fans predict the next over's runs bucket; once that over ends, the leaderboard awards 10 points for an exact bucket and 3 for an adjacent bucket. The all-time leaderboard and signed-in fans' **My Predictions** history are backed by PostgreSQL.

## Scaling notes

This starter uses one Node process and a JSON file store so it is easy to run and review. At 100,000 concurrent fans, the first constraints are single-process socket memory/network fan-out and synchronous persistence. Move match state to Postgres, publish ball/chat events through Redis (or a managed broker), and run horizontally scaled WebSocket gateways behind a load balancer. Keep a durable sequence cursor and replay from storage before subscribing to live events; use backpressure and load shedding on slow clients.
