#!/bin/sh
# =============================================================================
# STAAD scheduler for Docker: runs the backend's daily jobs.
# =============================================================================
#
# On Vercel, backend-express/vercel.json ("crons") runs these. Under Docker
# Compose nothing else does, so this small container calls them on the same
# schedule (UTC) over the compose network:
#
#   02:00 UTC  GET /api/cleanup-transcripts   clears old transcripts (patient
#                                             data) and expired records
#   02:30 UTC  GET /api/cron/subscriptions    ends expired plans, sends
#                                             renewal reminders
#
# Keep the times in step with vercel.json.
#
# Settings (environment, from docker-compose.yml):
#   CRON_SECRET   the same value as CRON_SECRET in backend-express/.env; sent
#                 as the x-cron-secret header. Required.
#   BACKEND_URL   where the backend is, default http://backend:4000
#
# Run a job by hand (for example to test the secret):
#   docker compose exec cron staad-cron run /api/cron/subscriptions?dryRun=1
#
# Every run writes one line to the log; failures start with "ERROR" and are
# retried 3 times, 1 minute apart. Watch with: docker compose logs -f cron
# =============================================================================

set -u

BACKEND_URL="${BACKEND_URL:-http://backend:4000}"
ATTEMPTS=3
RETRY_WAIT=60

log() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [cron] $*"; }
err() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [cron] ERROR $*" >&2; }

# Calls one job, retrying on failure. Returns 0 on a 2xx answer.
run_job() {
  path="$1"
  if [ -z "${CRON_SECRET:-}" ]; then
    err "$path not run: CRON_SECRET is not set. Put the value from backend-express/.env into the .env next to docker-compose.yml, then: docker compose up -d cron"
    return 1
  fi
  body="$(mktemp)"
  attempt=1
  while [ "$attempt" -le "$ATTEMPTS" ]; do
    # The secret goes in a header read from stdin (-H @-), so it never shows
    # up in the process list.
    status="$(printf 'x-cron-secret: %s\n' "$CRON_SECRET" | curl -sS -o "$body" -w '%{http_code}' \
      --max-time 600 -H @- "$BACKEND_URL$path" 2>"$body.err")" || status="000"
    case "$status" in
      2??)
        log "$path ok (HTTP $status)"
        rm -f "$body" "$body.err"
        return 0
        ;;
    esac
    reason="$(cat "$body.err" 2>/dev/null; head -c 300 "$body" 2>/dev/null)"
    err "$path failed (HTTP $status, attempt $attempt of $ATTEMPTS): $reason"
    if [ "$status" = "401" ]; then
      err "$path: the backend refused CRON_SECRET. It must equal CRON_SECRET in backend-express/.env."
      break
    fi
    attempt=$((attempt + 1))
    [ "$attempt" -le "$ATTEMPTS" ] && sleep "$RETRY_WAIT"
  done
  rm -f "$body" "$body.err"
  err "$path gave up after $ATTEMPTS attempts."
  return 1
}

if [ "${1:-}" = "run" ]; then
  [ -n "${2:-}" ] || { echo "usage: staad-cron run /api/<job path>" >&2; exit 2; }
  run_job "$2"
  exit $?
fi

log "started; backend $BACKEND_URL; jobs at 02:00 and 02:30 UTC"
[ -n "${CRON_SECRET:-}" ] || err "CRON_SECRET is not set: the daily jobs will fail until it is."

# Stop at once on docker stop (the shell is PID 1 and ignores TERM otherwise).
trap 'log "stopping"; exit 0' TERM INT

last_cleanup=""
last_subscriptions=""
while :; do
  now="$(date -u +%H:%M)"
  today="$(date -u +%F)"
  if [ "$now" = "02:00" ] && [ "$last_cleanup" != "$today" ]; then
    last_cleanup="$today"
    run_job /api/cleanup-transcripts &
  fi
  if [ "$now" = "02:30" ] && [ "$last_subscriptions" != "$today" ]; then
    last_subscriptions="$today"
    run_job /api/cron/subscriptions &
  fi
  # In the background, so the trap above runs without waiting for it.
  sleep 20 &
  wait $!
done
