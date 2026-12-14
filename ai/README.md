# AI service (Python)

All of STAAD's AI work runs here: one Python server (`server.py`, port 4100)
with a package per AI feature. The backend keeps login, plan and consent checks
and all app data; it sends this service only what each AI task needs.

- `server.py`: HTTP `/health`, and routes WebSocket connections to the feature packages
- `stt/`: live speech-to-text. Relays session audio from the browser to Sarvam
  and sends transcripts back (WebSocket `/sarvam-stream`, also `/api/sarvam-stream`).
  Sarvam needs its API key in a WebSocket *header*, which browsers can't set, so
  the browser connects here and this service adds the key.
  `stt/denoise.py` runs RNNoise on the audio before Sarvam hears it, to cut
  background noise (fans, traffic, keyboard). It only changes what Sarvam
  hears; people on the call hear the original audio. RNNoise costs about 15% of
  one CPU core per person while they talk (almost nothing in silence), so it
  runs in worker processes (`STT_DENOISE_WORKERS`, ~32 MB each; default: the
  container's CPUs up to 8, fewer if its memory limit is small)
  at lower priority than the server. A stream that falls more than
  `STT_DENOISE_MAX_DELAY_MS` (default 1000) behind real time, or whose worker
  fails, switches to the original audio rather than slowing transcription.
  Turn it off with `STT_NOISE_SUPPRESSION=false`; `/health` reports
  `noiseSuppression`.
  On top of that, frames RNNoise scores as non-speech are turned down a further
  20 dB (with 20 ms look-ahead and a 250 ms hold, so speech is untouched), so
  leftover noise between words doesn't reach Sarvam's sensitive voice detection
  as phantom lines. Off with `STT_SPEECH_GATE=false`; `/health` reports `speechGate`.
  `stt/translate.py` does live translation: transcripts come back in English
  (Sarvam's translate mode), and when the browser sets `translate_to=<code>`
  (or sends `{"staad": {"translate_to": ...}}` mid-call) each finished line is
  also translated into that language with Sarvam's text API
  (`sarvam-translate:v1`, same `SARVAM_API_KEY`) and returned as
  `staad_translation`. A failed translation keeps the English line.
- `call_plan/`: the call-plan AI agent behind the "Call Plan" tab of the AI Notes
  popup (WebSocket `/call-plan`). The therapist uploads or pastes the client's
  previous notes; the agent reads them, searches the STAAD module reports
  (`module_report_chunks` in the backend's Postgres, filled by
  `scripts/ingest_module_reports.py`), and returns
  recommended modules and a task list for the call. Later in the call it marks
  tasks covered from the live transcript. The token comes from the backend's
  `/api/call-plan-token`, which checks session ownership, plan and AI consent.
  Files are read in memory and never stored; nothing is logged but errors.
- `copilot/`: AI insights, the "Analyse" button. Reads the last few minutes of
  the transcript with the session's module activity, in-call notes, previous
  notes and the therapist's study material (`document_chunks`), and returns
  emotions, a summary, next steps and a module. A separate safety scan runs in
  parallel and decides the risk level.
- `report/`: the end-of-session report, written from the whole transcript,
  activity log, notes and call plan.
- `staad_ai/`: the STAAD retrieval and context pipeline, a library for the AI
  features (no endpoint of its own). It builds a scoped, redacted prompt from
  the HIPAA database (`DATABASE_URL_2`) and the live session data. See
  `staad_ai/README.md`.
- `internal.py`: the endpoint the backend calls for `copilot` and `report`
  (WebSocket `/internal`, not for browsers). The backend's `/api/ai-insight` and
  `/api/session-report` do their checks, send the session data, and save the
  result (`backend-express/src/lib/ai-service.ts`).
- `openrouter.py`, `rag.py`: shared OpenRouter chat, and Postgres + NVIDIA
  embeddings for the searches.
- `scripts/`: fill the search tables, run by hand (see below).

The backend issues the tokens (`/api/stt-token`, `/api/call-plan-token`, and
its own for `/internal`), each with a scope so one feature's token can't open
another; this service only checks them, using the same `STT_TOKEN_SECRET`. It
needs no Firebase access. It reads `module_report_chunks` and `document_chunks`
in the backend's database (`DATABASE_URL`) and calls OpenRouter and NVIDIA.

## Run locally (port 4100)

```bash
cd ai
python -m venv .venv
.venv\Scripts\activate            # macOS/Linux: source .venv/bin/activate
pip install -r requirements-dev.txt
pip install --no-deps -r requirements-rnnoise.txt   # RNNoise (see stt/ below)
cp .env.example .env              # SARVAM_API_KEY + same STT_TOKEN_SECRET as backend-express/.env
                                  # AI: OPENROUTER_API_KEY, DATABASE_URL, NVIDIA_API_KEY
python server.py
python -m pytest tests            # the AI model is faked
```

Point the frontend at it with `NEXT_PUBLIC_STT_RELAY_URL=http://localhost:4100`
in `frontend/.env`, and the backend with `STT_RELAY_URL=http://localhost:4100`
in `backend-express/.env`, then restart them.

## Search tables (scripts/)

Run from `ai/` with the virtual environment active; they read `ai/.env`.

```bash
# STAAD module reports (.docx, one sub-folder per category) -> module_report_chunks
python scripts/ingest_module_reports.py "<folder>" --dry-run   # check first
python scripts/ingest_module_reports.py "<folder>"

# A therapist's study material (PDF) -> document_chunks, keyed by Firebase uid
python scripts/study_material.py setup                        # once
python scripts/study_material.py ingest <therapistUid> notes.pdf
python scripts/study_material.py list <therapistUid>
python scripts/study_material.py delete <therapistUid> notes.pdf
```

Both embed with `rag.EMBEDDING_MODEL`; changing it means re-running both.

## Deploy

`docker build -t staad-ai .` then run with `SARVAM_API_KEY`, `STT_TOKEN_SECRET`,
`ALLOWED_ORIGINS`, and for the AI features `OPENROUTER_API_KEY`, `DATABASE_URL`
and `NVIDIA_API_KEY` set (plus any `OPENROUTER_*_MODEL`). The backend needs
`STT_RELAY_URL` set to this service's address. The image runs under gunicorn
(`gunicorn.conf.py`, binds `0.0.0.0:$PORT`, default 4100). `server.py` is a
plain `websockets` server, not WSGI, so `worker.py` provides a gunicorn worker
that serves it. Set `WEB_CONCURRENCY` for more worker processes (default 1).
To run it the same way locally: `gunicorn` from this folder.

With Docker Compose (repository root) this service is `ai`, published on
`${BIND_ADDRESS:-0.0.0.0}:4100`; compose sets `NODE_ENV=production` and
`ALLOWED_ORIGINS` from `WEBSITE_URL`, and the backend reaches it at
`http://ai:4100`. The image (Python 3.12) runs as a non-root user and has a
`/health` health check. On a public server, browsers must reach it through an
HTTPS reverse proxy (`wss://`), see `DOCKER_REPORT.md`. Run the tests with
`python -m pytest`.

Every request gets one access-log line, in the same format as gunicorn's own
lines: client IP (first `X-Forwarded-For` entry when behind a proxy), method,
path, status, time and user agent. WebSocket closes get their own line, and so
do requests that can't be parsed. Query strings are never logged because they
carry the STT token. gunicorn's `accesslog` setting has no effect here, because
the custom worker handles HTTP itself. Without `STT_TOKEN_SECRET` every
STT, call-plan and internal connection is refused (in development,
`AI_DEV_NO_AUTH=true` lets them in without a token). Without `ALLOWED_ORIGINS`
only `http://localhost:3000` may connect from a browser, so set it in every
deployment.
