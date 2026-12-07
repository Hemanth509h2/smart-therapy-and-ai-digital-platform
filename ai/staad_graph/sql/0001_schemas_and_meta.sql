-- STAAD longitudinal knowledge graph: schemas and ontology metadata.
-- DRAFT (Phase 2B): NOT applied to any database. Review sql/README.md before use.
-- Target: the HIPAA database (DATABASE_URL_2), PostgreSQL 14+.
-- These schemas are invisible to Prisma (no multiSchema), so `prisma db push`
-- never manages them. Never apply these files with `prisma db push` or `migrate`.

BEGIN;

CREATE SCHEMA graph_meta;       -- ontology mirror and versioning (no PHI)
CREATE SCHEMA graph_knowledge;  -- shared, curated knowledge (no client columns; curation required)
CREATE SCHEMA graph_client;     -- client-scoped memory (PHI; row-level security)

CREATE TABLE graph_meta.schema_version (
  version      integer PRIMARY KEY,
  description  text NOT NULL,
  applied_at   timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION graph_meta.access_rank(a text) RETURNS smallint
  LANGUAGE sql IMMUTABLE STRICT AS
$$ SELECT CASE a WHEN 'standard' THEN 0 WHEN 'sensitive' THEN 1 WHEN 'restricted' THEN 2 END::smallint $$;

-- Seeded by 0002 (generated from staad_graph.ontology; a unit test keeps them in sync).
CREATE TABLE graph_meta.node_type (
  node_type       text PRIMARY KEY,
  category        text NOT NULL CHECK (category IN ('client_anchor', 'client_fact', 'knowledge')),
  minimum_access  text NOT NULL CHECK (minimum_access IN ('standard', 'sensitive', 'restricted')),
  UNIQUE (node_type, category)
);

-- Every allowed (source type, relationship, target type) triple, with the edge's access floor.
CREATE TABLE graph_meta.relationship_rule (
  source_type     text NOT NULL REFERENCES graph_meta.node_type,
  relationship    text NOT NULL,
  target_type     text NOT NULL REFERENCES graph_meta.node_type,
  minimum_access  text NOT NULL CHECK (minimum_access IN ('standard', 'sensitive', 'restricted')),
  is_diagnostic   boolean NOT NULL DEFAULT false,
  PRIMARY KEY (source_type, relationship, target_type)
);

INSERT INTO graph_meta.schema_version (version, description)
VALUES (1, 'graph schemas and ontology metadata tables');

COMMIT;
