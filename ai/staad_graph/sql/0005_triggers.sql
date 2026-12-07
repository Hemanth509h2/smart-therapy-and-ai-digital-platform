-- Structural triggers. DRAFT (Phase 2B, revised 2C.2): NOT applied to any database.
-- These enforce ownership and integrity only; they make no clinical decisions.
--
-- Every function pins search_path (pg_temp last) so objects in a caller's path can't
-- shadow anything. Two run as SECURITY DEFINER (owner graph_owner, set in 0007):
--   * gc_after_source_ref_delete: fires inside foreign-key cascades started by STAAD
--     deletions, so it must not depend on the invoking role. It only touches rows named
--     in the transition table of the statement that fired it.
--   * propagate_node_access: raises access on the edges of the node just updated.
-- graph_owner is NOBYPASSRLS; it reaches rows through explicit owner policies (0007).

BEGIN;

-- ---------------------------------------------------------------------------
-- Source ownership: a typed source must belong to the row's therapist and client
-- (and to the referenced session, when given). An FK proves existence, not ownership.
-- ---------------------------------------------------------------------------
CREATE FUNCTION graph_client.check_source_ownership() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, graph_client, graph_meta, pg_temp AS $$
DECLARE
  owner_therapist text;
  owner_client    text;
  owner_session   text;
BEGIN
  IF NEW.source_type IN ('knowledge_document', 'synthetic_fixture', 'synthetic_client_record') THEN
    RETURN NEW;
  END IF;

  IF NEW.source_type = 'session_report' THEN
    SELECT r."therapistId", r."clientId", r."sessionId" INTO owner_therapist, owner_client, owner_session
      FROM public."SessionReport" r WHERE r.id = NEW.session_report_id;
  ELSIF NEW.source_type = 'therapist_note' THEN
    SELECT n."therapistId", s."clientId", n."sessionId" INTO owner_therapist, owner_client, owner_session
      FROM public."TherapistNote" n JOIN public."Session" s ON s.id = n."sessionId"
     WHERE n.id = NEW.therapist_note_id AND s."therapistId" = n."therapistId";
  ELSIF NEW.source_type = 'progress_note' THEN
    SELECT p."therapistId", p."clientId", NULL INTO owner_therapist, owner_client, owner_session
      FROM public."ProgressNote" p WHERE p.id = NEW.progress_note_id;
  ELSIF NEW.source_type = 'progress_metric' THEN
    SELECT m."therapistId", m."clientId", m."sessionId" INTO owner_therapist, owner_client, owner_session
      FROM public."ProgressMetric" m WHERE m.id = NEW.progress_metric_id;
  ELSIF NEW.source_type = 'progress_report' THEN
    SELECT p."therapistId", p."clientId", NULL INTO owner_therapist, owner_client, owner_session
      FROM public."ProgressReport" p WHERE p.id = NEW.progress_report_id;
  ELSIF NEW.source_type = 'session_record' THEN
    SELECT s."therapistId", s."clientId", s.id INTO owner_therapist, owner_client, owner_session
      FROM public."Session" s WHERE s.id = NEW.session_record_id;
  ELSIF NEW.source_type = 'client_profile' THEN
    -- The profile belongs to the client; the therapist relationship is verified by the
    -- backend's GraphAuthority relationship_verifier before any grant is issued.
    owner_therapist := NEW.therapist_id;
    SELECT c.id, NULL INTO owner_client, owner_session FROM public."ProfileClient" c WHERE c.id = NEW.client_profile_id;
  ELSE
    -- module_event and clinician_entry have no HIPAA table; the application store
    -- checks them against its SourceRegistry. Reject here unless a registry table exists.
    RAISE EXCEPTION 'source type % has no database ownership check; write through GraphStore', NEW.source_type;
  END IF;

  IF owner_client IS NULL THEN
    RAISE EXCEPTION 'source %:% not found', NEW.source_type, NEW.source_id;
  END IF;
  IF owner_therapist IS DISTINCT FROM NEW.therapist_id OR owner_client IS DISTINCT FROM NEW.client_id THEN
    RAISE EXCEPTION 'source %:% belongs to another therapist or client', NEW.source_type, NEW.source_id;
  END IF;
  IF NEW.session_id IS NOT NULL AND owner_session IS NOT NULL AND owner_session <> NEW.session_id THEN
    RAISE EXCEPTION 'source %:% is not from session %', NEW.source_type, NEW.source_id, NEW.session_id;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER source_ref_ownership BEFORE INSERT OR UPDATE ON graph_client.source_ref
  FOR EACH ROW EXECUTE FUNCTION graph_client.check_source_ownership();

