# =============================================================================
# STAAD n8n - Docker image (low memory)
# =============================================================================
#
# What this is:
#   n8n (workflow automation) with the four STAAD workflows from this folder:
#     01 daily doctor schedule, 02 session reminders,
#     03 send session link, 04 doctor WhatsApp chatbot.
#   It listens on port 5678.
#
# How to build (run inside the n8n/ folder):
#   docker build -t staad-n8n .
#
# How to run:
#   docker run -p 5678:5678 \
#     -v staad-n8n-data:/home/node/.n8n \
#     -e STAAD_BACKEND_URL=https://api.example.com \
#     staad-n8n
#
#   -p 5678:5678                      opens the n8n editor at http://localhost:5678
#   -v staad-n8n-data:/home/node/.n8n keeps workflows, credentials and n8n's
#                                     encryption key between restarts (important!)
#   -e STAAD_BACKEND_URL=...          the backend address used by the workflows
#
# What happens on the first start:
#   docker/entrypoint.sh imports the four workflows, replacing
#   https://YOUR-BACKEND-URL with STAAD_BACKEND_URL. This happens only once per
#   data volume, so changes you make in n8n are never overwritten.
#
# After the first start, in the n8n editor:
#   Create the credentials (x-api-key header auth, WhatsApp, Anthropic), pick
#   them on the nodes, then activate the workflows. See README.md.
#
# Kept light (the official image is already a small Alpine image, so the
# saving is in RAM and in the data volume):
#   - Node's memory is capped by NODE_MAX_OLD_SPACE_MB (default 512 MB).
#   - Telemetry, version checks, the template gallery and onboarding surveys
#     are off.
#   - Execution history stays small: successful runs are not stored, failed
#     ones are pruned after 7 days (at most 2000 kept), and the SQLite database
#     is compacted on start.
#   Want successful runs in the history again (e.g. while debugging)?
#     docker run -e EXECUTIONS_DATA_SAVE_ON_SUCCESS=all ...
# =============================================================================


# Start from the official n8n image (pinned version).
FROM n8nio/n8n:2.43.7

# The workflows are scheduled in India time; then the memory settings above.
ENV GENERIC_TIMEZONE=Asia/Kolkata \
    TZ=Asia/Kolkata \
    NODE_MAX_OLD_SPACE_MB=512 \
    N8N_DIAGNOSTICS_ENABLED=false \
    N8N_VERSION_NOTIFICATIONS_ENABLED=false \
    N8N_TEMPLATES_ENABLED=false \
    N8N_PERSONALIZATION_ENABLED=false \
    N8N_HIRING_BANNER_ENABLED=false \
    EXECUTIONS_DATA_SAVE_ON_SUCCESS=none \
    EXECUTIONS_DATA_SAVE_ON_PROGRESS=false \
    EXECUTIONS_DATA_PRUNE=true \
    EXECUTIONS_DATA_MAX_AGE=168 \
    EXECUTIONS_DATA_PRUNE_MAX_COUNT=2000 \
    DB_SQLITE_VACUUM_ON_STARTUP=true

# The four workflow files and the start script that imports them once.
COPY --chown=node:node 0*.json /staad/workflows/
COPY --chown=node:node docker/entrypoint.sh /staad/entrypoint.sh

# The port n8n listens on.
EXPOSE 5678

# Docker checks every 30 seconds that n8n still answers.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -qO- http://127.0.0.1:5678/healthz > /dev/null || exit 1

# Set NODE_OPTIONS from NODE_MAX_OLD_SPACE_MB (so it can be changed per
# container), then run our start script, which starts n8n the normal way.
ENTRYPOINT ["tini", "--", "/bin/sh", "-c", "export NODE_OPTIONS=\"--max-old-space-size=${NODE_MAX_OLD_SPACE_MB} ${NODE_OPTIONS:-}\"; exec /bin/sh /staad/entrypoint.sh \"$@\"", "--"]
