-- Client-scoped graph memory (PHI). DRAFT (Phase 2B): NOT applied to any database.
--
-- Assumptions (verify before applying; see sql/README.md):
--   * Applied to the HIPAA database (DATABASE_URL_2), where public."ProfileClient",
--     public."Session", public."SessionReport", public."TherapistNote",
--     public."ProgressNote", public."ProgressMetric" and public."ProgressReport"
--     exist with text ids (Prisma String ids).
--   * therapist_id is ProfileTherapist.id. ProfileTherapist lives in the APP database,
--     so no foreign key is possible; therapist purges are explicit (purge_therapist).
--   * Ownership of sources and sessions is checked by triggers in 0005, because a
--     foreign key proves only that a row exists, not who owns it.

BEGIN;

CREATE TABLE graph_client.ingest_run (
  run_pk             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id             text NOT NULL,
  therapist_id       text NOT NULL,
  client_id          text NOT NULL REFERENCES public."ProfileClient"(id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('clinician_entry', 'structured_import', 'ai_extraction',
                                                   'fixture_import')),
  extractor_version  text,
  model_id           text,          -- model identifier only; prompts and outputs are never stored here
  started_at         timestamptz NOT NULL,
  finished_at        timestamptz,
  status             text NOT NULL CHECK (status IN ('running', 'committed', 'failed')),
  UNIQUE (therapist_id, client_id, run_id)
);

CREATE TABLE graph_client.node (
  node_pk              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  therapist_id         text NOT NULL,
  client_id            text NOT NULL REFERENCES public."ProfileClient"(id) ON DELETE CASCADE,
  node_id              text NOT NULL CHECK (node_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'),
  node_type            text NOT NULL,
  category             text NOT NULL CHECK (category IN ('client_anchor', 'client_fact')),
  session_id           text REFERENCES public."Session"(id) ON DELETE CASCADE,
  label                text NOT NULL CHECK (length(label) BETWEEN 1 AND 500),
  attribution          text NOT NULL CHECK (attribution IN ('client_reported', 'informant_reported',
                         'clinician_observed', 'clinician_entered', 'system_generated', 'record_system', 'unknown')),
  derivation           text NOT NULL CHECK (derivation IN ('record_linkage', 'structured_import',
                         'clinician_entry', 'ai_extracted', 'ai_inferred', 'unknown')),  -- never transcript_derived
  access               text NOT NULL CHECK (access IN ('standard', 'sensitive', 'restricted')),
  synthetic            boolean NOT NULL DEFAULT false,
  observed_at          timestamptz,
  observed_date        date,
  properties           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(properties) = 'object'),
  fingerprint          char(64) NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  needs_refingerprint  boolean NOT NULL DEFAULT false,  -- set when a cascade removes a source_ref
  run_pk               bigint REFERENCES graph_client.ingest_run ON DELETE SET NULL,
  created_at           timestamptz NOT NULL,
  updated_at           timestamptz NOT NULL CHECK (updated_at >= created_at),
  CHECK (observed_at IS NULL OR observed_date IS NULL),
  CHECK (node_type <> 'Client' OR node_id = client_id),
  CHECK (node_type <> 'Session' OR session_id IS NOT DISTINCT FROM node_id),  -- NULL must not pass
  FOREIGN KEY (node_type, category) REFERENCES graph_meta.node_type (node_type, category),
  UNIQUE (therapist_id, client_id, node_id),
  UNIQUE (therapist_id, client_id, node_id, node_type)
);