-- ---------------------------------------------------------------------------
-- Session scope: session_id must be a session of the same therapist and client.
-- (Avoids adding indexes or constraints to Prisma-managed tables.)
-- ---------------------------------------------------------------------------
CREATE FUNCTION graph_client.check_session_scope() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, graph_client, graph_meta, pg_temp AS $$
BEGIN
  IF NEW.session_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public."Session" s
        WHERE s.id = NEW.session_id AND s."therapistId" = NEW.therapist_id AND s."clientId" = NEW.client_id) THEN
    RAISE EXCEPTION 'session % does not belong to this therapist and client', NEW.session_id;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER node_session_scope BEFORE INSERT OR UPDATE OF session_id ON graph_client.node
  FOR EACH ROW EXECUTE FUNCTION graph_client.check_session_scope();
CREATE TRIGGER edge_session_scope BEFORE INSERT OR UPDATE OF session_id ON graph_client.edge
  FOR EACH ROW EXECUTE FUNCTION graph_client.check_session_scope();
CREATE TRIGGER source_ref_session_scope BEFORE INSERT OR UPDATE OF session_id ON graph_client.source_ref
  FOR EACH ROW EXECUTE FUNCTION graph_client.check_session_scope();

-- ---------------------------------------------------------------------------
-- Edge access floor: never below the relationship rule or either endpoint's ACTUAL access.
-- ---------------------------------------------------------------------------
CREATE FUNCTION graph_client.check_edge_access() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, graph_client, graph_meta, pg_temp AS $$
DECLARE
  floor_rank smallint;
BEGIN
  SELECT graph_meta.access_rank(r.minimum_access) INTO floor_rank
    FROM graph_meta.relationship_rule r
   WHERE r.source_type = NEW.source_type AND r.relationship = NEW.relationship AND r.target_type = NEW.target_type;
  floor_rank := greatest(
    floor_rank,
    coalesce((SELECT graph_meta.access_rank(n.access) FROM graph_client.node n
               WHERE n.therapist_id = NEW.therapist_id AND n.client_id = NEW.client_id
                 AND n.node_id IN (NEW.source_node_id, NEW.target_node_id)
               ORDER BY graph_meta.access_rank(n.access) DESC LIMIT 1), 0),
    coalesce((SELECT graph_meta.access_rank(k.access) FROM graph_knowledge.node k
               WHERE k.node_id IN (NEW.source_kg_node_id, NEW.target_kg_node_id)
               ORDER BY graph_meta.access_rank(k.access) DESC LIMIT 1), 0));
  IF graph_meta.access_rank(NEW.access) < floor_rank THEN
    RAISE EXCEPTION 'edge % access % is below its endpoints or relationship floor', NEW.edge_id, NEW.access;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER edge_access_floor BEFORE INSERT OR UPDATE ON graph_client.edge
  FOR EACH ROW EXECUTE FUNCTION graph_client.check_edge_access();

-- Raising a node's access raises the edges that touch it. The edge fingerprint
-- includes access, so those edges are flagged for re-fingerprinting (reviews go stale).
CREATE FUNCTION graph_client.propagate_node_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, graph_client, graph_meta, pg_temp AS $$
BEGIN
  IF graph_meta.access_rank(NEW.access) > graph_meta.access_rank(OLD.access) THEN
    UPDATE graph_client.edge e
       SET access = NEW.access, needs_refingerprint = true
     WHERE e.therapist_id = NEW.therapist_id AND e.client_id = NEW.client_id
       AND NEW.node_id IN (e.source_node_id, e.target_node_id)
       AND graph_meta.access_rank(e.access) < graph_meta.access_rank(NEW.access);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER node_access_propagate AFTER UPDATE OF access ON graph_client.node
  FOR EACH ROW EXECUTE FUNCTION graph_client.propagate_node_access();
