-- Migration 0009: serialize client-text changes with shared-knowledge boundary checks.
-- Apply only to the isolated STAAD graph validation database.

BEGIN;

-- Reserved advisory-lock key for the STAAD knowledge boundary.
-- Namespace: 1398030657; key: 1.
-- Both the curator backend and client-data triggers use this exact key.

CREATE FUNCTION graph_client.acquire_knowledge_boundary_lock()
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, graph_client, pg_temp
AS $$
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(1398030657, 1);
END;
$$;

-- Client writes acquire the same lock before changing text-bearing rows.
CREATE FUNCTION graph_client.lock_client_text_boundary()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, graph_client, pg_temp
AS $$
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(1398030657, 1);
    RETURN NEW;
END;
$$;

ALTER FUNCTION graph_client.acquire_knowledge_boundary_lock()
    OWNER TO graph_owner;

ALTER FUNCTION graph_client.lock_client_text_boundary()
    OWNER TO graph_owner;

REVOKE ALL ON FUNCTION graph_client.acquire_knowledge_boundary_lock()
    FROM PUBLIC;

REVOKE ALL ON FUNCTION graph_client.lock_client_text_boundary()
    FROM PUBLIC;

-- Only the trusted curator backend explicitly acquires the lock.
GRANT EXECUTE ON FUNCTION graph_client.acquire_knowledge_boundary_lock()
    TO graph_curator;

-- Client writes acquire the lock automatically through these triggers.
CREATE TRIGGER client_node_text_boundary_lock
BEFORE INSERT OR UPDATE ON graph_client.node
FOR EACH ROW
EXECUTE FUNCTION graph_client.lock_client_text_boundary();

CREATE TRIGGER client_edge_text_boundary_lock
BEFORE INSERT OR UPDATE ON graph_client.edge
FOR EACH ROW
EXECUTE FUNCTION graph_client.lock_client_text_boundary();

INSERT INTO graph_meta.schema_version (version, description)
VALUES (9, 'serialize client text changes with shared-knowledge boundary checks');

COMMIT;
