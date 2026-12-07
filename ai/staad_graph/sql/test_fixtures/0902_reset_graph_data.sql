-- TEST ONLY. Empties the graph data tables of a DISPOSABLE validation database between
-- live tests. Run as the admin (migration) role, then re-run 0901_synthetic_seed.sql
-- (idempotent) to restore any stand-in rows a test deleted.
-- Touches graph_client and graph_knowledge data only: never graph_meta (ontology seed,
-- schema_version) and never any public table.

TRUNCATE graph_client.access_log, graph_client.review, graph_client.source_ref,
         graph_client.edge, graph_client.node, graph_client.ingest_run,
         graph_knowledge.review, graph_knowledge.source_ref, graph_knowledge.edge,
         graph_knowledge.node, graph_knowledge.curation
  RESTART IDENTITY;