-- Raising a shared knowledge node's access raises every client edge
-- that references it. The edge fingerprint includes access, so reviews
-- must be treated as stale.
CREATE FUNCTION graph_client.propagate_knowledge_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, graph_client, graph_meta, pg_temp AS $$
BEGIN
  IF graph_meta.access_rank(NEW.access) > graph_meta.access_rank(OLD.access) THEN
    UPDATE graph_client.edge e
       SET access = NEW.access,
           needs_refingerprint = true
     WHERE (e.source_kg_node_id = NEW.node_id
            OR e.target_kg_node_id = NEW.node_id)
       AND graph_meta.access_rank(e.access) < graph_meta.access_rank(NEW.access);
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER knowledge_node_access_propagate
AFTER UPDATE OF access ON graph_knowledge.node
FOR EACH ROW
EXECUTE FUNCTION graph_client.propagate_knowledge_access();

-- ---------------------------------------------------------------------------
-- Orphan GC: when a source_ref disappears (deleted source record, session cascade),
-- delete facts left with no provenance and flag the rest for re-fingerprinting.
-- ---------------------------------------------------------------------------
CREATE FUNCTION graph_client.gc_after_source_ref_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, graph_client, graph_meta, pg_temp AS $$
BEGIN
  DELETE FROM graph_client.node n
   USING (SELECT DISTINCT therapist_id, client_id, node_id FROM removed WHERE node_id IS NOT NULL) r
   WHERE n.therapist_id = r.therapist_id AND n.client_id = r.client_id AND n.node_id = r.node_id
     AND NOT EXISTS (SELECT 1 FROM graph_client.source_ref s
                      WHERE s.therapist_id = n.therapist_id AND s.client_id = n.client_id AND s.node_id = n.node_id);
  DELETE FROM graph_client.edge e
   USING (SELECT DISTINCT therapist_id, client_id, edge_id FROM removed WHERE edge_id IS NOT NULL) r
   WHERE e.therapist_id = r.therapist_id AND e.client_id = r.client_id AND e.edge_id = r.edge_id
     AND NOT EXISTS (SELECT 1 FROM graph_client.source_ref s
                      WHERE s.therapist_id = e.therapist_id AND s.client_id = e.client_id AND s.edge_id = e.edge_id);
  UPDATE graph_client.node n SET needs_refingerprint = true
    FROM removed r
   WHERE n.therapist_id = r.therapist_id AND n.client_id = r.client_id AND n.node_id = r.node_id;
  UPDATE graph_client.edge e SET needs_refingerprint = true
    FROM removed r
   WHERE e.therapist_id = r.therapist_id AND e.client_id = r.client_id AND e.edge_id = r.edge_id;
  RETURN NULL;
END $$;

CREATE TRIGGER source_ref_orphan_gc AFTER DELETE ON graph_client.source_ref
  REFERENCING OLD TABLE AS removed FOR EACH STATEMENT
  EXECUTE FUNCTION graph_client.gc_after_source_ref_delete();

-- ---------------------------------------------------------------------------
-- Reviews: never before the fact existed; append-only (see 0007 grants).
-- ---------------------------------------------------------------------------
CREATE FUNCTION graph_client.check_review_time() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, graph_client, graph_meta, pg_temp AS $$
DECLARE
  fact_created timestamptz;
BEGIN
  IF NEW.node_id IS NOT NULL THEN
    SELECT created_at INTO fact_created FROM graph_client.node
     WHERE therapist_id = NEW.therapist_id AND client_id = NEW.client_id AND node_id = NEW.node_id;
  ELSE
    SELECT created_at INTO fact_created FROM graph_client.edge
     WHERE therapist_id = NEW.therapist_id AND client_id = NEW.client_id AND edge_id = NEW.edge_id;
  END IF;
  IF NEW.reviewed_at < fact_created THEN
    RAISE EXCEPTION 'a review cannot precede the creation of the fact it reviews';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER review_not_before_creation BEFORE INSERT ON graph_client.review
  FOR EACH ROW EXECUTE FUNCTION graph_client.check_review_time();

INSERT INTO graph_meta.schema_version (version, description)
VALUES (5, 'ownership, scope, access-floor, orphan-GC and review triggers');

COMMIT;
