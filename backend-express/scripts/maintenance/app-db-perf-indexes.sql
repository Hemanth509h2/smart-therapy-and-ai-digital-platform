-- Query indexes, December 2026 review (app database, DATABASE_URL).
--
-- Apply with:  npx prisma db execute --schema prisma/app/schema.prisma --file scripts/maintenance/app-db-perf-indexes.sql
--
-- Safe to re-run. `db execute` sends the file as one batch (one transaction),
-- so no CONCURRENTLY: each build briefly blocks writes to its table, which
-- takes well under a second at STAAD's table sizes. Run it at a quiet time.

-- Admin session list and usage pages look up UsageEvent by sessionId (was a sequential scan).
CREATE INDEX IF NOT EXISTS "UsageEvent_sessionId_idx" ON "UsageEvent"("sessionId");

-- A professional's payments in a date range (Usage page). The new index also
-- serves lookups by therapistId alone, so the old one goes.
CREATE INDEX IF NOT EXISTS "Payment_therapistId_createdAt_idx" ON "Payment"("therapistId", "createdAt");
DROP INDEX IF EXISTS "Payment_therapistId_idx";

-- The daily cleanup deletes cron runs by age.
CREATE INDEX IF NOT EXISTS "CronRun_startedAt_idx" ON "CronRun"("startedAt");
