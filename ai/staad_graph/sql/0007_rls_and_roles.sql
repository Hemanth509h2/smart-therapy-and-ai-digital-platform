-- Row-level security and roles. DRAFT (Phase 2B, revised 2C.2): NOT applied to any database.
--
-- RLS is DEFENCE IN DEPTH, not authentication. The session variables below are set
-- by the AI service from an AccessGrant that GraphAuthority issued after the
-- backend's verifiers confirmed the therapist-client relationship. They must never
-- be set from request data. Behind a transaction-mode pooler (Neon/PgBouncer), set
-- them with SET LOCAL inside the same transaction as the queries (verify pooling mode).
--
-- Role creation requires privileges that must be confirmed with Neon/the DBA.
--
-- Ownership model (fixes B1-B4 of the 2C.3 readiness review):
--   * Every role is NOLOGIN NOBYPASSRLS. No graph role, including graph_owner, bypasses RLS.
--   * graph_owner owns every graph schema, table and function. It is a group role for
--     migrations and SECURITY DEFINER code only.
--   * The role running these migrations is made a member of graph_owner (PostgreSQL 16+
--     requires the ability to SET ROLE to a new owner). That membership is for the
--     migration/admin role ONLY. Application login roles must NEVER be granted
--     graph_owner: members of graph_owner match the owner_all policies below and so
--     see every partition. sql/test_fixtures/0903_role_safety_check.sql lists violations.
--   * FORCE ROW LEVEL SECURITY is kept on every client table, so the owner is subject
--     to RLS too. graph_owner reaches rows only through explicit owner_all policies,
--     which the SECURITY DEFINER functions (0005 orphan GC and access propagation,
--     0008 cross-partition helpers) need. Those functions only touch rows they are
--     given or return booleans/partition keys.
--   * Foreign-key cascades from the STAAD tables run as the table owner (graph_owner).

BEGIN;

CREATE ROLE graph_owner   NOLOGIN NOBYPASSRLS;   -- owns all graph objects; migrations and definer code only
-- Migration role only (needed before any OWNER TO graph_owner below). Never grant to app logins.
GRANT graph_owner TO CURRENT_USER;
CREATE ROLE graph_rw      NOLOGIN NOBYPASSRLS;   -- AI service: client-graph reads and writes
CREATE ROLE graph_ro      NOLOGIN NOBYPASSRLS;   -- read-only consumers
CREATE ROLE graph_curator NOLOGIN NOBYPASSRLS;   -- shared-knowledge writes only
CREATE ROLE graph_purge   NOLOGIN NOBYPASSRLS;   -- deletion paths (deleteAccount, source deletion)

-- ALTER SCHEMA ... OWNER TO requires the NEW owner to hold CREATE on the database
-- (superusers excepted; on Neon the migration role is not a superuser). graph_owner gets
-- it TEMPORARILY for the three transfers below and loses it again before this
-- transaction ends; schema ownership does not depend on it afterwards. The migration
-- role must be able to grant it (the database owner can); otherwise stop here.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_database d
    WHERE d.datname = current_database()
      AND d.datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  ) THEN
    RAISE EXCEPTION
      'migration role % must own database % to grant temporary CREATE to graph_owner',
      current_user, current_database();
  END IF;

  EXECUTE format(
    'GRANT CREATE ON DATABASE %I TO graph_owner',
    current_database()
  );
END $$;

ALTER SCHEMA graph_meta      OWNER TO graph_owner;
ALTER SCHEMA graph_knowledge OWNER TO graph_owner;
ALTER SCHEMA graph_client    OWNER TO graph_owner;

-- Revoke the temporary privilege and fail the whole migration if graph_owner still holds
-- CREATE on the database through a direct grant.
DO $$
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM graph_owner', current_database());
  IF EXISTS (SELECT 1 FROM pg_database d, aclexplode(d.datacl) a
              WHERE d.datname = current_database() AND a.grantee = 'graph_owner'::regrole
                AND a.privilege_type = 'CREATE') THEN
    RAISE EXCEPTION 'graph_owner still holds CREATE on database %', current_database();
  END IF;
END $$;

