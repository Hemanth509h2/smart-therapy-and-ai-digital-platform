"""Static checks of the SQL migration drafts (Phase 2B).

These tests only read the files. Nothing is parsed by or sent to PostgreSQL.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph import codec  # noqa: E402
from staad_graph.schema_seed import ontology_seed_sql  # noqa: E402
from test_staad_graph_support import concept, edge, observation  # noqa: E402
from staad_graph.ontology import NodeType, RelationshipType  # noqa: E402

SQL_DIR = Path(__file__).resolve().parents[1] / "staad_graph" / "sql"
EXPECTED = [
    "0001_schemas_and_meta.sql",
    "0002_ontology_seed.sql",
    "0003_graph_knowledge.sql",
    "0004_graph_client.sql",
    "0005_triggers.sql",
    "0006_indexes.sql",
    "0007_rls_and_roles.sql",
    "0008_functions.sql",
    "0009_knowledge_boundary_lock.sql",
    "0010_client_text_overlap_minimum.sql",
    "0011_deletion_audit.sql",
    "9001_production_synthetic_guard.sql",
]
PREFLIGHT = "neon_preflight.sql"   # read-only Neon preflight; not a migration


def read(name: str) -> str:
    return (SQL_DIR / name).read_text(encoding="utf-8")


def table_body(sql: str, table: str) -> str:
    match = re.search(rf"CREATE TABLE {re.escape(table)} \((.*?)\n\);", sql, re.S)
    if match is None:
        raise AssertionError(f"{table} not found")
    return match.group(1)


def allowed_source_types(sql: str) -> set[str]:
    body = table_body(sql, "graph_client.source_ref")
    match = re.search(r"source_type\s+text NOT NULL CHECK \(source_type IN \((.*?)\)\)", body, re.S)
    return set(re.findall(r"'([a-z_]+)'", match.group(1)))


class SqlDraftTests(unittest.TestCase):
    def test_files_present_in_order(self) -> None:
        all_sql = sorted(p.name for p in SQL_DIR.glob("*.sql"))
        migrations = [name for name in all_sql if re.fullmatch(r"\d{4}_\w+\.sql", name)]
        self.assertEqual(migrations, EXPECTED)
        # The only non-migration SQL allowed beside the migrations is the read-only preflight.
        self.assertEqual(sorted(set(all_sql) - set(migrations)), [PREFLIGHT])
        self.assertTrue((SQL_DIR / "README.md").exists())

    def test_neon_preflight_script_exists(self) -> None:
        self.assertTrue((SQL_DIR / PREFLIGHT).is_file())

    def test_every_file_has_safety_marker_and_is_transactional(self) -> None:
        for name in EXPECTED:
            sql = read(name)
            # Original drafts use DRAFT. Later hardening migrations may instead
            # carry an explicit validation-database restriction or their own
            # narrowly scoped security controls.
            safety_marker = (
                "DRAFT" in sql
                or "Apply only to the isolated STAAD graph validation database" in sql
                or (
                    name == "0011_deletion_audit.sql"
                    and "REVOKE ALL ON TABLE graph_client.deletion_audit" in sql
                    and "TO graph_purge" in sql
                    and "Append-only deletion audit metadata" in sql
                )
            )
            self.assertTrue(safety_marker, name)
            self.assertIn("BEGIN;", sql, name)
            self.assertTrue(sql.rstrip().endswith("COMMIT;"), name)
            self.assertRegex(sql, r"schema_version", name)

    def test_seed_matches_ontology_exactly(self) -> None:
        self.assertEqual(read("0002_ontology_seed.sql"), ontology_seed_sql())
        seed = read("0002_ontology_seed.sql")
        for node_type in NodeType:
            self.assertIn(f"('{node_type.value}',", seed)
        self.assertIn("'HAS_DOCUMENTED_CONDITION', 'Condition', 'standard', true)", seed)
        self.assertIn("'HAS_RISK_EVENT', 'RiskEvent', 'restricted', false)", seed)

    def test_existing_prisma_objects_are_never_altered(self) -> None:
        for name in EXPECTED:
            sql = read(name)
            self.assertNotRegex(sql, r'(?i)(ALTER|DROP|TRUNCATE|CREATE\s+(?:UNIQUE\s+)?INDEX\s+\w+\s+ON)\s+(?:TABLE\s+)?public\.', name)
            self.assertNotRegex(sql, r'(?i)(INSERT INTO|UPDATE|DELETE FROM)\s+public\.', name)
            self.assertNotRegex(sql, r'(?i)CREATE TRIGGER[^;]*ON\s+public\.', name)

    def test_never_stored_and_unapproved_sources(self) -> None:
        allowed = allowed_source_types(read("0004_graph_client.sql"))
        for forbidden in ("transcript", "ai_insight", "in_call_note"):
            self.assertNotIn(forbidden, allowed)
        self.assertIn("session_report", allowed)
        client = read("0004_graph_client.sql")
        self.assertIn("CHECK (source_type NOT IN ('therapist_note', 'progress_note') OR is_private = false)", client)
        self.assertIn("CHECK (source_type <> 'session_report' OR content_hash IS NOT NULL)", client)
        self.assertNotIn("'transcript_derived'", table_body(client, "graph_client.node").split("derivation")[1])
        self.assertIn("HAS_DOCUMENTED_CONDITION' AND derivation IN ('ai_extracted', 'ai_inferred')", client)

    def test_shared_knowledge_has_no_client_columns_and_needs_curation(self) -> None:
        sql = read("0003_graph_knowledge.sql")
        for table in ("graph_knowledge.node", "graph_knowledge.edge", "graph_knowledge.source_ref",
                      "graph_knowledge.review"):
            body = table_body(sql, table)
            for column in ("therapist_id", "client_id", "session_id"):
                self.assertNotRegex(body, rf"^\s*{column}\s", f"{table}.{column}")
        for table in ("graph_knowledge.node", "graph_knowledge.edge"):
            self.assertIn("curation_pk  bigint NOT NULL REFERENCES graph_knowledge.curation",
                          table_body(sql, table).replace("     ", "  "), table)
        self.assertIn("CHECK (deidentified)", sql)
        self.assertIn("source_type IN ('knowledge_document', 'synthetic_fixture')", sql)

    def test_client_tables_are_scoped_and_row_level_secured(self) -> None:
        client = read("0004_graph_client.sql")
        rls = read("0007_rls_and_roles.sql")
        tables = re.findall(r"CREATE TABLE (graph_client\.\w+)", client)
        self.assertEqual(sorted(tables), sorted(["graph_client.ingest_run", "graph_client.node", "graph_client.edge",
                                                 "graph_client.source_ref", "graph_client.review",
                                                 "graph_client.access_log"]))
        for table in tables:
            body = table_body(client, table)
            self.assertRegex(body, r"\btherapist_id\s+text NOT NULL", table)
            self.assertRegex(body, r"\bclient_id\s+text NOT NULL", table)
            self.assertIn(f"ALTER TABLE {table}", rls)
            self.assertRegex(rls, rf"ALTER TABLE {re.escape(table)}\s+ENABLE ROW LEVEL SECURITY")
            self.assertRegex(rls, rf"ALTER TABLE {re.escape(table)}\s+FORCE\s+ROW LEVEL SECURITY")
        self.assertIn("defence in depth", rls.lower())

    def test_composite_foreign_keys_prevent_cross_scope_edges(self) -> None:
        body = table_body(read("0004_graph_client.sql"), "graph_client.edge")
        self.assertIn("FOREIGN KEY (therapist_id, client_id, source_node_id, source_type)", body)
        self.assertIn("FOREIGN KEY (therapist_id, client_id, target_node_id, target_type)", body)
        self.assertIn("REFERENCES graph_meta.relationship_rule", body)

    def test_ownership_and_integrity_triggers_present(self) -> None:
        triggers = read("0005_triggers.sql")
        for name in ("source_ref_ownership", "node_session_scope", "edge_session_scope", "source_ref_session_scope",
                     "edge_access_floor", "node_access_propagate", "source_ref_orphan_gc",
                     "review_not_before_creation"):
            self.assertIn(f"CREATE TRIGGER {name}", triggers)

    def test_review_and_access_log_append_only(self) -> None:
        rls = read("0007_rls_and_roles.sql")
        self.assertIn("GRANT INSERT ON graph_client.review, graph_client.access_log TO graph_rw;", rls)
        self.assertNotRegex(rls, r"GRANT[^;]*(UPDATE|DELETE)[^;]*graph_client\.(review|access_log)[^;]*TO graph_rw")

    def test_codec_fields_exist_as_columns(self) -> None:
        client = read("0004_graph_client.sql")
        node_cols = table_body(client, "graph_client.node")
        edge_cols = table_body(client, "graph_client.edge")
        node_record = codec.fact_to_record(observation())
        for field in node_record:
            if field in ("v", "kind", "provenance"):
                continue
            self.assertRegex(node_cols, rf"\b{field}\b", f"node column for {field}")
        edge_record = codec.fact_to_record(edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept()))
        for field in ("relationship", "source_type", "target_type", "attribution", "derivation", "access"):
            self.assertRegex(edge_cols, rf"\b{field}\b", f"edge column for {field}")
        ref_cols = table_body(client, "graph_client.source_ref")
        for field in codec.source_ref_to_record(observation().provenance[0]):
            self.assertRegex(ref_cols, rf"\b{field}\b", f"source_ref column for {field}")

    def test_test_fixtures_are_not_migrations(self) -> None:
        self.assertTrue((SQL_DIR / "test_fixtures").is_dir())
        for name in EXPECTED:
            self.assertNotIn("test_fixtures", code_only(read(name)), name)   # comments may point at them

    def test_readme_documents_assumptions_and_migration_conflict(self) -> None:
        readme = " ".join((SQL_DIR / "README.md").read_text(encoding="utf-8").split())
        for text in ("drafts only", "DATABASE_URL_2", "prisma db push", "shared Neon database", "SET LOCAL",
                     "defence in depth", "in-call notes", "Rollback"):
            self.assertIn(text, readme)


GRAPH_TABLES = {
    "graph_meta": ("schema_version", "node_type", "relationship_rule"),
    "graph_knowledge": ("curation", "node", "edge", "source_ref", "review"),
    "graph_client": (
        "ingest_run", "node", "edge", "source_ref", "review", "access_log",
        "deletion_audit",
    ),
}
GRAPH_ROLES = ("graph_owner", "graph_rw", "graph_ro", "graph_curator", "graph_purge")


def code_only(sql: str) -> str:
    return "\n".join(line.split("--", 1)[0] for line in sql.splitlines())


def functions(sql: str) -> dict[str, str]:
    """CREATE FUNCTION name -> header up to the body ($$)."""
    return {m.group(1): m.group(0) for m in re.finditer(r"CREATE FUNCTION ([\w.]+)\([^)]*\)[^$]*?\$\$", sql, re.S)}


class MigrationReadinessFixTests(unittest.TestCase):
    """Regression tests for the 2C.3 readiness fixes (B1-B5, S-items). Static only."""

    def setUp(self) -> None:
        self.rls = code_only(read("0007_rls_and_roles.sql"))

    def test_every_role_is_nologin_nobypassrls(self) -> None:
        for role in GRAPH_ROLES:
            self.assertRegex(self.rls, rf"CREATE ROLE {role}\s+NOLOGIN NOBYPASSRLS;", role)
        self.assertEqual(len(re.findall(r"CREATE ROLE", self.rls)), len(GRAPH_ROLES))
        for name in EXPECTED:
            self.assertNotRegex(code_only(read(name)), r"(?<!NO)BYPASSRLS", name)

    def test_migration_role_joins_graph_owner_before_any_owner_change(self) -> None:   # B2/B3
        grant = self.rls.index("GRANT graph_owner TO CURRENT_USER;")
        self.assertLess(self.rls.index("CREATE ROLE graph_owner"), grant)
        self.assertLess(grant, self.rls.index("OWNER TO graph_owner"))
        # graph_owner is granted to nobody else, in any migration.
        for name in EXPECTED:
            sql = code_only(read(name))
            for target in re.findall(r"GRANT\s+graph_owner\s+TO\s+([^;]+);", sql):
                self.assertEqual(target.strip(), "CURRENT_USER", name)
            self.assertNotRegex(sql, r"GRANT\s+[\w\s,]*\bgraph_owner\b[\w\s,]*\s+TO\s+(?!CURRENT_USER)", name)

    def test_every_graph_object_is_owned_by_graph_owner(self) -> None:   # B1
        all_sql = "\n".join(code_only(read(name)) for name in EXPECTED)
        for schema, tables in GRAPH_TABLES.items():
            self.assertIn(f"ALTER SCHEMA {schema}", self.rls)
            self.assertRegex(self.rls, rf"ALTER SCHEMA {schema}\s+OWNER TO graph_owner;")
            for table in tables:
                self.assertRegex(
                    all_sql,
                    rf"ALTER TABLE {schema}\.{table}\s+OWNER TO graph_owner;",
                    f"{schema}.{table}",
                )
        declared = set()
        for name in EXPECTED:
            declared |= set(re.findall(r"CREATE TABLE (graph_\w+\.\w+)", read(name)))
        self.assertEqual(declared, {f"{s}.{t}" for s, ts in GRAPH_TABLES.items() for t in ts})

        owned_functions = set(re.findall(r"ALTER FUNCTION ([\w.]+)\(", all_sql))
        for name in EXPECTED:
            for function in functions(code_only(read(name))):
                self.assertIn(function, owned_functions, function)

    def test_force_rls_retained_with_explicit_owner_policies(self) -> None:   # B1/B4
        all_sql = "\n".join(code_only(read(name)) for name in EXPECTED)
        for table in GRAPH_TABLES["graph_client"]:
            self.assertRegex(
                all_sql,
                rf"ALTER TABLE graph_client\.{table}\s+FORCE\s+ROW LEVEL SECURITY;",
            )
            if table == "deletion_audit":
                # The audit migration may use a purpose-specific policy name,
                # but access must remain explicitly scoped to graph_owner.
                self.assertRegex(
                    all_sql,
                    r"CREATE POLICY\s+\w+\s+ON\s+graph_client\.deletion_audit\s+FOR\s+ALL\s+TO\s+graph_owner\b",
                )
            else:
                self.assertRegex(
                    all_sql,
                    rf"CREATE POLICY owner_all ON graph_client\.{table}\s+TO graph_owner "
                    r"USING \(true\) WITH CHECK \(true\);",
                )
        self.assertNotIn("NO FORCE", all_sql)
        self.assertNotRegex(all_sql, r"DISABLE ROW LEVEL SECURITY")
        # The permissive owner policy is for graph_owner only; application policies stay scoped.
        for policy in re.findall(r"CREATE POLICY [^;]*USING \(true\)[^;]*;", all_sql):
            self.assertIn("TO graph_owner", policy)

    def test_cascade_and_propagation_triggers_are_definers_with_fixed_search_path(self) -> None:
        fns = functions(read("0005_triggers.sql"))
        self.assertEqual(len(fns), 7)
        for name, header in fns.items():
            self.assertIn("SET search_path = pg_catalog, graph_client, graph_meta, pg_temp", header, name)
            definer = name.split(".")[1] in (
                "gc_after_source_ref_delete",
                "propagate_node_access",
                "propagate_knowledge_access",
            )
            self.assertEqual("SECURITY DEFINER" in header, definer, name)

    def test_definer_helpers_put_pg_temp_last(self) -> None:   # S-item
        fns = functions(read("0008_functions.sql"))
        self.assertEqual(len(fns), 4)
        for name, header in fns.items():
            self.assertIn("SECURITY DEFINER SET search_path = pg_catalog, graph_client, pg_temp AS", header, name)

    def test_schema_transfer_gets_temporary_database_create_only(self) -> None:
        rls = self.rls

        grant = re.compile(
            r"EXECUTE\s+format\s*\(\s*"
            r"'GRANT CREATE ON DATABASE %I TO graph_owner'\s*,\s*"
            r"current_database\(\)\s*\)"
        )
        revoke = re.compile(
            r"EXECUTE\s+format\s*\(\s*"
            r"'REVOKE CREATE ON DATABASE %I FROM graph_owner'\s*,\s*"
            r"current_database\(\)\s*\)"
        )

        self.assertEqual(len(grant.findall(rls)), 1)
        self.assertEqual(len(revoke.findall(rls)), 1)
        self.assertEqual(
            len(re.findall(r"\b(?:GRANT|REVOKE)\s+[\w\s,]*\bON DATABASE", rls)),
            2,
        )

        schemas = [
            match.start()
            for match in re.finditer(
                r"ALTER SCHEMA graph_\w+\s+OWNER TO graph_owner;", rls
            )
        ]
        self.assertEqual(len(schemas), 3)

        grant_match = grant.search(rls)
        revoke_match = revoke.search(rls)
        self.assertIsNotNone(grant_match)
        self.assertIsNotNone(revoke_match)
        grant_pos = grant_match.start()
        revoke_pos = revoke_match.start()

        order = [
            rls.index("BEGIN;"),
            rls.index("CREATE ROLE graph_owner"),
            rls.index("GRANT graph_owner TO CURRENT_USER;"),
            grant_pos,
            schemas[0],
            schemas[-1],
            revoke_pos,
            rls.index("ALTER TABLE"),
            rls.rindex("COMMIT;"),
        ]
        self.assertEqual(order, sorted(order))

        guard = rls[:grant_pos]
        self.assertIn("d.datdba", guard)
        self.assertIn("rolname = current_user", guard)
        self.assertIn("RAISE EXCEPTION", guard)

        after = rls[revoke_pos:rls.index("ALTER TABLE")]
        self.assertIn("aclexplode(d.datacl)", after)
        self.assertIn("a.grantee = 'graph_owner'::regrole", after)
        self.assertIn("RAISE EXCEPTION", after)

    def test_purge_role_can_read_sessions(self) -> None:   # B5
        self.assertIn('GRANT SELECT ON public."Session" TO graph_purge;', self.rls)
        self.assertNotRegex(self.rls, r"GRANT\s+INSERT[^;]*TO[^;]*graph_purge")

    def test_session_anchor_check_rejects_null(self) -> None:
        client = read("0004_graph_client.sql")
        self.assertIn("CHECK (node_type <> 'Session' OR session_id IS NOT DISTINCT FROM node_id)", client)
        self.assertNotIn("OR session_id = node_id)", client)


if __name__ == "__main__":
    unittest.main()
