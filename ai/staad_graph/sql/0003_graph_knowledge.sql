-- Shared, curated knowledge. DRAFT (Phase 2B): NOT applied to any database.
--
-- PHI boundary: these tables have NO therapist, client or session columns, and
-- source references may only be knowledge documents (or synthetic fixtures in a
-- test database). The absence of client ids does not by itself prove the absence
-- of PHI, so every write must also be covered by a curation record (below),
-- created by a verified knowledge curator after de-identification review.
-- Client-derived text is never copied here automatically.

BEGIN;

CREATE TABLE graph_knowledge.curation (
  curation_pk   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id        text NOT NULL UNIQUE,
  curator_id    text NOT NULL,
  deidentified  boolean NOT NULL CHECK (deidentified),          -- explicit attestation
  method        text NOT NULL CHECK (length(btrim(method)) > 0),
  attested_at   timestamptz NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE graph_knowledge.node (
  node_id      text PRIMARY KEY CHECK (node_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'),
  node_type    text NOT NULL,
  category     text NOT NULL DEFAULT 'knowledge' CHECK (category = 'knowledge'),
  label        text NOT NULL CHECK (length(label) BETWEEN 1 AND 500),
  attribution  text NOT NULL DEFAULT 'knowledge_source' CHECK (attribution = 'knowledge_source'),
  derivation   text NOT NULL DEFAULT 'knowledge_curation' CHECK (derivation = 'knowledge_curation'),
  access       text NOT NULL DEFAULT 'standard' CHECK (access IN ('standard', 'sensitive', 'restricted')),
  properties   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(properties) = 'object'),
  fingerprint  char(64) NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  synthetic    boolean NOT NULL DEFAULT false,
  observed_at    timestamptz,
  observed_date  date,
  curation_pk  bigint NOT NULL REFERENCES graph_knowledge.curation,  -- no uncurated knowledge
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL CHECK (updated_at >= created_at),
  FOREIGN KEY (node_type, category) REFERENCES graph_meta.node_type (node_type, category),
  UNIQUE (node_id, node_type)
);

CREATE TABLE graph_knowledge.edge (
  edge_id         text PRIMARY KEY CHECK (edge_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'),
  relationship    text NOT NULL,
  source_node_id  text NOT NULL,
  source_type     text NOT NULL,
  target_node_id  text NOT NULL,
  target_type     text NOT NULL,
  attribution     text NOT NULL DEFAULT 'knowledge_source' CHECK (attribution = 'knowledge_source'),
  derivation      text NOT NULL DEFAULT 'knowledge_curation' CHECK (derivation = 'knowledge_curation'),
  access          text NOT NULL CHECK (access IN ('standard', 'sensitive', 'restricted')),
  properties      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(properties) = 'object'),
  fingerprint     char(64) NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  synthetic       boolean NOT NULL DEFAULT false,
  observed_at     timestamptz,
  observed_date   date,
  curation_pk     bigint NOT NULL REFERENCES graph_knowledge.curation,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL CHECK (updated_at >= created_at),
  CHECK (source_node_id <> target_node_id),
  FOREIGN KEY (source_node_id, source_type) REFERENCES graph_knowledge.node (node_id, node_type) ON DELETE CASCADE,
  FOREIGN KEY (target_node_id, target_type) REFERENCES graph_knowledge.node (node_id, node_type) ON DELETE CASCADE,
  FOREIGN KEY (source_type, relationship, target_type) REFERENCES graph_meta.relationship_rule
);

CREATE TABLE graph_knowledge.source_ref (
  ref_pk        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  node_id       text REFERENCES graph_knowledge.node ON DELETE CASCADE,
  edge_id       text REFERENCES graph_knowledge.edge ON DELETE CASCADE,
  source_type   text NOT NULL CHECK (source_type IN ('knowledge_document', 'synthetic_fixture')),
  source_id     text NOT NULL,
  locator       text CHECK (length(locator) <= 200),
  content_hash  char(64) CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  captured_at   timestamptz,
  synthetic     boolean NOT NULL DEFAULT false,
  CHECK (num_nonnulls(node_id, edge_id) = 1),
  CHECK (source_type <> 'synthetic_fixture' OR synthetic)
  -- deliberately no session_id column: shared knowledge cannot cite a session
);

CREATE TABLE graph_knowledge.review (
  review_pk         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  node_id           text REFERENCES graph_knowledge.node ON DELETE CASCADE,
  edge_id           text REFERENCES graph_knowledge.edge ON DELETE CASCADE,
  decision          text NOT NULL CHECK (decision IN ('confirmed', 'rejected')),
  reviewer_id       text NOT NULL,
  reviewer_role     text NOT NULL CHECK (reviewer_role = 'knowledge_curator'),
  reviewed_at       timestamptz NOT NULL,                       -- GraphAuthority's trusted clock
  recorded_at       timestamptz NOT NULL DEFAULT now(),
  fact_fingerprint  char(64) NOT NULL CHECK (fact_fingerprint ~ '^[0-9a-f]{64}$'),
  CHECK (num_nonnulls(node_id, edge_id) = 1),
  CHECK (reviewed_at <= recorded_at + interval '5 minutes')
);

INSERT INTO graph_meta.schema_version (version, description)
VALUES (3, 'shared knowledge tables with curation boundary');

COMMIT;
