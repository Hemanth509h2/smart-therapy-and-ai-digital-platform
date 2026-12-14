# =============================================================================
# STAAD backend (Express) - Docker image (small, low memory)
# =============================================================================
#
# What this is:
#   The backend API (Express + Prisma), compiled to dist/ and started with
#   node. It listens on port 4000.
#
# How to build (run inside the backend-express/ folder):
#   docker build -t staad-backend-express .
#
# How to run:
#   docker run -p 4000:4000 --env-file .env staad-backend-express
#
# Everything (DATABASE_URL, FIREBASE_*, LIVEKIT_*, ...) comes from the
# environment at start-up. Nothing secret is copied into the image
# (.dockerignore leaves out .env).
#
# Kept small and light:
#   - The final image is plain Debian plus the `node` program only. npm, npx,
#     yarn and corepack (about 50 MB) are not in it; nothing at runtime needs them.
#   - Dev packages, type definitions, source maps, docs and Prisma's unused
#     WebAssembly engines are removed before copying.
#   - Node's memory is capped by NODE_MAX_OLD_SPACE_MB (default 384 MB) and
#     glibc keeps fewer memory pools (MALLOC_ARENA_MAX=2), which lowers idle RAM.
#     A heavy admin page or report needs more? docker run -e NODE_MAX_OLD_SPACE_MB=768 ...
#
# Database schema changes (from your own machine, inside backend-express/; the
# image does not contain the Prisma command-line tool):
#   HIPAA database:  npx prisma db push
#   App database:    NEVER `db push`. It still holds tables that are not in
#                    prisma/app/schema.prisma (the feedback board, n8n), and a
#                    push would drop them. Apply the SQL files in
#                    scripts/maintenance/ instead:
#                    npx prisma db execute --schema prisma/app/schema.prisma --file scripts/maintenance/<file>.sql
#   Admin > System health shows a database as "Check" when an update is missing.
# =============================================================================


# -----------------------------------------------------------------------------
# Stage 1: build, then strip everything the server doesn't load
# -----------------------------------------------------------------------------
# Node 22: "engines" in package.json and /.nvmrc use the same major.
FROM node:22-bookworm-slim AS build

# Prisma's engine needs OpenSSL to be detected while generating the client.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first so Docker caches them. The install runs `prisma
# generate`, which needs the Prisma schema.
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN --mount=type=cache,id=npm,target=/root/.npm \
    npm ci --prefer-offline --no-audit --no-fund

# Compile TypeScript to dist/, drop the dev packages (the generated Prisma
# clients stay), then delete files no running server reads.
COPY . .
RUN npm run build \
 && npm prune --omit=dev --no-audit --no-fund \
 && find node_modules dist -type f \( \
      -name '*.md' -o -name '*.markdown' -o -name '*.map' \
      -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.tsbuildinfo' \
      -o -iname 'CHANGELOG*' -o -iname 'HISTORY*' \
      -o -name '.eslintrc*' -o -name '.prettierrc*' -o -name '.editorconfig' \
      -o -name '.npmignore' -o -name '.travis.yml' \) -delete \
 && find node_modules -type d \( -name '__tests__' -o -name '.github' \) -prune -exec rm -rf {} + \
 # Prisma: both schemas use engineType = "client" (pg driver adapter, so the
 # same client runs on Workers). Every query goes through the WebAssembly query
 # COMPILER, which the generated clients load from their own folder
 # (query_compiler_bg.js + query_compiler_bg.wasm): keep those, or every
 # database call fails with a 500. Only the WebAssembly query ENGINE is unused.
 && rm -f node_modules/@prisma/client/runtime/query_engine_bg.* \
 && find node_modules/.prisma -type f -name 'query_engine_bg.*' -delete \
 && rm -rf /root/.npm


# -----------------------------------------------------------------------------
# Stage 2: the image that runs - Debian + the node binary + the app
# -----------------------------------------------------------------------------
FROM debian:bookworm-slim

# OpenSSL and CA certificates: Prisma's engine connects to Postgres over TLS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/* /usr/share/doc/* /usr/share/man/* \
 && groupadd --gid 1000 node \
 && useradd --uid 1000 --gid node --no-create-home --shell /usr/sbin/nologin node

# Only the node program from the official image (same Debian, same glibc).
COPY --from=build /usr/local/bin/node /usr/local/bin/node
# Fail the build here, not at start-up, if a library node needs were missing.
RUN node --version

WORKDIR /app

ENV NODE_ENV=production \
    PORT=4000 \
    NODE_MAX_OLD_SPACE_MB=384 \
    MALLOC_ARENA_MAX=2

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/prisma ./prisma

# Do not run as root.
USER node

EXPOSE 4000

# The root URL answers {"status":"ok"}.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

# The heap cap comes from NODE_MAX_OLD_SPACE_MB, so it can be changed per container.
CMD ["sh", "-c", "exec node --max-old-space-size=${NODE_MAX_OLD_SPACE_MB} dist/server.js"]
