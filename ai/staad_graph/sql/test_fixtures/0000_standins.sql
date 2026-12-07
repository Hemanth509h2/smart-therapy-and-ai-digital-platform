-- TEST ONLY. Minimal stand-ins for the Prisma tables the graph references, for a
-- DISPOSABLE validation database (e.g. the Neon project "staad-graph-validation").
-- NEVER run this against a STAAD application or HIPAA database: there the real Prisma
-- tables already exist, and this file refuses to run if any of them does.
--
-- Only the columns the graph's foreign keys and triggers use are created. Names,
-- text ids and ON DELETE behaviour follow backend/prisma (no @@map):
--   Session.clientId      -> ProfileClient  (no cascade)
--   SessionReport.sessionId (unique) -> Session        ON DELETE CASCADE
--   TherapistNote.sessionId -> Session                 ON DELETE CASCADE
--   ProgressReport.clientId -> ProfileClient           ON DELETE CASCADE
--   ProgressNote.reportId?  -> ProgressReport          ON DELETE CASCADE
--   ProgressNote.clientId   -> ProfileClient           ON DELETE CASCADE
--   ProgressMetric.clientId -> ProfileClient           ON DELETE CASCADE
-- Apply BEFORE sql/0001-0008, as the database admin (migration) role.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public."ProfileClient"') IS NOT NULL OR to_regclass('public."Session"') IS NOT NULL THEN
    RAISE EXCEPTION 'Prisma tables already exist: this is not a disposable validation database';
  END IF;
END $$;

CREATE TABLE public."ProfileClient" (
  id            text PRIMARY KEY,
  "therapistId" text
);

CREATE TABLE public."Session" (
  id            text PRIMARY KEY,
  "therapistId" text NOT NULL,
  "clientId"    text NOT NULL REFERENCES public."ProfileClient"(id)
);

CREATE TABLE public."SessionReport" (
  id            text PRIMARY KEY,
  "sessionId"   text NOT NULL UNIQUE REFERENCES public."Session"(id) ON DELETE CASCADE,
  "therapistId" text NOT NULL,
  "clientId"    text NOT NULL
);

CREATE TABLE public."TherapistNote" (
  id            text PRIMARY KEY,
  "sessionId"   text NOT NULL REFERENCES public."Session"(id) ON DELETE CASCADE,
  "therapistId" text NOT NULL
);

CREATE TABLE public."ProgressReport" (
  id            text PRIMARY KEY,
  "clientId"    text NOT NULL REFERENCES public."ProfileClient"(id) ON DELETE CASCADE,
  "therapistId" text NOT NULL
);

CREATE TABLE public."ProgressNote" (
  id            text PRIMARY KEY,
  "reportId"    text REFERENCES public."ProgressReport"(id) ON DELETE CASCADE,
  "clientId"    text NOT NULL REFERENCES public."ProfileClient"(id) ON DELETE CASCADE,
  "therapistId" text NOT NULL
);

CREATE TABLE public."ProgressMetric" (
  id            text PRIMARY KEY,
  "clientId"    text NOT NULL REFERENCES public."ProfileClient"(id) ON DELETE CASCADE,
  "therapistId" text NOT NULL,
  "sessionId"   text
);

COMMIT;
