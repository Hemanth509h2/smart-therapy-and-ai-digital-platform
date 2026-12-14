-- App database: outgoing email queue (lib/email/queue.ts, model MailJob).
-- Apply from backend-express/ BEFORE deploying the code that uses it:
--   npx prisma db execute --schema prisma/app/schema.prisma --file scripts/maintenance/app-db-mail-queue.sql
-- Safe to re-run. Until this runs, emails are still sent, directly (as before
-- the queue), because notify() falls back to a direct send when the insert fails.

CREATE TABLE IF NOT EXISTS "MailJob" (
  "id"            TEXT         NOT NULL,
  "kind"          TEXT         NOT NULL,
  "priority"      INTEGER      NOT NULL,
  "tag"           TEXT,
  "to"            TEXT         NOT NULL,
  "subject"       TEXT         NOT NULL,
  "html"          TEXT         NOT NULL,
  "text"          TEXT         NOT NULL,
  "replyTo"       TEXT,
  "headers"       JSONB,
  "status"        TEXT         NOT NULL DEFAULT 'PENDING',
  "attempts"      INTEGER      NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lockedUntil"   TIMESTAMP(3),
  "lastError"     TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt"        TIMESTAMP(3),
  CONSTRAINT "MailJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "MailJob_status_priority_nextAttemptAt_idx" ON "MailJob"("status", "priority", "nextAttemptAt");
CREATE INDEX IF NOT EXISTS "MailJob_createdAt_idx" ON "MailJob"("createdAt");
