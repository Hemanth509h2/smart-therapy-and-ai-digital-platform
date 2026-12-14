-- Indexes for longitudinal retrieval and fast cascades. DRAFT (Phase 2B): NOT applied.

BEGIN;

CREATE INDEX node_scope_type_time ON graph_client.node (therapist_id, client_id, node_type, created_at DESC);
CREATE INDEX node_scope_observed  ON graph_client.node (therapist_id, client_id, observed_at DESC)
  WHERE observed_at IS NOT NULL;
CREATE INDEX node_scope_session   ON graph_client.node (therapist_id, client_id, session_id);
CREATE INDEX node_client_fk       ON graph_client.node (client_id);
CREATE INDEX node_session_fk      ON graph_client.node (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX node_refingerprint   ON graph_client.node (therapist_id, client_id) WHERE needs_refingerprint;

CREATE INDEX edge_out             ON graph_client.edge (therapist_id, client_id, source_node_id, relationship);
CREATE INDEX edge_in              ON graph_client.edge (therapist_id, client_id, target_node_id, relationship);
CREATE INDEX edge_kg_source       ON graph_client.edge (source_kg_node_id) WHERE source_kg_node_id IS NOT NULL;
CREATE INDEX edge_kg_target       ON graph_client.edge (target_kg_node_id) WHERE target_kg_node_id IS NOT NULL;
CREATE INDEX edge_client_fk       ON graph_client.edge (client_id);
CREATE INDEX edge_session_fk      ON graph_client.edge (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX edge_refingerprint   ON graph_client.edge (therapist_id, client_id) WHERE needs_refingerprint;

CREATE INDEX ref_owner_node       ON graph_client.source_ref (therapist_id, client_id, node_id) WHERE node_id IS NOT NULL;
CREATE INDEX ref_owner_edge       ON graph_client.source_ref (therapist_id, client_id, edge_id) WHERE edge_id IS NOT NULL;
CREATE INDEX ref_source           ON graph_client.source_ref (source_type, source_id);
CREATE INDEX ref_session_report   ON graph_client.source_ref (session_report_id)  WHERE session_report_id  IS NOT NULL;
CREATE INDEX ref_therapist_note   ON graph_client.source_ref (therapist_note_id)  WHERE therapist_note_id  IS NOT NULL;
CREATE INDEX ref_progress_note    ON graph_client.source_ref (progress_note_id)   WHERE progress_note_id   IS NOT NULL;
CREATE INDEX ref_progress_metric  ON graph_client.source_ref (progress_metric_id) WHERE progress_metric_id IS NOT NULL;
CREATE INDEX ref_progress_report  ON graph_client.source_ref (progress_report_id) WHERE progress_report_id IS NOT NULL;
CREATE INDEX ref_session_record   ON graph_client.source_ref (session_record_id)  WHERE session_record_id  IS NOT NULL;
CREATE INDEX ref_client_profile   ON graph_client.source_ref (client_profile_id)  WHERE client_profile_id  IS NOT NULL;
CREATE INDEX ref_session_fk       ON graph_client.source_ref (session_id)         WHERE session_id         IS NOT NULL;

CREATE INDEX review_latest_node   ON graph_client.review (therapist_id, client_id, node_id, reviewed_at DESC, review_pk DESC)
  WHERE node_id IS NOT NULL;
CREATE INDEX review_latest_edge   ON graph_client.review (therapist_id, client_id, edge_id, reviewed_at DESC, review_pk DESC)
  WHERE edge_id IS NOT NULL;
CREATE INDEX access_log_scope     ON graph_client.access_log (therapist_id, client_id, at DESC);
CREATE INDEX ingest_run_scope     ON graph_client.ingest_run (therapist_id, client_id, started_at DESC);

CREATE INDEX ingest_run_client_fk ON graph_client.ingest_run (client_id);

CREATE INDEX node_run_fk ON graph_client.node (run_pk)
  WHERE run_pk IS NOT NULL;

CREATE INDEX edge_run_fk ON graph_client.edge (run_pk)
  WHERE run_pk IS NOT NULL;

CREATE INDEX kg_ref_node          ON graph_knowledge.source_ref (node_id) WHERE node_id IS NOT NULL;
CREATE INDEX kg_ref_edge          ON graph_knowledge.source_ref (edge_id) WHERE edge_id IS NOT NULL;
CREATE INDEX kg_edge_out          ON graph_knowledge.edge (source_node_id, relationship);
CREATE INDEX kg_edge_in           ON graph_knowledge.edge (target_node_id, relationship);

INSERT INTO graph_meta.schema_version (version, description) VALUES (6, 'indexes');

COMMIT;
