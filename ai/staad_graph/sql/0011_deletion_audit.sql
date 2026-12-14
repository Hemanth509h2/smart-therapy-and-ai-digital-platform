
BEGIN;

CREATE TABLE graph_client.deletion_audit (
    audit_pk bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    operation text NOT NULL
        CHECK (operation IN ('source_delete', 'client_purge', 'therapist_purge')),
    target_type text NOT NULL
        CHECK (length(btrim(target_type)) > 0),
    target_id text NOT NULL
        CHECK (length(btrim(target_id)) > 0),
    reason text NOT NULL
        CHECK (length(btrim(reason)) > 0),
    environment text NOT NULL
        CHECK (environment IN ('production', 'test')),
    at timestamptz NOT NULL
);

COMMENT ON TABLE graph_client.deletion_audit IS
    'Append-only deletion audit metadata. No foreign keys so records survive deletion of their targets.';

ALTER TABLE graph_client.deletion_audit OWNER TO graph_owner;

ALTER TABLE graph_client.deletion_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE graph_client.deletion_audit FORCE ROW LEVEL SECURITY;

CREATE POLICY owner_all
    ON graph_client.deletion_audit
    FOR ALL
    TO graph_owner
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE graph_client.deletion_audit
    FROM PUBLIC, graph_rw, graph_curator, graph_purge;

CREATE FUNCTION graph_client.record_deletion_audit(
    p_operation text,
    p_target_type text,
    p_target_id text,
    p_reason text,
    p_environment text,
    p_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, graph_client, pg_temp
AS $$
BEGIN
    IF p_operation NOT IN ('source_delete', 'client_purge', 'therapist_purge')
       OR p_target_type IS NULL OR btrim(p_target_type) = ''
       OR p_target_id IS NULL OR btrim(p_target_id) = ''
       OR p_reason IS NULL OR btrim(p_reason) = ''
       OR p_environment NOT IN ('production', 'test')
       OR p_at IS NULL
    THEN
        RAISE EXCEPTION 'invalid deletion audit entry'
            USING ERRCODE = '22023';
    END IF;

    INSERT INTO graph_client.deletion_audit (
        operation,
        target_type,
        target_id,
        reason,
        environment,
        at
    )
    VALUES (
        p_operation,
        p_target_type,
        p_target_id,
        p_reason,
        p_environment,
        p_at
    );
END;
$$;

ALTER FUNCTION graph_client.record_deletion_audit(
    text, text, text, text, text, timestamptz
) OWNER TO graph_owner;

REVOKE ALL ON FUNCTION graph_client.record_deletion_audit(
    text, text, text, text, text, timestamptz
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION graph_client.record_deletion_audit(
    text, text, text, text, text, timestamptz
) TO graph_purge;

INSERT INTO graph_meta.schema_version (version, description)
VALUES (11, 'add append-only deletion audit records');

COMMIT;
