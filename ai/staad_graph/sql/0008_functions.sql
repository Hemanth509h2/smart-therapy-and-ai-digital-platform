-- Cross-partition helper functions. DRAFT (Phase 2C.1): NOT applied to any database.
--
-- Row-level security confines each role to one (therapist, client) partition. A few
-- store operations must look across partitions without revealing their contents:
--   * the shared-knowledge boundary check (does knowledge text copy client text?),
--   * the ON DELETE RESTRICT check for knowledge concepts used by client memory,
--   * finding which partitions cite a deleted source or belong to a deleted session.
-- These SECURITY DEFINER functions answer with a boolean or with partition keys
-- only (never labels, properties or other content). They run as graph_owner with a
-- fixed search_path (pg_temp last). EXECUTE is granted only to the roles that need each one.
-- They depend on 0007: graph_owner owns the tables and has explicit owner RLS policies
-- (it is NOBYPASSRLS, so without those policies FORCE RLS would hide every row).

BEGIN;

CREATE FUNCTION graph_client.client_text_overlap(texts text[]) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, graph_client, pg_temp AS
$$
  WITH wanted AS (SELECT DISTINCT unnest(texts) AS t),
  client_text AS (
    SELECT lower(regexp_replace(btrim(n.label), '\s+', ' ', 'g')) AS t FROM graph_client.node n
    UNION
    SELECT lower(regexp_replace(btrim(v #>> '{}'), '\s+', ' ', 'g'))
      FROM graph_client.node n, jsonb_path_query(n.properties, 'strict $.**') v
     WHERE jsonb_typeof(v) = 'string'
    UNION
    SELECT lower(regexp_replace(btrim(v #>> '{}'), '\s+', ' ', 'g'))
      FROM graph_client.edge e, jsonb_path_query(e.properties, 'strict $.**') v
     WHERE jsonb_typeof(v) = 'string'
  )
  SELECT EXISTS (SELECT 1 FROM wanted w JOIN client_text c ON c.t = w.t)
$$;

CREATE FUNCTION graph_client.knowledge_in_use(node_ids text[]) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, graph_client, pg_temp AS
$$
  SELECT EXISTS (SELECT 1 FROM graph_client.edge e
                  WHERE e.source_kg_node_id = ANY (node_ids) OR e.target_kg_node_id = ANY (node_ids))
$$;

CREATE FUNCTION graph_client.partitions_citing(p_source_type text, p_source_id text)
  RETURNS TABLE (therapist_id text, client_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, graph_client, pg_temp AS
$$
  SELECT DISTINCT r.therapist_id, r.client_id FROM graph_client.source_ref r
   WHERE r.source_type = p_source_type AND r.source_id = p_source_id
$$;

CREATE FUNCTION graph_client.partitions_with_session(p_session_id text)
  RETURNS TABLE (therapist_id text, client_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, graph_client, pg_temp AS
$$
  SELECT therapist_id, client_id FROM graph_client.node WHERE session_id = p_session_id
  UNION
  SELECT therapist_id, client_id FROM graph_client.edge WHERE session_id = p_session_id
  UNION
  SELECT therapist_id, client_id FROM graph_client.source_ref WHERE session_id = p_session_id
$$;

ALTER FUNCTION graph_client.client_text_overlap(text[])        OWNER TO graph_owner;
ALTER FUNCTION graph_client.knowledge_in_use(text[])           OWNER TO graph_owner;
ALTER FUNCTION graph_client.partitions_citing(text, text)      OWNER TO graph_owner;
ALTER FUNCTION graph_client.partitions_with_session(text)      OWNER TO graph_owner;

REVOKE ALL ON FUNCTION graph_client.client_text_overlap(text[]), graph_client.knowledge_in_use(text[]),
                       graph_client.partitions_citing(text, text), graph_client.partitions_with_session(text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION graph_client.client_text_overlap(text[]) TO graph_curator;
GRANT EXECUTE ON FUNCTION graph_client.knowledge_in_use(text[]) TO graph_curator, graph_purge;
GRANT EXECUTE ON FUNCTION graph_client.partitions_citing(text, text) TO graph_purge;
GRANT EXECUTE ON FUNCTION graph_client.partitions_with_session(text) TO graph_purge;

INSERT INTO graph_meta.schema_version (version, description)
VALUES (8, 'cross-partition SECURITY DEFINER helpers (boolean or partition keys only)');

COMMIT;
