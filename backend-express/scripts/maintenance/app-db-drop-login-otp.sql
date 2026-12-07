-- Drop the LoginOtp table from the app database (DATABASE_URL).
--
-- Apply with:  npx prisma db execute --schema prisma/app/schema.prisma --file scripts/maintenance/app-db-drop-login-otp.sql
--
-- It held the emailed sign-in codes for email-and-password sign-in, which
-- were removed; nothing reads or writes it any more. Run it AFTER deploying
-- the code without the codes (the old code fails closed without the table).
-- Safe to re-run.

DROP TABLE IF EXISTS "LoginOtp";
