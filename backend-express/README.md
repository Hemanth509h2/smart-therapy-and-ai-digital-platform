# STAAD backend (Express)

The STAAD API on Express 5 (ported from the earlier Next.js route handlers,
which have been removed). The frontend reaches it via `NEXT_PUBLIC_API_URL`
(port 4000 locally).

## Run

```bash
cp .env.example .env     # fill in secrets
npm install              # also generates both Prisma clients
npm run dev              # tsx watch, http://localhost:4000
npm run build && npm start   # compiled: node dist/server.js
npm run dev:worker       # the same app in the Cloudflare Workers runtime (wrangler dev)
npm run typecheck
npm test                 # build, then the offline checks (scripts/checks/email-templates)
npm run test:rules       # Firestore rules against the emulator (needs Java 21)
```

Node 22 (`engines`, `/.nvmrc`).
For Docker, see `Dockerfile` and `../DOCKER_REPORT.md`.

The same code runs on Node (Docker, Vercel, local) and on Cloudflare Workers:
Prisma uses its engine without native binaries plus the `pg` driver
(`lib/core/db.ts`), and Firebase Auth and Firestore go through Google's REST
APIs (`lib/core/firebaseAuth.ts`, `lib/core/firestore.ts`) instead of
`firebase-admin`, with the same method names. `firebase-admin` is still used
by the scripts in `scripts/`.

## Deploy to Cloudflare Workers

`wrangler.jsonc` and `worker/index.ts` serve the Express app from a Worker.
In the Cloudflare dashboard (Workers & Pages → Create → Import a repository):

- Root directory: `backend-express`
- Build command: `npm run db:generate`
- Deploy command: `npx wrangler deploy`

The Worker's name in the dashboard must match `name` in `wrangler.jsonc`
(`smart-backend`). Add every variable from `.env.example` under the Worker's
Settings → Variables and Secrets (as secrets), or with
`npx wrangler secret put <NAME>`. `keep_vars` keeps them across deploys, and
`NODE_ENV=production` comes from `wrangler.jsonc`. `AUTH_DISABLED` is ignored
on Workers. Then set the frontend's `NEXT_PUBLIC_API_URL` to the Worker's URL
and add the frontend's origin to `ALLOWED_ORIGINS`.

Production requirements (measured in a local load test, 2026-11-30):
- **Workers Paid plan.** A typical request uses about 25-30 ms of CPU (most of
  it Prisma starting a client for each database the request touches), above
  the free plan's 10 ms limit.
- **Hyperdrive, or Neon's `-pooler` connection strings.** Every request in
  flight holds its own connections (up to 2 per database), so a burst of a few
  hundred requests needs a few hundred connections, more than Neon's direct
  endpoints accept. Hyperdrive also makes opening them cheap. Create one
  configuration per database with caching off (query results must never be
  served stale, and this is patient data):
  `npx wrangler hyperdrive create staad-hipaa --connection-string="<DATABASE_URL_2>" --caching-disabled`
  (and `staad-app` for `DATABASE_URL`), then add to `wrangler.jsonc`:
  `"hyperdrive": [{ "binding": "HYPERDRIVE_HIPAA", "id": "<id>" }, { "binding": "HYPERDRIVE_APP", "id": "<id>" }]`.
  `worker/index.ts` uses them when present and falls back to the URLs.

Notes:
- Smart Placement (`placement` in `wrangler.jsonc`) runs the Worker near the
  Neon databases (Singapore) rather than near each visitor.
- The daily jobs run from Cron Triggers in `wrangler.jsonc`; `worker/index.ts`
  calls the same `/api/cleanup-transcripts` and `/api/cron/subscriptions`
  routes with `CRON_SECRET`.
- Each request opens its own database connections and closes them when it is
  done (`lib/core/runtime.ts`); Workers can't share a connection between
  requests.
- The admin "Database & hosting" page shows no machine stats for the backend
  on Workers: there is no machine to report on.

## Deploy to Vercel

Set the Vercel project's **Root Directory** to `backend-express` and add the
same environment variables as `.env`. `vercel.json` sets `framework: null`, so
Vercel does not treat it as a Next.js app (the "No Next.js version detected"
error), runs `npm run build`, and sends every request to `api/index.js`, which
serves the compiled Express app from `dist/`. `public/` is an intentionally
empty output directory. Set `ALLOWED_ORIGINS` in Vercel to the comma-separated
browser frontend origins, including `https://staad.hemanth-d58.workers.dev`.
The local `.env` file is not deployed to Vercel; redeploy after changing this
environment variable.

## Layout

```
worker/index.ts        Cloudflare Workers entry (fetch + scheduled)
src/
  server.ts            network tweaks, .env, listen (was server.js)
  app.ts               logging, CORS, body parsing, routers, 404 + error handler
  middleware/cors.ts   was src/middleware.ts
  routes/              one router per API area, mounted under /api
    index.ts           mounts every router under /api
    admin/*.ts         /api/admin/<area>/...
  lib/                 shared server code, grouped by feature
    http/reply.ts      Express helpers (new)
```

Each router declares its full path, so `GET /api/admin/users/:uid` lives in
`routes/admin/users.ts` as `router.get('/admin/users/:uid', ...)`.

## Conventions

- Handlers are wrapped in `handle()` and always `return res.status(...).json(...)`.
- Shared helpers (`requireAuth`, `requireAdmin`, `requireActivePlan`,
  `errorResponse`, `notYourProfile`, ...) return a `Reply` instead of a
  `NextResponse`. Send it with `send(res, reply)`:

  ```ts
  const auth = await requireAuth(req);
  if (!auth.ok) return send(res, auth.response);
  ```

  `handle()` makes returning an unsent `Reply` a type error.
- Query strings: `queryParams(req).get('x')` (same semantics as
  `URLSearchParams`). Headers: `req.get('x')`. Body: `req.body` (`{}` when
  the request has none). Route params: `req.params.id`.
- `POST /api/payments/cashfree/webhook` receives its body as raw text (for
  the signature check); every other route gets parsed JSON (limit 1 MB, `express.json` in
  `src/app.ts`; larger bodies get a 413). The webhook's text body is also capped
  at 1 MB.

## Differences from the Next.js backend

- Scheduled jobs: on Vercel, `vercel.json` runs them (with
  `Authorization: Bearer $CRON_SECRET`); on Cloudflare Workers, the Cron
  Triggers in `wrangler.jsonc`. Under Docker Compose the `cron` service (in
  `../docker-compose.yml`) calls `GET /api/cleanup-transcripts` (daily 02:00 UTC)
  and `GET /api/cron/subscriptions` (daily 02:30 UTC) with
  `x-cron-secret: $CRON_SECRET`; set the same `CRON_SECRET` in the root `.env`.
  On any other host, call them from a scheduler the same way.
- `.env` is loaded with dotenv (`.env` only, not `.env.local` /
  `.env.development`).
- An unknown path answers `404 {"error":"Not found"}` as JSON, and a wrong
  method on a known path is also a 404 (Next answered 405).
