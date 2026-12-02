-- App database: email one-time codes for email-and-password sign-in
-- (lib/auth/loginOtp.ts). Apply from backend-express/:
--   npx prisma db execute --schema prisma/app/schema.prisma --file scripts/maintenance/app-db-login-otp.sql
-- Safe to re-run. Run it BEFORE deploying the code that uses it: until the
-- table exists, email-and-password users can't finish signing in.

CREATE TABLE IF NOT EXISTS "LoginOtp" (
  "userId"     TEXT         NOT NULL,
  "authTime"   INTEGER      NOT NULL,
  "codeHash"   TEXT,
  "expiresAt"  TIMESTAMP(3) NOT NULL,
  "attempts"   INTEGER      NOT NULL DEFAULT 0,
  "sends"      INTEGER      NOT NULL DEFAULT 0,
  "lastSentAt" TIMESTAMP(3),
  "verifiedAt" TIMESTAMP(3),
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LoginOtp_pkey" PRIMARY KEY ("userId", "authTime")
);

CREATE INDEX IF NOT EXISTS "LoginOtp_createdAt_idx" ON "LoginOtp"("createdAt");
