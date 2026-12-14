-- Session.transcribedFrom: when live transcription started, for the plan's
-- transcription-minutes limit (HIPAA database, DATABASE_URL_2).
--
-- Apply with:  npx prisma db execute --schema prisma/schema.prisma --file scripts/maintenance/hipaa-db-session-transcribed-from.sql
--
-- Run it BEFORE deploying the code that uses it: Prisma reads every Session
-- column, so the whole app fails to read sessions until it exists. Adds a
-- nullable column and an index only. Safe to re-run.

ALTER TABLE "Session" ADD COLUMN IF NOT EXISTS "transcribedFrom" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "Session_therapistId_transcribedFrom_idx" ON "Session"("therapistId", "transcribedFrom");
