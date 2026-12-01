# STAAD — Smart Therapy & AI Digital Platform

Monorepo with three deployables that talk **only over HTTP/WebSocket**:

```
├── frontend/   # Next.js UI (pages, components, hooks, store) — port 3000
│   └── src/lib/api.ts        # apiFetch(): prefixes NEXT_PUBLIC_API_URL
├── backend-express/   # Express 5 API server (routes + Prisma) — port 4000
│   ├── src/server.ts         # entry: network tweaks, .env loading, listener
│   ├── src/app.ts            # logging, CORS, body parsing, routers, error handler
│   ├── src/middleware/cors.ts # CORS headers for cross-origin frontend calls
│   ├── src/routes/           # one Express router per API area, mounted under /api
│   ├── api/index.js          # Vercel entry: serves the compiled app from dist/
│   ├── src/lib/              # shared server code, grouped by feature:
│   │   ├── core/             #   db, Firebase Admin, settings, mail, app URL, phone
│   │   ├── http/             #   auth guards, errors, rate limits, cron secret
│   │   ├── admin/            #   admin roles, list helpers, audit log
│   │   ├── billing/          #   Cashfree, coupons, subscriptions
│   │   ├── sessions/         #   provisioning, STT token, transcript crypto, attention
│   │   ├── modules/          #   therapy module library
│   │   ├── progress/         #   progress measurement
│   │   ├── reports/          #   end-of-session report data + stats (text by ai/report)
│   │   ├── email/            #   email templates, admin alerts, notify()
│   │   ├── automation/       #   n8n automation endpoints' logic
│   │   └── ai-service.ts     #   calls the Python AI service (insights, reports)
│   ├── prisma/               # DB schemas (HIPAA DB + prisma/app for the app DB)
│   └── scripts/              # seed/, maintenance/ (SQL + one-off scripts), checks/ (tests)
├── ai/         # Python AI service — port 4100
│   ├── server.py             # entry: /health + routes WebSockets to feature packages
│   ├── internal.py           # endpoint the backend calls for insights and reports
│   ├── stt/                  # Sarvam speech-to-text relay
│   ├── call_plan/            # call-plan agent
│   ├── copilot/              # AI insights and the safety scan
│   ├── report/               # end-of-session report narrative
│   ├── staad_ai/             # retrieval and context pipeline
│   └── tests/                # pytest suite
├── cron/       # Docker only: calls the backend's daily jobs (Vercel uses vercel.json)
├── n8n/        # n8n automation workflows (not part of docker-compose.yml)
└── ...
```

## Run

```bash
# 1. Backend (API at http://localhost:4000)
cd backend-express
cp .env.example .env      # fill in secrets
npm run dev

# 2. Frontend (UI at http://localhost:3000)
cd frontend
cp .env.example .env
npm run dev

# 3. AI service (STT WebSocket at ws://localhost:4100/sarvam-stream)
#    see ai/README.md
```

The frontend calls the backend via `apiFetch('/api/...')`, which resolves to
`NEXT_PUBLIC_API_URL` (default `http://localhost:4000`). Live captions go
straight from the browser to the STT relay at `NEXT_PUBLIC_STT_RELAY_URL`
(default `http://localhost:4100`). The backend only mints the relay's token
(`/api/stt-token`); `STT_TOKEN_SECRET` must match in `backend-express/.env` and
`ai/.env`.

## Docker

`docker-compose.yml` runs four services: `frontend` (port 3000), `backend`
(4000), `ai` (4100) and `cron`, which calls the backend's two daily jobs
(transcript cleanup 02:00 UTC, subscription expiry 02:30 UTC) the way
`backend-express/vercel.json` does on Vercel. There is **no HTTPS and no
reverse proxy** in the compose file.

```bash
cp .env.example .env      # addresses, BIND_ADDRESS, CRON_SECRET
# plus backend-express/.env, frontend/.env and ai/.env
docker compose up -d --build
```

On a public server you must put an HTTPS reverse proxy in front, set
`BIND_ADDRESS=127.0.0.1` (Docker-published ports bypass ufw) and set
`TRUST_PROXY=1` in `backend-express/.env` only when the backend is behind that
proxy. Browsers block the camera and microphone on plain HTTP, and Firebase
sign-in and Cashfree need real domains. The full setup and the production
requirements are in `DOCKER_REPORT.md`.

## Tests and CI

| Part | Run locally | CI workflow |
|---|---|---|
| backend | `npm run typecheck`, `npm test` (build + email template checks), `npm run test:rules` (Firestore rules, needs Java for the emulator) | `backend-ci.yml` |
| frontend | `npm run build`, `npx tsc --noEmit` | `frontend-ci.yml` |
| ai | `pip install -r requirements-dev.txt`, `python -m pytest` | `ai-ci.yml` |
| images | `docker build` in each folder | `docker-backend.yml`, `docker-frontend.yml` |

Node 22 everywhere (`.nvmrc`, Dockerfiles, CI); Python 3.12. The frontend
workflows build with the public `NEXT_PUBLIC_*` settings taken from the
repository's Actions **variables** (at least `NEXT_PUBLIC_FIREBASE_API_KEY`,
`NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID`,
`NEXT_PUBLIC_FIREBASE_APP_ID`; see `frontend/.env.example` for the rest).
