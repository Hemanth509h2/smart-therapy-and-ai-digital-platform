-- Rename the module id 'defusion-river' to 'calm-mind' in saved data (app
-- database, DATABASE_URL). The Defusion River module is now Calm Mind, and the
-- code only knows the new id.
--
-- Apply with:  npx prisma db execute --schema prisma/app/schema.prisma --file scripts/maintenance/app-db-rename-calm-mind.sql
--
-- Run it right AFTER deploying the code with the new id: until then, therapists
-- limited to a module list, plans that grant it, and the admin's disabled /
-- featured setting for it still point at the old id. One transaction; safe to
-- re-run. Usage history (labels of past launches) is left as it was.

BEGIN;

-- Per-therapist module access
UPDATE "ProfileTherapist"
   SET "moduleAccess" = array_replace("moduleAccess", 'defusion-river', 'calm-mind')
 WHERE 'defusion-river' = ANY ("moduleAccess");

-- Modules granted by plan terms, requested, and paid for
UPDATE "Subscription"
   SET "moduleAccess" = array_replace("moduleAccess", 'defusion-river', 'calm-mind')
 WHERE 'defusion-river' = ANY ("moduleAccess");

UPDATE "SubscriptionRequest"
   SET "modules" = array_replace("modules", 'defusion-river', 'calm-mind')
 WHERE 'defusion-river' = ANY ("modules");

UPDATE "Payment"
   SET "modules" = array_replace("modules", 'defusion-river', 'calm-mind')
 WHERE 'defusion-river' = ANY ("modules");

-- Admin override (enabled / featured): move it over unless Calm Mind already
-- has its own, then drop the old row.
UPDATE "ModuleSetting" SET "moduleId" = 'calm-mind'
 WHERE "moduleId" = 'defusion-river'
   AND NOT EXISTS (SELECT 1 FROM "ModuleSetting" WHERE "moduleId" = 'calm-mind');
DELETE FROM "ModuleSetting" WHERE "moduleId" = 'defusion-river';

COMMIT;
