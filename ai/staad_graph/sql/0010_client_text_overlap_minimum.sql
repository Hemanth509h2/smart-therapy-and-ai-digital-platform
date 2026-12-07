-- Migration 0010: enforce minimum normalized text length
-- for shared-knowledge/client-text boundary checks.
-- Apply only to the isolated STAAD graph validation database.

BEGIN;

CREATE OR REPLACE FUNCTION graph_client.client_text_overlap(texts text[])
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, graph_client, pg_temp
AS $$
    WITH wanted AS (
        SELECT DISTINCT
            lower(regexp_replace(btrim(input.raw_text), '\s+', ' ', 'g')) AS t
        FROM unnest(texts) AS input(raw_text)
        WHERE input.raw_text IS NOT NULL
    ),
    eligible_wanted AS (
        SELECT t
        FROM wanted
        WHERE char_length(t) >= 12
    ),
    client_text AS (
        SELECT lower(regexp_replace(btrim(n.label), '\s+', ' ', 'g')) AS t
        FROM graph_client.node n

        UNION

        SELECT lower(regexp_replace(btrim(v #>> '{}'), '\s+', ' ', 'g'))
        FROM graph_client.node n,
             jsonb_path_query(n.properties, 'strict $.**') v
        WHERE jsonb_typeof(v) = 'string'

        UNION

        SELECT lower(regexp_replace(btrim(v #>> '{}'), '\s+', ' ', 'g'))
        FROM graph_client.edge e,
             jsonb_path_query(e.properties, 'strict $.**') v
        WHERE jsonb_typeof(v) = 'string'
    )
    SELECT EXISTS (
        SELECT 1
        FROM eligible_wanted w
        JOIN client_text c ON c.t = w.t
    );
$$;

ALTER FUNCTION graph_client.client_text_overlap(text[])
    OWNER TO graph_owner;

REVOKE ALL ON FUNCTION graph_client.client_text_overlap(text[])
    FROM PUBLIC;

GRANT EXECUTE ON FUNCTION graph_client.client_text_overlap(text[])
    TO graph_curator;

INSERT INTO graph_meta.schema_version (version, description)
VALUES (10, 'enforce minimum normalized text length in client text overlap checks');

COMMIT;
