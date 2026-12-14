-- Plans: live-transcription (STT) minutes, voice (TTS) on/off, therapist-built
-- custom plans; top-ups: transcription minutes (app database, DATABASE_URL).
--
-- Apply with:  npx prisma db execute --schema prisma/app/schema.prisma --file scripts/maintenance/app-db-stt-tts-custom-plans.sql
--
-- Run it BEFORE deploying the code that uses these columns: Prisma reads
-- every Plan column, so plan lists and every subscription read fail until
-- they exist. Only adds things; existing plans keep working exactly as now
-- (unlimited transcription, voice included, not custom). Safe to re-run.
-- Needs Postgres 12+ (ADD VALUE inside the batch's transaction; the new value
-- isn't used in this script).

ALTER TYPE "TopUpKind" ADD VALUE IF NOT EXISTS 'STT_MINUTES';

ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "maxSttMinutesPerMonth" INTEGER;
ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "ttsIncluded" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "ownerTherapistId" TEXT;

CREATE INDEX IF NOT EXISTS "Plan_ownerTherapistId_idx" ON "Plan"("ownerTherapistId");
