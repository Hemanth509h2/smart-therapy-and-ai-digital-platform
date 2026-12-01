# Docker report: running STAAD with Docker Compose

Updated 2026-12-01.

This guide runs the platform on one Linux machine with Docker Compose: your
own computer for testing, or a cloud server (AWS EC2, DigitalOcean, Hetzner,
Azure, GCP, ...) for production.

`docker-compose.yml` runs **four services and nothing else**. There is no
HTTPS, no reverse proxy and no n8n in it (Caddy and n8n were removed from the
compose file in commit `bb2f866`, and the `Caddyfile` was deleted in
`d494312`). On a public server you must add the HTTPS part yourself: see
[section 2, Production requirements](#2-production-requirements).

---

## 1. What runs where

```
 browser ──► frontend  :3000   website (Next.js)
 browser ──► backend   :4000   API, /api/...  (Express + Prisma)
 browser ──► ai        :4100   speech-to-text and call-plan WebSockets, /health

 backend ──► http://ai:4100            AI insights, session reports, health
 cron    ──► http://backend:4000       the two daily jobs (no port of its own)
```

| Service | What it is | Port (published on `BIND_ADDRESS`) | Health check |
|---|---|---|---|
| frontend | the website | 3000 | `GET /` |
| backend | the API | 4000 | `GET /` answers `{"status":"ok"}` |
| ai | Python AI service (gunicorn) | 4100 | `GET /health` |
| cron | calls the backend's daily jobs | none | none (it only sleeps and calls) |

The browser talks to **three addresses**: the website, the API and the AI
service. They come from `WEBSITE_URL`, `API_URL` and `AI_URL` in the root
`.env` (default `http://localhost:3000`, `:4000`, `:4100`). Inside the compose
network the containers reach each other by service name (`http://ai:4100`).

The databases are not in Docker. The backend and the AI service use the
Postgres databases in `DATABASE_URL` / `DATABASE_URL_2` (Neon) and Firebase,
as before.

Every image built from this repository runs as a non-root user, and each
container keeps at most 30 MB of logs (3 files of 10 MB).

---

## 2. Production requirements

The compose file alone is fine on your own computer (`localhost`). On a
server reachable from the internet, **all of these are required**:

1. **An HTTPS reverse proxy in front of the three ports.** Browsers only allow
   the camera and microphone on `https://` pages (or `localhost`), so sessions
   do not work over plain `http://`. The proxy must also pass WebSocket
   upgrades to the ai service (`wss://`). Caddy, nginx, Traefik or a cloud
   load balancer all work; see the example below.
2. **Real domain names.** Firebase sign-in only works on domains listed as
   *Authorized domains* in the Firebase console, and Cashfree only delivers
   payment webhooks to a public `https://` URL. An IP address is not enough.
3. **Do not expose ports 3000, 4000 and 4100 publicly.** With the proxy on the
   same machine, set `BIND_ADDRESS=127.0.0.1` in the root `.env`, so the ports
   only listen on the machine itself and the proxy is the only way in.
4. **Docker-published ports bypass ufw.** Docker writes its own iptables
   rules, so `ufw deny 4000` does **not** block a port published on
   `0.0.0.0`. Use `BIND_ADDRESS=127.0.0.1` (point 3) or your cloud provider's
   firewall / security group, not ufw alone.
5. **`TRUST_PROXY=1` only behind a proxy.** Set `TRUST_PROXY=1` in
   `backend-express/.env` when the backend is reached through exactly one
   reverse proxy, so it reads the client's IP (rate limits, access log) and
   `https` from the `X-Forwarded-*` headers the proxy adds. Leave it unset when
   clients reach port 4000 directly: otherwise anyone can send a fake
   `X-Forwarded-For` and choose the IP their rate limit is counted against.
   See `backend-express/.env.example`.
6. **`CRON_SECRET` set in both places** (root `.env` and
   `backend-express/.env`, same value), or the daily transcript cleanup
   (patient data) and subscription expiry never run. See section 7.
7. **`https://` addresses** in `WEBSITE_URL`, `API_URL` and `AI_URL`, then
   rebuild the website (`docker compose up -d --build frontend`): the API and
   AI addresses are built into its JavaScript.

### Example: Caddy on the same server

Not part of the repository; one way to do it. Three names pointing to the
server (for example `app.example.com`, `api.example.com`, `ai.example.com`).
Caddy gets the certificates itself and forwards WebSockets automatically.

```
app.example.com {
	reverse_proxy 127.0.0.1:3000
}
api.example.com {
	reverse_proxy 127.0.0.1:4000
}
ai.example.com {
	reverse_proxy 127.0.0.1:4100
}
```

Matching root `.env`:

```
WEBSITE_URL=https://app.example.com
API_URL=https://api.example.com
AI_URL=https://ai.example.com
BIND_ADDRESS=127.0.0.1
CRON_SECRET=<same value as in backend-express/.env>
```

and `TRUST_PROXY=1` in `backend-express/.env`.

---

## 3. What you need

- **A machine** with Docker. For a server: Ubuntu 24.04 (or similar) with at
  least **4 GB RAM** and **30 GB disk**; building the Next.js website needs a
  lot of memory. With 2 GB, add swap and build one service at a time
  (section 6).
- **Domains** (production only): three names on a domain you control, pointed
  at the server with A records.
- **The `.env` files** you already use locally for `backend-express/`,
  `frontend/` and `ai/`.

### Prepare a server (once)

```bash
# Install Docker and Docker Compose
curl -fsSL https://get.docker.com | sudo sh

# Let your user run docker without sudo (log out and back in afterwards)
sudo usermod -aG docker $USER

# Firewall for the host itself: SSH, HTTP and HTTPS only.
# This does NOT cover ports published by Docker (section 2, point 4).
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443
sudo ufw enable
```

Open only ports **22**, **80** and **443** in your cloud provider's firewall
or security group, if it has one.

Only on a server with less than 4 GB RAM, add 4 GB of swap:

```bash
sudo fallocate -l 4G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

---

## 4. Get the code

```bash
git clone <your repository URL> staad
cd staad
```

---

## 5. Create the settings files

### 5a. Compose settings: `.env` next to `docker-compose.yml`

```bash
cp .env.example .env
nano .env
```

| Setting | Default | What it is |
|---|---|---|
| `WEBSITE_URL` | `http://localhost:3000` | the website as the browser opens it; links in emails; the only origin allowed to call the API and the AI service |
| `API_URL` | `http://localhost:4000` | the API as the browser reaches it (built into the website) |
| `AI_URL` | `http://localhost:4100` | the AI service as the browser reaches it (built into the website) |
| `BIND_ADDRESS` | `0.0.0.0` | where ports 3000/4000/4100 listen; `127.0.0.1` behind a reverse proxy |
| `CRON_SECRET` | empty | same value as `CRON_SECRET` in `backend-express/.env`; the `cron` service sends it to the daily jobs |

### 5b. Each service's own settings

```bash
cp backend-express/.env.example  backend-express/.env
cp frontend/.env.example         frontend/.env
cp ai/.env.example               ai/.env
```

Localhost addresses in these files can stay; `docker-compose.yml` replaces
them:

| File | How it is used | Replaced by compose |
|---|---|---|
| `backend-express/.env` | mounted read-only at `/app/.env`, loaded on start | `APP_URL`, `ALLOWED_ORIGINS` → `WEBSITE_URL`; `STT_RELAY_URL` → `http://ai:4100` |
| `frontend/.env` | read while **building** the image (only public `NEXT_PUBLIC_*` values) | `NEXT_PUBLIC_API_URL` → `API_URL`, `NEXT_PUBLIC_STT_RELAY_URL` → `AI_URL` (build arguments) |
| `ai/.env` | passed as environment variables | `ALLOWED_ORIGINS` → `WEBSITE_URL`; `NODE_ENV` → `production` |

Still to fill in yourself:

- **backend-express/.env:** `DATABASE_URL`, `DATABASE_URL_2`, `FIREBASE_*`,
  `LIVEKIT_*`, `STT_TOKEN_SECRET`, `CRON_SECRET`, the API keys you use, and
  `TRUST_PROXY=1` when behind a reverse proxy. `AUTH_DISABLED` must be `false`.
- **frontend/.env:** the `NEXT_PUBLIC_FIREBASE_*` values and
  `NEXT_PUBLIC_LIVEKIT_URL`. Put nothing secret in this file: it is copied
  into the build. (`SERVER_STATS_SECRET` goes in the container environment,
  see `frontend/.env.example`.)
- **ai/.env:** `SARVAM_API_KEY`, `OPENROUTER_API_KEY`, the database URLs, and
  `STT_TOKEN_SECRET` with the **same value** as in `backend-express/.env`.

---

## 6. Start everything

```bash
docker compose up -d --build
```

The first build takes several minutes; later builds reuse the npm downloads
and the Next.js compile cache from Docker's build cache (`docker builder
prune` clears it). Then:

```bash
docker compose ps          # backend, frontend and ai should become "healthy"
docker compose logs -f     # watch the logs; Ctrl+C to stop watching
```

With 4 GB RAM or less, building the backend and the website at the same time
can run out of memory. Build one at a time instead:

```bash
docker compose build backend
docker compose build frontend
docker compose up -d
```

---

## 7. Daily jobs (the `cron` service)

On Vercel, `backend-express/vercel.json` runs two daily jobs. Under Docker
nothing else would, so the `cron` service (`cron/Dockerfile`,
`cron/staad-cron.sh`: an Alpine image with `curl`, running as a non-root user)
calls them over the compose network on the same schedule, in UTC:

| Time (UTC) | Call | What it does |
|---|---|---|
| 02:00 | `GET /api/cleanup-transcripts` | clears live-session transcripts past the retention window (patient data), old WhatsApp logs, job history and access logs |
| 02:30 | `GET /api/cron/subscriptions` | marks ended plans as expired, sends renewal reminders |

- It sends the `x-cron-secret` header with `CRON_SECRET` from the root `.env`
  (the backend also accepts `Authorization: Bearer`, which Vercel uses). The
  secret is passed as an environment variable when the container starts; it
  is not in the image.
- Each run logs one line. Failures start with `ERROR` (missing secret, backend
  unreachable, HTTP error) and are retried 3 times, 1 minute apart; a `401`
  means the two `CRON_SECRET` values differ. Check with
  `docker compose logs cron`. Admin > System health also shows the last runs.
- Run a job by hand, for example to test the secret:
  `docker compose exec cron staad-cron run "/api/cron/subscriptions?dryRun=1"`
- A job whose time passes while the container is stopped is not made up
  later; it runs at the next day's time.
- When you change the schedule in `vercel.json`, change `cron/staad-cron.sh`
  too.

---

## 8. Settings outside the server (once, production)

| Where | What to set |
|---|---|
| Firebase console → Authentication → Settings → Authorized domains | add the website's domain, otherwise sign-in fails |
| Cashfree dashboard → Developers → Webhooks | `https://<API domain>/api/payments/cashfree/webhook` |
| n8n (optional, runs outside this compose file) | point its HTTP calls at the API domain; see `n8n/README.md` and `n8n/Dockerfile` |

---

## 9. Everyday commands

| Task | Command |
|---|---|
| Update after `git pull` | `docker compose up -d --build` |
| Restart one service | `docker compose restart backend` |
| Logs of one service | `docker compose logs -f backend` |
| Stop everything | `docker compose down` |
| Change a frontend `NEXT_PUBLIC_*` value, `API_URL` or `AI_URL` | edit the file, then `docker compose up -d --build frontend` |
| Change a backend or ai setting | edit its `.env`, then `docker compose up -d backend` (or `ai`) |
| Change `CRON_SECRET` | change it in **both** `.env` files, then `docker compose up -d backend cron` |
| Backend database schema change | from `backend-express/` on your own machine: HIPAA database `npx prisma db push`; app database **never** `db push` (it would drop tables), apply the SQL in `scripts/maintenance/` with `npx prisma db execute --schema prisma/app/schema.prisma --file <file>` |
| Free disk space from old builds | `docker image prune -f` and `docker builder prune -f` |

No Docker volumes are used: nothing inside the containers needs a backup.

---

## 10. The files

| File | What it does |
|---|---|
| `docker-compose.yml` | starts the four services, connects them, replaces the localhost addresses |
| `.env.example` | compose settings: addresses, `BIND_ADDRESS`, `CRON_SECRET` |
| `backend-express/Dockerfile` | builds the API: install, compile TypeScript to `dist/`, keep production packages only |
| `frontend/Dockerfile` | builds the website as a small standalone Next.js server; stops early if `frontend/.env` is missing |
| `ai/Dockerfile` | the Python AI service, started by gunicorn |
| `cron/Dockerfile`, `cron/staad-cron.sh` | the daily-job scheduler |
| `n8n/Dockerfile` | n8n plus the STAAD workflows; **not** used by `docker-compose.yml` |

Every Dockerfile explains its steps in comments. Versions: Node 22 (as
`engines` in `backend-express/package.json`, `/.nvmrc` and CI), Python 3.12,
Alpine 3.22. The Node and Python images follow the latest patch release of
those versions (`node:22-bookworm-slim`, `python:3.12-slim`), so a rebuild
picks up security fixes.

### CI (GitHub Actions)

| Workflow | What it checks |
|---|---|
| `docker-backend.yml` | builds the backend image; pushes it to ghcr.io on `main`/`master` |
| `docker-frontend.yml` | writes `frontend/.env` from the repository's Actions **variables**, builds the website image, pushes on `main`/`master` |
| `frontend-ci.yml` | website build and type check (same variables) |
| `backend-ci.yml` | type check, build, email template checks, Firestore rules against the emulator |
| `ai-ci.yml` | the ai pytest suite |

The frontend workflows need these repository **variables** (Settings →
Secrets and variables → Actions → Variables; all public values):
`NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`,
`NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `NEXT_PUBLIC_FIREBASE_APP_ID` (required),
and optionally the other `NEXT_PUBLIC_*` names in `frontend/.env.example`
(`NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_STT_RELAY_URL`, `NEXT_PUBLIC_LIVEKIT_URL`,
`NEXT_PUBLIC_FIREBASE_DATABASE_URL`, `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET`,
`NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`, `NEXT_PUBLIC_SITE_URL`,
`NEXT_PUBLIC_STT_TEST_MODE`) and `BACKEND_URL`. The pushed image contains
these values, so set them to the production ones.

---

## 11. Known notes

- **Local development is unchanged.** `npm run dev` and `python server.py`
  work as before; Docker is optional.
- **`npm warn install-scripts` during builds:** `allowScripts` in
  `package.json` lists older versions than are installed, so those install
  scripts are skipped. Nothing depends on them.
- **Not tested yet:** the whole stack together on a real server behind an
  HTTPS proxy. Do that first and check every item in sections 2 and 8.
