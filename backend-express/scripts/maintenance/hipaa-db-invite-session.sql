-- Tie each join link (Invite) to one session (HIPAA database, DATABASE_URL_2).
--
-- Apply with:  npx prisma db execute --schema prisma/schema.prisma --file scripts/maintenance/hipaa-db-invite-session.sql
--
-- Run it BEFORE deploying the code that uses Invite.sessionId: Prisma reads
-- every column of Invite, so invite links fail until the column exists.
-- Adds only a nullable column and an index; existing links keep working
-- (a null sessionId resolves the old way). Safe to re-run.

ALTER TABLE "Invite" ADD COLUMN IF NOT EXISTS "sessionId" TEXT;

CREATE INDEX IF NOT EXISTS "Invite_sessionId_idx" ON "Invite"("sessionId");