CREATE TABLE graph_client.edge (
  edge_pk              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  therapist_id         text NOT NULL,
  client_id            text NOT NULL REFERENCES public."ProfileClient"(id) ON DELETE CASCADE,
  edge_id              text NOT NULL CHECK (edge_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'),
  relationship         text NOT NULL,
  source_type          text NOT NULL,
  target_type          text NOT NULL,
  source_node_id       text,
  source_kg_node_id    text,
  target_node_id       text,
  target_kg_node_id    text,
  session_id           text REFERENCES public."Session"(id) ON DELETE CASCADE,
  attribution          text NOT NULL CHECK (attribution IN ('client_reported', 'informant_reported',
                         'clinician_observed', 'clinician_entered', 'system_generated', 'record_system', 'unknown')),
  derivation           text NOT NULL CHECK (derivation IN ('record_linkage', 'structured_import',
                         'clinician_entry', 'ai_extracted', 'ai_inferred', 'unknown')),
  access               text NOT NULL CHECK (access IN ('standard', 'sensitive', 'restricted')),
  synthetic            boolean NOT NULL DEFAULT false,
  observed_at          timestamptz,
  observed_date        date,
  properties           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(properties) = 'object'),
  fingerprint          char(64) NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  needs_refingerprint  boolean NOT NULL DEFAULT false,
  run_pk               bigint REFERENCES graph_client.ingest_run ON DELETE SET NULL,
  created_at           timestamptz NOT NULL,
  updated_at           timestamptz NOT NULL CHECK (updated_at >= created_at),
  CHECK (observed_at IS NULL OR observed_date IS NULL),
  UNIQUE (therapist_id, client_id, edge_id),
  CHECK (num_nonnulls(source_node_id, source_kg_node_id) = 1),
  CHECK (num_nonnulls(target_node_id, target_kg_node_id) = 1),
  CHECK (source_node_id IS NOT NULL OR target_node_id IS NOT NULL),
  CHECK (coalesce(source_node_id, source_kg_node_id) <> coalesce(target_node_id, target_kg_node_id)),
  CHECK (NOT (relationship = 'HAS_DOCUMENTED_CONDITION' AND derivation IN ('ai_extracted', 'ai_inferred'))),
  -- Composite FKs: endpoints must be in the SAME (therapist, client) partition and of the declared type.
  FOREIGN KEY (therapist_id, client_id, source_node_id, source_type)
    REFERENCES graph_client.node (therapist_id, client_id, node_id, node_type) ON DELETE CASCADE,
  FOREIGN KEY (therapist_id, client_id, target_node_id, target_type)
    REFERENCES graph_client.node (therapist_id, client_id, node_id, node_type) ON DELETE CASCADE,
  FOREIGN KEY (source_kg_node_id, source_type)
    REFERENCES graph_knowledge.node (node_id, node_type) ON DELETE RESTRICT,
  FOREIGN KEY (target_kg_node_id, target_type)
    REFERENCES graph_knowledge.node (node_id, node_type) ON DELETE RESTRICT,
  FOREIGN KEY (source_type, relationship, target_type) REFERENCES graph_meta.relationship_rule
);