-- Tables (identity sequences follow their table's owner).
ALTER TABLE graph_meta.schema_version       OWNER TO graph_owner;
ALTER TABLE graph_meta.node_type            OWNER TO graph_owner;
ALTER TABLE graph_meta.relationship_rule    OWNER TO graph_owner;
ALTER TABLE graph_knowledge.curation        OWNER TO graph_owner;
ALTER TABLE graph_knowledge.node            OWNER TO graph_owner;
ALTER TABLE graph_knowledge.edge            OWNER TO graph_owner;
ALTER TABLE graph_knowledge.source_ref      OWNER TO graph_owner;
ALTER TABLE graph_knowledge.review          OWNER TO graph_owner;
ALTER TABLE graph_client.ingest_run         OWNER TO graph_owner;
ALTER TABLE graph_client.node               OWNER TO graph_owner;
ALTER TABLE graph_client.edge               OWNER TO graph_owner;
ALTER TABLE graph_client.source_ref         OWNER TO graph_owner;
ALTER TABLE graph_client.review             OWNER TO graph_owner;
ALTER TABLE graph_client.access_log         OWNER TO graph_owner;

-- Functions. The two SECURITY DEFINER triggers run as graph_owner from here on.
ALTER FUNCTION graph_meta.access_rank(text)                  OWNER TO graph_owner;
ALTER FUNCTION graph_client.check_source_ownership()         OWNER TO graph_owner;
ALTER FUNCTION graph_client.check_session_scope()            OWNER TO graph_owner;
ALTER FUNCTION graph_client.check_edge_access()              OWNER TO graph_owner;
ALTER FUNCTION graph_client.propagate_node_access()          OWNER TO graph_owner;
ALTER FUNCTION graph_client.gc_after_source_ref_delete()     OWNER TO graph_owner;
ALTER FUNCTION graph_client.propagate_knowledge_access()     OWNER TO graph_owner;
ALTER FUNCTION graph_client.check_review_time()              OWNER TO graph_owner;
REVOKE ALL ON FUNCTION
  graph_client.propagate_node_access(),
  graph_client.propagate_knowledge_access(),
  graph_client.gc_after_source_ref_delete()
FROM PUBLIC;

GRANT USAGE ON SCHEMA graph_meta, graph_knowledge, graph_client TO graph_rw, graph_ro, graph_curator, graph_purge;
GRANT SELECT ON ALL TABLES IN SCHEMA graph_meta TO graph_rw, graph_ro, graph_curator, graph_purge;
GRANT SELECT ON ALL TABLES IN SCHEMA graph_knowledge TO graph_rw, graph_ro, graph_curator;
GRANT INSERT, UPDATE, DELETE ON
    graph_knowledge.node,
    graph_knowledge.edge,
    graph_knowledge.source_ref
TO graph_curator;

GRANT INSERT ON
    graph_knowledge.curation,
    graph_knowledge.review
TO graph_curator;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA graph_knowledge TO graph_curator;

GRANT SELECT ON ALL TABLES IN SCHEMA graph_client TO graph_rw, graph_ro;
GRANT INSERT, UPDATE ON graph_client.node, graph_client.edge, graph_client.source_ref,
                        graph_client.ingest_run TO graph_rw;
GRANT DELETE ON graph_client.node, graph_client.edge, graph_client.source_ref TO graph_rw;
GRANT INSERT ON graph_client.review, graph_client.access_log TO graph_rw;   -- append-only
GRANT USAGE ON ALL SEQUENCES IN SCHEMA graph_client TO graph_rw;
GRANT SELECT, DELETE ON graph_client.node, graph_client.edge, graph_client.source_ref,
                        graph_client.ingest_run TO graph_purge;
-- Source deletion rewrites facts that keep other sources (fingerprint and updated_at only).
GRANT UPDATE ON graph_client.node, graph_client.edge TO graph_purge;
GRANT SELECT, UPDATE, DELETE ON graph_knowledge.node, graph_knowledge.edge,
                                graph_knowledge.source_ref TO graph_purge;
-- No application role receives UPDATE or DELETE on review or access_log; FK cascades
-- run as the table owner (graph_owner).

-- The graph roles need only REFERENCES on the public tables used by foreign keys,
-- plus SELECT for the ownership triggers (which run as the invoking role).
GRANT SELECT ON public."ProfileClient", public."Session", public."SessionReport", public."TherapistNote",
                public."ProgressNote", public."ProgressMetric", public."ProgressReport" TO graph_rw;
-- The purge role's targeted rewrites never change session_id, but any UPDATE that names
-- session_id fires check_session_scope (invoker rights), which reads "Session".
GRANT SELECT ON public."Session" TO graph_purge;

-- Scope policies: identical on every client-scoped table.
ALTER TABLE graph_client.node        ENABLE ROW LEVEL SECURITY;
ALTER TABLE graph_client.node        FORCE  ROW LEVEL SECURITY;
ALTER TABLE graph_client.edge        ENABLE ROW LEVEL SECURITY;
ALTER TABLE graph_client.edge        FORCE  ROW LEVEL SECURITY;
ALTER TABLE graph_client.source_ref  ENABLE ROW LEVEL SECURITY;
ALTER TABLE graph_client.source_ref  FORCE  ROW LEVEL SECURITY;
ALTER TABLE graph_client.review      ENABLE ROW LEVEL SECURITY;
ALTER TABLE graph_client.review      FORCE  ROW LEVEL SECURITY;
ALTER TABLE graph_client.ingest_run  ENABLE ROW LEVEL SECURITY;
ALTER TABLE graph_client.ingest_run  FORCE  ROW LEVEL SECURITY;
ALTER TABLE graph_client.access_log  ENABLE ROW LEVEL SECURITY;
ALTER TABLE graph_client.access_log  FORCE  ROW LEVEL SECURITY;

CREATE POLICY scope_node ON graph_client.node TO graph_rw, graph_ro
  USING      (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true))
  WITH CHECK (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true));
