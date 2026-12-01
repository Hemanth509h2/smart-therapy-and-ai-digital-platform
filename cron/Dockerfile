# =============================================================================
# STAAD scheduler - Docker image
# =============================================================================
#
# What this is:
#   A tiny container that calls the backend's two daily jobs (transcript
#   cleanup at 02:00 UTC, subscription expiry at 02:30 UTC). On Vercel,
#   backend-express/vercel.json does this; under Docker Compose this does.
#   See staad-cron.sh for details.
#
# Nothing secret is in the image: CRON_SECRET comes from the environment when
# the container starts (docker-compose.yml passes it from the root .env).
# =============================================================================

FROM alpine:3.22

RUN apk add --no-cache curl

# The schedule is in UTC, like Vercel's.
ENV TZ=UTC

COPY --chmod=755 staad-cron.sh /usr/local/bin/staad-cron

# Do not run as root.
RUN adduser -D -H -u 10001 app
USER app

CMD ["staad-cron"]
