-- Deleting plans that have been bought (app database, DATABASE_URL).
--
-- Apply with:  npx prisma db execute --schema prisma/app/schema.prisma --file scripts/maintenance/app-db-plan-deleted-at.sql
--
-- Run it BEFORE deploying the code that uses Plan."deletedAt": Prisma reads
-- every Plan column, so plan lists and every subscription read fail until it
-- exists. Safe to re-run.
--
-- 1. Plan."deletedAt": set when an admin deletes a plan that has subscriptions
--    or requests on record. The row (and its history) stays; it just leaves
--    every list and can't be bought.
-- 2. Plan names unique among live plans only, so a deleted plan's name can be
--    used again. Replaces the old unique index on "name" with a partial one.
--    Don't run `prisma db push` against this database afterwards: the schema
--    can't express a partial index, so push would drop it.

ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);

-- Prisma made this a unique index; drop it as a constraint too in case it
-- was created that way.
ALTER TABLE "Plan" DROP CONSTRAINT IF EXISTS "Plan_name_key";
DROP INDEX IF EXISTS "Plan_name_key";
CREATE UNIQUE INDEX IF NOT EXISTS "Plan_name_live_key" ON "Plan"("name") WHERE "deletedAt" IS NULL;