CREATE POLICY scope_edge ON graph_client.edge TO graph_rw, graph_ro
  USING      (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true))
  WITH CHECK (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true));
CREATE POLICY scope_source_ref ON graph_client.source_ref TO graph_rw, graph_ro
  USING      (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true))
  WITH CHECK (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true));
CREATE POLICY scope_review ON graph_client.review TO graph_rw, graph_ro
  USING      (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true))
  WITH CHECK (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true));
CREATE POLICY scope_ingest_run ON graph_client.ingest_run TO graph_rw, graph_ro
  USING      (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true))
  WITH CHECK (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true));
CREATE POLICY scope_access_log ON graph_client.access_log TO graph_rw
  USING      (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true))
  WITH CHECK (therapist_id = current_setting('staad.therapist_id', true) AND client_id = current_setting('staad.client_id', true));

-- Owner policies: FORCE RLS stays on, so graph_owner (NOBYPASSRLS) needs explicit
-- policies. They serve the SECURITY DEFINER functions and FK cascades. Because members
-- of graph_owner match them too, graph_owner must never be granted to an application login.
CREATE POLICY owner_all ON graph_client.node       TO graph_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON graph_client.edge       TO graph_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON graph_client.source_ref TO graph_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON graph_client.review     TO graph_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON graph_client.ingest_run TO graph_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON graph_client.access_log TO graph_owner USING (true) WITH CHECK (true);

-- Purge paths: keyed on the purge target only (set by the backend's deletion code).
CREATE POLICY purge_node ON graph_client.node TO graph_purge
  USING (therapist_id = current_setting('staad.purge_therapist_id', true)
         OR client_id = current_setting('staad.purge_client_id', true));
CREATE POLICY purge_edge ON graph_client.edge TO graph_purge
  USING (therapist_id = current_setting('staad.purge_therapist_id', true)
         OR client_id = current_setting('staad.purge_client_id', true));
CREATE POLICY purge_source_ref ON graph_client.source_ref TO graph_purge
  USING (therapist_id = current_setting('staad.purge_therapist_id', true)
         OR client_id = current_setting('staad.purge_client_id', true));
CREATE POLICY purge_ingest_run ON graph_client.ingest_run TO graph_purge
  USING (therapist_id = current_setting('staad.purge_therapist_id', true)
         OR client_id = current_setting('staad.purge_client_id', true));

INSERT INTO graph_meta.schema_version (version, description) VALUES (7, 'roles, ownership and row-level security');

COMMIT;
