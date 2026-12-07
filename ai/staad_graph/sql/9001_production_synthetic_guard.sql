-- PRODUCTION ONLY. DRAFT (Phase 2B): NOT applied to any database.
-- Refuses synthetic rows in a production database. Omit from the test-database profile.
-- (Alternative pending decision: keep synthetic data only in a separate test database.)

BEGIN;

ALTER TABLE graph_knowledge.node       ADD CONSTRAINT kg_node_no_synthetic       CHECK (NOT synthetic);
ALTER TABLE graph_knowledge.edge       ADD CONSTRAINT kg_edge_no_synthetic       CHECK (NOT synthetic);
ALTER TABLE graph_knowledge.source_ref ADD CONSTRAINT kg_source_ref_no_synthetic CHECK (NOT synthetic);
ALTER TABLE graph_client.node          ADD CONSTRAINT node_no_synthetic          CHECK (NOT synthetic);
ALTER TABLE graph_client.edge          ADD CONSTRAINT edge_no_synthetic          CHECK (NOT synthetic);
ALTER TABLE graph_client.source_ref    ADD CONSTRAINT source_ref_no_synthetic    CHECK (NOT synthetic);

INSERT INTO graph_meta.schema_version (version, description) VALUES (9001, 'production synthetic-data guard');

COMMIT;
