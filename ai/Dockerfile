# =============================================================================
# STAAD AI service - Docker image (small, low memory)
# =============================================================================
#
# What this is:
#   The Python AI service. It relays session audio to Sarvam for speech-to-text
#   and runs the AI features the backend calls: live insights and the safety
#   scan, the end-of-session report and the call-plan agent. It listens on
#   port 4100 and is started by gunicorn.
#
# How to build (run inside the ai/ folder):
#   docker build -t staad-ai .
#
# How to run:
#   docker run -p 4100:4100 --env-file .env staad-ai
#
#   -p 4100:4100     makes the relay reachable at http://localhost:4100
#   --env-file .env  gives the container your settings
#
# Where the settings come from:
#   Read when the container starts (see .env.example):
#     SARVAM_API_KEY, SARVAM_WS_URL            speech-to-text
#     STT_NOISE_SUPPRESSION, STT_DENOISE_*     RNNoise on the speech-to-text audio
#     OPENROUTER_API_KEY, OPENROUTER_*_MODEL   the AI features
#     DATABASE_URL (app database) and
#     DATABASE_URL_2 (HIPAA database)          searches, same values as backend-express/.env
#     NVIDIA_API_KEY                           embeddings for the searches
#     STT_TOKEN_SECRET                         same value as in backend-express/.env
#     ALLOWED_ORIGINS                          sites allowed to connect
#   WEB_CONCURRENCY sets how many worker processes run (default 1).
#
# Kept small and light:
#   - Packages are installed into a virtual environment in a build stage. The
#     final image gets only that environment, without pip, setuptools, wheel,
#     caches, tests or compiled-bytecode folders.
#   - One gunicorn worker by default and glibc keeps fewer memory pools
#     (MALLOC_ARENA_MAX=2), which lowers idle RAM.
#
# Safety:
#   NODE_ENV=production is set below. In production the relay refuses every
#   connection if STT_TOKEN_SECRET is missing, instead of letting anyone in.
# =============================================================================


# -----------------------------------------------------------------------------
# Stage 1: install the Python packages into /opt/venv
# -----------------------------------------------------------------------------
FROM python:3.12-slim AS build

ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONDONTWRITEBYTECODE=1

RUN python -m venv /opt/venv

COPY requirements.txt requirements-rnnoise.txt /tmp/

# Install websockets, gunicorn, pypdf, psycopg and numpy (prebuilt wheels: no
# compiler needed), then pyrnnoise for its bundled RNNoise library only
# (--no-deps skips matplotlib, audiolab, ..., which the service doesn't use;
# stt/denoise.py loads the library directly). Then remove the installer tools
# and anything not loaded.
RUN /opt/venv/bin/pip install --no-compile -r /tmp/requirements.txt \
 && /opt/venv/bin/pip install --no-compile --no-deps -r /tmp/requirements-rnnoise.txt \
 && /opt/venv/bin/python -m pip uninstall -y pip setuptools wheel \
 && find /opt/venv -depth \( -name '__pycache__' -o -name 'tests' -o -name 'test' \) -type d \
      -path '*/site-packages/*' -exec rm -rf {} + \
 && find /opt/venv -type f \( -name '*.pyc' -o -name '*.pyo' -o -name '*.pyi' \) -delete \
 && rm -f /opt/venv/bin/activate* /opt/venv/bin/Activate.ps1


# -----------------------------------------------------------------------------
# Stage 2: the image that runs
# -----------------------------------------------------------------------------
FROM python:3.12-slim

WORKDIR /app

# NODE_ENV=production: see "Safety" above. PYTHONUNBUFFERED prints logs at
# once. gunicorn's control socket goes in /tmp (the "app" user has no home).
ENV NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PATH="/opt/venv/bin:$PATH" \
    WEB_CONCURRENCY=1 \
    MALLOC_ARENA_MAX=2 \
    GUNICORN_CMD_ARGS="--control-socket /tmp/gunicorn.ctl"

COPY --from=build /opt/venv /opt/venv

# The service code:
#   server.py         the WebSocket server and /health
#   worker.py         lets gunicorn run the WebSocket server
#   gunicorn.conf.py  port, worker type and logging
#   internal.py       the endpoint the backend calls for insights and reports
#   openrouter.py     OpenRouter chat, shared by the AI features
#   rag.py            Postgres + NVIDIA embeddings, shared by the searches
#   env_unquote.py    strips quotes pasted into env values; loaded first
#   stt/              the speech-to-text relay
#   call_plan/        the call-plan AI agent
#   copilot/          AI insights ("Analyse") and the safety scan
#   report/           the end-of-session report
#   staad_ai/         the STAAD retrieval and context pipeline (its datasets,
#                     benchmark results and docs are left out by .dockerignore)
# scripts/ (filling the search tables) is run by hand, not in the image.
COPY server.py worker.py gunicorn.conf.py internal.py openrouter.py rag.py env_unquote.py ./
COPY stt ./stt
COPY call_plan ./call_plan
COPY copilot ./copilot
COPY report ./report
COPY staad_ai ./staad_ai

# Do not run as root.
RUN useradd --system --uid 10001 --no-create-home app
USER app

EXPOSE 4100

# Docker checks every 30 seconds that /health still answers.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:4100/health', timeout=4)"

# gunicorn reads its settings from gunicorn.conf.py.
CMD ["gunicorn"]
