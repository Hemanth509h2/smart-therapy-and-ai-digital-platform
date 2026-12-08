-- Query indexes, December 2026 review (HIPAA database, DATABASE_URL_2).
--
-- Apply with:  npx prisma db execute --schema prisma/schema.prisma --file scripts/maintenance/hipaa-db-perf-indexes.sql
--
-- Safe to re-run. `db execute` sends the file as one batch (one transaction),
-- so no CONCURRENTLY: each build briefly blocks writes to its table, which
-- takes well under a second at STAAD's table sizes. Run it at a quiet time.

-- Plan-ended notices and automation-email dedup filter AuditLog by action and
-- time. The new index also serves lookups by action alone, so the old one goes.
CREATE INDEX IF NOT EXISTS "AuditLog_action_createdAt_idx" ON "AuditLog"("action", "createdAt");
DROP INDEX IF EXISTS "AuditLog_action_idx";

-- The daily cleanup deletes WhatsApp message records by age.
CREATE INDEX IF NOT EXISTS "WhatsAppMessage_createdAt_idx" ON "WhatsAppMessage"("createdAt");

-- Plan limits count a therapist's sessions created this month.
CREATE INDEX IF NOT EXISTS "Session_therapistId_createdAt_idx" ON "Session"("therapistId", "createdAt");