CREATE TABLE graph_client.source_ref (
  ref_pk               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  therapist_id         text NOT NULL,
  client_id            text NOT NULL,
  node_id              text,
  edge_id              text,
  source_type          text NOT NULL CHECK (source_type IN (
                         'client_profile', 'session_record', 'session_report', 'therapist_note',
                         'progress_note', 'progress_metric', 'progress_report', 'module_event',
                         'clinician_entry', 'knowledge_document', 'synthetic_fixture', 'synthetic_client_record')),
                         -- never: 'transcript', 'ai_insight'; not yet approved: 'in_call_note'
  source_id            text NOT NULL,
  session_id           text REFERENCES public."Session"(id) ON DELETE CASCADE,
  locator              text CHECK (length(locator) <= 200),
  content_hash         char(64) CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  is_private           boolean,
  edited_by_clinician  boolean,
  captured_at          timestamptz,
  synthetic            boolean NOT NULL DEFAULT false,
  session_report_id    text REFERENCES public."SessionReport"(id)  ON DELETE CASCADE,
  therapist_note_id    text REFERENCES public."TherapistNote"(id)  ON DELETE CASCADE,
  progress_note_id     text REFERENCES public."ProgressNote"(id)   ON DELETE CASCADE,
  progress_metric_id   text REFERENCES public."ProgressMetric"(id) ON DELETE CASCADE,
  progress_report_id   text REFERENCES public."ProgressReport"(id) ON DELETE CASCADE,
  session_record_id    text REFERENCES public."Session"(id)        ON DELETE CASCADE,
  client_profile_id    text REFERENCES public."ProfileClient"(id)  ON DELETE CASCADE,
  CHECK (num_nonnulls(node_id, edge_id) = 1),
  FOREIGN KEY (therapist_id, client_id, node_id)
    REFERENCES graph_client.node (therapist_id, client_id, node_id) ON DELETE CASCADE,
  FOREIGN KEY (therapist_id, client_id, edge_id)
    REFERENCES graph_client.edge (therapist_id, client_id, edge_id) ON DELETE CASCADE,
  CHECK ((source_type = 'session_report')  = (session_report_id  IS NOT NULL)),
  CHECK ((source_type = 'therapist_note')  = (therapist_note_id  IS NOT NULL)),
  CHECK ((source_type = 'progress_note')   = (progress_note_id   IS NOT NULL)),
  CHECK ((source_type = 'progress_metric') = (progress_metric_id IS NOT NULL)),
  CHECK ((source_type = 'progress_report') = (progress_report_id IS NOT NULL)),
  CHECK ((source_type = 'session_record')  = (session_record_id  IS NOT NULL)),
  CHECK ((source_type = 'client_profile')  = (client_profile_id  IS NOT NULL)),
  CHECK (source_id = coalesce(session_report_id, therapist_note_id, progress_note_id, progress_metric_id,
                              progress_report_id, session_record_id, client_profile_id, source_id)),
  CHECK (source_type NOT IN ('therapist_note', 'progress_note') OR is_private = false),  -- never private notes
  CHECK (is_private IS NOT TRUE),
  CHECK (source_type <> 'session_report' OR content_hash IS NOT NULL),
  CHECK (edited_by_clinician IS NULL OR source_type = 'session_report'),
  CHECK (source_type NOT IN ('synthetic_fixture', 'synthetic_client_record') OR synthetic)
);

CREATE TABLE graph_client.review (
  review_pk             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  therapist_id          text NOT NULL,
  client_id             text NOT NULL,
  node_id               text,
  edge_id               text,
  decision              text NOT NULL CHECK (decision IN ('confirmed', 'rejected')),
  reviewer_id           text NOT NULL,
  reviewer_role         text NOT NULL CHECK (reviewer_role = 'clinician'),
  reviewed_at           timestamptz NOT NULL,
  recorded_at           timestamptz NOT NULL DEFAULT now(),
  fact_fingerprint      char(64) NOT NULL CHECK (fact_fingerprint ~ '^[0-9a-f]{64}$'),
  evidence_ids          text[] NOT NULL DEFAULT '{}',
  evidence_fingerprint  char(64) CHECK (evidence_fingerprint ~ '^[0-9a-f]{64}$'),
  CHECK (num_nonnulls(node_id, edge_id) = 1),
  CHECK (reviewer_id = therapist_id),
  CHECK (reviewed_at <= recorded_at + interval '5 minutes'),
  CHECK (cardinality(evidence_ids) = 0 OR evidence_fingerprint IS NOT NULL),
  FOREIGN KEY (therapist_id, client_id, node_id)
    REFERENCES graph_client.node (therapist_id, client_id, node_id) ON DELETE CASCADE,
  FOREIGN KEY (therapist_id, client_id, edge_id)
    REFERENCES graph_client.edge (therapist_id, client_id, edge_id) ON DELETE CASCADE
);

CREATE TABLE graph_client.access_log (     -- append-only; counts only, never content
  log_pk           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  therapist_id     text NOT NULL,
  client_id        text NOT NULL,          -- no FK: retained after deletion (retention period: DECISION)
  purpose          text NOT NULL,
  environment      text NOT NULL CHECK (environment IN ('production', 'test')),
  policy_version   text NOT NULL,
  facts_included   integer NOT NULL CHECK (facts_included >= 0),
  facts_withheld   integer NOT NULL CHECK (facts_withheld >= 0),
  at               timestamptz NOT NULL DEFAULT now()
);

INSERT INTO graph_meta.schema_version (version, description)
VALUES (4, 'client-scoped graph tables');

COMMIT;
