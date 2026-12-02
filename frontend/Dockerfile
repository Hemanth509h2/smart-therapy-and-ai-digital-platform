# =============================================================================
# STAAD frontend - Docker image (small, low memory)
# =============================================================================
#
# What this is:
#   The website (Next.js). It listens on port 3000.
#
# How to build (run inside the frontend/ folder):
#   docker build -t staad-frontend .
#
# How to run:
#   docker run -p 3000:3000 -e SERVER_STATS_SECRET=... staad-frontend
#
#   -p 3000:3000   makes the site reachable at http://localhost:3000
#
# Where the settings come from:
#   frontend/.env is used while BUILDING. All its values must be NEXT_PUBLIC_*
#   (or BACKEND_URL), which Next.js writes into the JavaScript sent to the
#   browser, so they are public anyway. The build refuses anything else.
#   To change one (for example NEXT_PUBLIC_API_URL), edit .env and build again,
#   or pass it with --build-arg (docker-compose.yml does this).
#   Server-only secrets such as SERVER_STATS_SECRET are given to the running
#   container (-e or docker-compose.yml), never built into the image.
#
# Kept small and light:
#   - The final image is plain Debian plus the `node` program and Next.js's
#     standalone server only. npm, npx, yarn and corepack are not in it.
#   - Docs, type definitions and source maps are stripped before copying.
#   - Node's memory is capped by NODE_MAX_OLD_SPACE_MB (default 320 MB) and
#     glibc keeps fewer memory pools (MALLOC_ARENA_MAX=2), which lowers idle RAM.
#   The BUILD itself needs a lot of RAM (Next.js compiling); only while building.
# =============================================================================


# -----------------------------------------------------------------------------
# Stage 1: build the site, then strip the standalone server
# -----------------------------------------------------------------------------
# Node 22, as in /.nvmrc.
FROM node:22-bookworm-slim AS build

WORKDIR /app

# Do not send anonymous usage data to Next.js during the build.
ENV NEXT_TELEMETRY_DISABLED=1
# Ask Next.js for a "standalone" build: a small server.js with only the files
# it needs. next.config.mjs only turns this on when this variable is set.
ENV NEXT_OUTPUT=standalone

# Optional: the public addresses the browser uses. When passed with
# --build-arg they replace the values in .env.
#   NEXT_PUBLIC_API_URL        backend API, e.g. https://app.example.com
#   NEXT_PUBLIC_STT_RELAY_URL  speech-to-text relay, e.g. https://app.example.com
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_STT_RELAY_URL

# Dependencies first so Docker caches them. Downloads are kept in a build
# cache (not in the image).
COPY package.json package-lock.json ./
RUN --mount=type=cache,id=npm,target=/root/.npm \
    npm ci --prefer-offline --no-audit --no-fund

# Now the rest of the source code (including .env).
COPY . .

# Stop early with a clear message if .env is missing.
RUN if [ ! -f .env ]; then \
      echo "frontend/.env is missing: copy .env.example to .env and fill it in." >&2; \
      exit 1; \
    fi

# Refuse server-side secrets in the env files. Next.js copies .env and
# .env.production into the standalone output, so anything in them would end
# up in the final image.
RUN for f in .env .env.production; do \
      [ -f "$f" ] || continue; \
      bad=$(grep -E '^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=' "$f" \
        | sed -E 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*).*/\2/' \
        | grep -Ev '^(NEXT_PUBLIC_[A-Za-z0-9_]*|BACKEND_URL)$' || true); \
      if [ -n "$bad" ]; then \
        echo "frontend/$f holds server-only settings that would be copied into the image: $(echo $bad)." >&2; \
        echo "Move them to frontend/.env.local (local development) and the container environment." >&2; \
        exit 1; \
      fi; \
    done

# Compile the site (this also downloads the MediaPipe face model into
# public/mediapipe, so the build needs internet access), then remove from the
# standalone server what it never loads. Next.js keeps its compile cache in a
# build cache (not in the image).
RUN --mount=type=cache,id=frontend-next-cache,target=/app/.next/cache \
    npm run build \
 && find .next/standalone -type f \( \
      -name '*.md' -o -name '*.markdown' -o -name '*.map' \
      -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.tsbuildinfo' \
      -o -iname 'CHANGELOG*' -o -iname 'HISTORY*' \) -delete \
 && find .next/standalone/node_modules -type d \( -name '__tests__' -o -name '.github' \) -prune -exec rm -rf {} + \
 && find .next/static -type f -name '*.map' -delete \
 && rm -rf /root/.npm


# -----------------------------------------------------------------------------
# Stage 2: the image that runs - Debian + the node binary + the standalone site
# -----------------------------------------------------------------------------
FROM debian:bookworm-slim

RUN groupadd --gid 1000 node \
 && useradd --uid 1000 --gid node --no-create-home --shell /usr/sbin/nologin node

# Only the node program from the official image (same Debian, same glibc).
COPY --from=build /usr/local/bin/node /usr/local/bin/node
# Fail the build here, not at start-up, if a library node needs were missing.
RUN node --version

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1 \
    NODE_MAX_OLD_SPACE_MB=320 \
    MALLOC_ARENA_MAX=2

# The standalone server, the static files (JS, CSS) and the public folder
# (images, MediaPipe model), owned by the "node" user.
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public

# Do not run as root.
USER node

EXPOSE 3000

# Docker checks every 30 seconds that the home page still loads.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/').then(r => process.exit(r.status < 500 ? 0 : 1), () => process.exit(1))"

# The heap cap comes from NODE_MAX_OLD_SPACE_MB, so it can be changed per container.
CMD ["sh", "-c", "exec node --max-old-space-size=${NODE_MAX_OLD_SPACE_MB} server.js"]
