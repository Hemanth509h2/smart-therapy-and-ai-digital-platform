"""Tests for normalizing the six synthetic graph_client_memory packages.

These read the committed synthetic datasets (read-only) and in-memory rows.
They write nothing and need no database.
"""

from __future__ import annotations

import json
import sys
import unittest
from datetime import date, datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph.models import (  # noqa: E402
    Attribution,
    ContextPurpose,
    Derivation,
    GraphFact,
    ReviewStatus,
    SourceType,
)
from staad_graph.normalizer import (  # noqa: E402
    NODE_TYPE_OVERRIDES,
    PACKAGE_KEYS,
    IssueCode,
    IssueSeverity,
    discover_packages,
    normalize_all,
    normalize_rows,
    summarize,
)
from staad_graph.ontology import (  # noqa: E402
    AccessClassification,
    NodeType,
    RelationshipType,
    is_causal_relationship_name,
)
from staad_graph.policy import ExclusionReason, build_graph_context, evaluate_for_context, evaluate_ingestion  # noqa: E402
from test_staad_graph_support import authority  # noqa: E402

EXPECTED_PACKAGES = set(PACKAGE_KEYS.values())
RESULTS = normalize_all()
TEST_AUTH = authority("test")
PROD_AUTH = authority("production")


def _raw_ids(pkg) -> set[str]:
    path = Path(pkg.package_dir) / pkg.node_file
    text = path.read_text(encoding="utf-8")
    rows = [json.loads(line) for line in text.splitlines() if line.strip()] if path.suffix == ".jsonl" \
        else json.loads(text)
    return {str(r.get("node_id") or r.get("id")) for r in rows}


def grant_for(auth, scope, purpose=ContextPurpose.CLINICIAN_VIEW):
    return auth.context_grant(therapist_id=scope.therapist_id, client_id=scope.client_id, purpose=purpose)


class DiscoveryTests(unittest.TestCase):
    def test_all_six_packages_found(self) -> None:
        self.assertEqual(set(discover_packages()), EXPECTED_PACKAGES)
        self.assertEqual(set(RESULTS), EXPECTED_PACKAGES)

    def test_five_conventions_detected(self) -> None:
        self.assertEqual(len({p.convention for p in RESULTS.values()}), 5)

    def test_deterministic(self) -> None:
        again = normalize_all()
        for key, pkg in RESULTS.items():
            self.assertEqual(pkg.nodes, again[key].nodes, key)
            self.assertEqual(pkg.edges, again[key].edges, key)
            self.assertEqual(pkg.issues, again[key].issues, key)

    def test_summary(self) -> None:
        text = summarize(RESULTS.values())
        for key in EXPECTED_PACKAGES:
            self.assertIn(key, text)


class InvariantTests(unittest.TestCase):
    def test_every_output_is_synthetic_and_provenanced(self) -> None:
        for pkg in RESULTS.values():
            for fact in pkg.facts:
                self.assertTrue(fact.synthetic, fact.fact_id)
                fixture = fact.provenance[0]
                self.assertIs(fixture.source_type, SourceType.SYNTHETIC_FIXTURE)
                self.assertIn("#L", fixture.locator)

    def test_scopes_are_synthetic(self) -> None:
        for key, pkg in RESULTS.items():
            for scope in pkg.scopes:
                self.assertEqual(scope.therapist_id, f"synthetic-therapist:{key}")
                self.assertTrue(scope.client_id.startswith(f"synthetic:{key}:"))
            self.assertLessEqual(len(pkg.scopes), 1, key)

    def test_nothing_is_reviewed(self) -> None:
        for pkg in RESULTS.values():
            for fact in pkg.facts:
                self.assertIs(fact.review_status, ReviewStatus.UNREVIEWED)

    def test_no_causal_relationships(self) -> None:
        for pkg in RESULTS.values():
            for e in pkg.edges:
                self.assertFalse(is_causal_relationship_name(e.relationship.value))

    def test_knowledge_facts_cite_no_client_sources(self) -> None:
        for pkg in RESULTS.values():
            for fact in pkg.facts:
                if fact.scope is None:
                    for ref in fact.provenance:
                        self.assertFalse(ref.is_client_specific, (fact.fact_id, ref))

    def test_no_knowledge_edges_from_client_packages_without_sources(self) -> None:
        for pkg in RESULTS.values():
            if not pkg.scopes:
                continue
            for e in pkg.edges:
                if e.scope is None:
                    self.assertTrue(any(r.source_type is SourceType.KNOWLEDGE_DOCUMENT for r in e.provenance))

    def test_source_identifiers_preserved(self) -> None:
        for key, pkg in RESULTS.items():
            raw = _raw_ids(pkg)
            for n in pkg.nodes:
                self.assertIn(n.properties["source_node_id"], raw, key)
            for e in pkg.edges:
                self.assertTrue(e.properties.get("source_edge_ids") or e.properties.get("derived_from_field"))

    def test_raw_nodes_and_edges_accounted_for(self) -> None:
        for key, pkg in RESULTS.items():
            s = pkg.stats
            self.assertEqual(s["raw_nodes"], s["nodes"] + s.get("provenance_nodes_converted", 0) + s["dropped_nodes"], key)
            dropped = {i.record.split()[1] for i in pkg.issues
                       if i.severity is IssueSeverity.ERROR and i.record.startswith("node ") and "." not in i.record.split()[1]}
            self.assertEqual(len(dropped), s["dropped_nodes"], key)
            accounted = (s["edges"] - s.get("derived_edges", 0) + s.get("merged_duplicate_edges", 0)
                         + s.get("provenance_edges_converted", 0) + s.get("dropped_edges", 0))
            self.assertEqual(s["raw_edges"], accounted, key)

    def test_canonical_ids_unique(self) -> None:
        for pkg in RESULTS.values():
            self.assertEqual(len({n.node_id for n in pkg.nodes}), len(pkg.nodes))
            self.assertEqual(len({e.edge_id for e in pkg.edges}), len(pkg.edges))

    def test_production_refuses_every_fixture_fact(self) -> None:
        curator = PROD_AUTH.knowledge_curator(curator_id="curator-1")
        knowledge_ingest = PROD_AUTH.knowledge_ingestion_grant(curator=curator)
        checked = 0
        for pkg in RESULTS.values():
            for fact in pkg.facts:
                if fact.scope is None:
                    grant = knowledge_ingest
                else:
                    grant = PROD_AUTH.ingestion_grant(therapist_id=fact.scope.therapist_id,
                                                      client_id=fact.scope.client_id)
                self.assertIn(ExclusionReason.SYNTHETIC_IN_PRODUCTION,
                              evaluate_ingestion(fact, grant=grant, graph=pkg.facts).reasons, fact.fact_id)
                checked += 1
        self.assertEqual(checked, sum(len(p.facts) for p in RESULTS.values()))

    def test_contexts_build_in_test_and_are_empty_in_production(self) -> None:
        for key, pkg in RESULTS.items():
            for scope in pkg.scopes:
                ctx = build_graph_context(pkg.facts, grant=grant_for(TEST_AUTH, scope))
                self.assertTrue(ctx.synthetic and not ctx.is_empty, key)
                self.assertTrue(build_graph_context(pkg.facts, grant=grant_for(PROD_AUTH, scope)).is_empty, key)

    def test_unattributed_fixture_facts_stay_out_of_prompts(self) -> None:
        for pkg in RESULTS.values():
            for scope in pkg.scopes:
                grant = grant_for(TEST_AUTH, scope, ContextPurpose.AI_PROMPT)
                for fact in pkg.facts:
                    if fact.scope is not None and fact.attribution is Attribution.UNKNOWN:
                        self.assertFalse(evaluate_for_context(fact, grant=grant))


class PackageTests(unittest.TestCase):
    """Pins the concrete outcome for each dataset."""

    def test_adhd_sld(self) -> None:
        pkg = RESULTS["adhd_sld"]
        self.assertEqual((pkg.stats["nodes"], pkg.stats["edges"]), (18, 24))
        self.assertEqual({i.record.split()[1] for i in pkg.issues_with(IssueCode.SCOPE_CONFLICT)}, {"PATTERN-001"})
        self.assertIs(pkg.node("ACC-001").node_type, NodeType.SUPPORT_APPROACH)
        self.assertIs(pkg.node("PM-001").node_type, NodeType.MEASURE_DEFINITION)
        self.assertIs(pkg.node("IMPACT-ACADEMIC").node_type, NodeType.FUNCTIONAL_DOMAIN)
        rels = {e.relationship for e in pkg.edges}
        self.assertTrue({RelationshipType.USES_SUPPORT_APPROACH, RelationshipType.USES_MEASURE,
                         RelationshipType.MEASURES} <= rels)
        leaked = {i.record.split()[2] for i in pkg.issues_with(IssueCode.KNOWLEDGE_EDGE_FROM_CLIENT_GRAPH)}
        self.assertEqual(leaked, {"INT-STRUCTURED-READING", "ACC-001"})

    def test_anxiety(self) -> None:
        pkg = RESULTS["anxiety"]
        self.assertEqual((pkg.stats["nodes"], pkg.stats["edges"]), (19, 34))
        self.assertEqual(len(pkg.issues_with(IssueCode.PROVENANCE_SCOPE_CONFLICT)), 1)
        self.assertEqual(len(pkg.issues_with(IssueCode.KNOWLEDGE_EDGE_FROM_CLIENT_GRAPH)), 1)
        self.assertEqual(pkg.stats["merged_duplicate_edges"], 2)
        session_refs = {(r.source_type, r.source_id) for r in pkg.node("SESSION-ANX-001").provenance}
        self.assertIn((SourceType.SYNTHETIC_CLIENT_RECORD, "synthetic:anxiety:SRC-ANX-SESSION-001"), session_refs)
        self.assertIn("synthetic:anxiety:SRC-ANX-SESSION-001", pkg.source_records)
        merged = [e for e in pkg.edges if len(e.properties["source_edge_ids"]) == 2]
        self.assertEqual(len(merged), 2)
        self.assertTrue(all(len(e.properties["source_relationships"]) == 2 for e in merged))

    def test_cbt(self) -> None:
        pkg = RESULTS["cbt"]
        self.assertEqual((pkg.stats["nodes"], pkg.stats["edges"]), (8, 6))
        cited = {(r.source_type, r.source_id) for r in pkg.node("CBT-015").provenance}
        self.assertIn((SourceType.KNOWLEDGE_DOCUMENT, "synthetic:cbt:SRC-003"), cited)
        thought = pkg.node("SYN-THOUGHT-001")
        self.assertIs(thought.attribution, Attribution.CLIENT_REPORTED)
        self.assertIs(thought.derivation, Derivation.STRUCTURED_IMPORT)
        session = pkg.node("SYN-SESSION-001")
        self.assertEqual(session.observed_date, date(2026, 1, 1))
        self.assertIsNone(session.observed_at)

    def test_dbt(self) -> None:
        pkg = RESULTS["dbt"]
        self.assertEqual((pkg.stats["nodes"], pkg.stats["edges"]), (7, 6))
        self.assertIs(pkg.node("COMP-INDIVIDUAL").node_type, NodeType.THERAPY_COMPONENT)
        self.assertEqual(len(pkg.issues_with(IssueCode.OVERRIDE_APPLIED)), len(NODE_TYPE_OVERRIDES))
        refused = pkg.issues_with(IssueCode.NOT_A_GRAPH_FACT)
        self.assertEqual([i.record.split()[1] for i in refused], ["GUARD-LOCAL"])
        self.assertEqual(len(pkg.issues_with(IssueCode.REVIEW_CLAIM_NOT_TRUSTED)), 6)
        self.assertFalse(pkg.scopes)

    def test_depression(self) -> None:
        pkg = RESULTS["depression"]
        self.assertEqual((pkg.stats["nodes"], pkg.stats["edges"]), (10, 7))
        self.assertEqual(len(pkg.issues_with(IssueCode.CAUSAL_RELATIONSHIP_REJECTED)), 1)
        exp = pkg.node("demo_exp_001")
        self.assertIs(exp.attribution, Attribution.CLIENT_REPORTED)
        self.assertIn((SourceType.SYNTHETIC_CLIENT_RECORD, "synthetic:depression:demo_source_001"),
                      {(r.source_type, r.source_id) for r in exp.provenance})
        self.assertEqual(exp.observed_at, datetime.fromisoformat("2026-01-12T10:00:00+05:30"))
        record = pkg.source_records["synthetic:depression:demo_source_001"]
        self.assertEqual(record["fields"]["source_type"], "client_reported")
        evidence = [e for e in pkg.edges if e.relationship is RelationshipType.SUPPORTED_BY_EVIDENCE]
        self.assertEqual([e.target_id for e in evidence], [exp.node_id])
        self.assertIs(evidence[0].access, AccessClassification.SENSITIVE)

    def test_depression_pattern_not_prompt_eligible(self) -> None:
        pkg = RESULTS["depression"]
        grant = grant_for(TEST_AUTH, next(iter(pkg.scopes)), ContextPurpose.AI_PROMPT)
        ids = {n.node_id for n in build_graph_context(pkg.facts, grant=grant).nodes}
        self.assertNotIn(pkg.node("demo_pattern_001").node_id, ids)
        self.assertIn(pkg.node("demo_exp_001").node_id, ids)

    def test_intellectual_disability(self) -> None:
        pkg = RESULTS["intellectual_disability"]
        self.assertEqual((pkg.stats["nodes"], pkg.stats["edges"]), (7, 4))
        self.assertEqual(len(pkg.issues_with(IssueCode.UNSUPPORTED_RELATIONSHIP)), 1)
        self.assertEqual(len(pkg.issues_with(IssueCode.APPROVAL_NOT_IMPORTED)), 1)
        session_edges = pkg.edges_from("SYN-N008")
        self.assertEqual([e.relationship for e in session_edges], [RelationshipType.ADDRESSES_GOAL])
        strategy_edges = pkg.edges_from("SYN-N006")
        self.assertEqual([e.relationship for e in strategy_edges], [RelationshipType.TARGETS])
        concept = pkg.node("SYN-N005")
        refs = [r for r in concept.provenance if r.source_type is SourceType.KNOWLEDGE_DOCUMENT]
        self.assertEqual([r.source_id for r in refs], ["synthetic:intellectual_disability:SRC-NICE-NG54"])
        self.assertIn("synthetic:intellectual_disability:SYN-N007", pkg.source_records)
        self.assertIs(pkg.node("SYN-N004").access, AccessClassification.SENSITIVE)


class EdgeCaseRowTests(unittest.TestCase):
    CLIENT = {"node_id": "C1", "node_type": "Client", "client_id": "C1", "synthetic": True}
    SESSION = {"node_id": "S1", "node_type": "Session", "client_id": "C1", "session_id": "S1", "synthetic": True}
    LINK = {"edge_id": "E1", "from_node_id": "C1", "to_node_id": "S1", "edge_type": "HAS_SESSION", "synthetic": True}

    def run_rows(self, nodes, edges=None, key="depression"):
        return normalize_rows(key, [self.CLIENT, self.SESSION, *nodes], edges or [self.LINK])

    def test_markers(self) -> None:
        cases = [
            ({"node_id": "G1", "node_type": "Goal", "client_id": "C1"}, IssueCode.MISSING_SYNTHETIC_MARKER),
            ({"node_id": "G1", "node_type": "Goal", "client_id": "C1", "synthetic": True, "real_client_data": True},
             IssueCode.REAL_DATA_MARKER),
            ({"node_id": "G1", "node_type": "Goal", "client_id": "C1", "synthetic": True, "production_eligible": True},
             IssueCode.PRODUCTION_ELIGIBLE_MARKER),
            ({"node_id": "G1", "node_type": "Goal", "client_id": "C1", "synthetic": False}, IssueCode.NOT_MARKED_SYNTHETIC),
            ({"node_id": "D1", "node_type": "Diagnosis", "client_id": "C1", "synthetic": True},
             IssueCode.UNSUPPORTED_NODE_TYPE),
            ({"node_id": "X1", "node_type": "Symptom", "label": "Low mood", "synthetic": True}, IssueCode.AMBIGUOUS_SCOPE),
        ]
        for row, code in cases:
            pkg = self.run_rows([row])
            self.assertEqual(len(pkg.issues_with(code)), 1, code)
            self.assertIsNone(pkg.node(row["node_id"]))

    def test_multiple_clients_make_scope_unresolved(self) -> None:
        other = {"node_id": "C2", "node_type": "Client", "client_id": "C2", "synthetic": True}
        orphan = {"node_id": "T1", "node_type": "Thought", "label": "Thought", "synthetic": True}
        pkg = self.run_rows([other, orphan])
        self.assertEqual(len(pkg.issues_with(IssueCode.SCOPE_UNRESOLVED)), 1)

    def test_duplicate_raw_id(self) -> None:
        pkg = self.run_rows([dict(self.SESSION)])
        self.assertEqual(len(pkg.issues_with(IssueCode.DUPLICATE_RECORD_ID)), 1)

    def test_id_collision_after_sanitizing(self) -> None:
        a = {"node_id": "goal a", "node_type": "Goal", "client_id": "C1", "synthetic": True}
        b = {"node_id": "goal/a", "node_type": "Goal", "client_id": "C1", "synthetic": True}
        pkg = self.run_rows([a, b])
        self.assertEqual(len(pkg.issues_with(IssueCode.ID_COLLISION)), 1)
        self.assertEqual(pkg.stats["nodes"], 3)

    def test_generated_evidence_edge_id_collision(self) -> None:
        """D7: a raw edge id equal to a generated evidence-edge id is reported, never duplicated."""
        pattern = {"node_id": "P1", "node_type": "PatternHypothesis", "client_id": "C1", "synthetic": True,
                   "supporting_event_ids": ["O1"]}
        obs = {"node_id": "O1", "node_type": "Observation", "client_id": "C1", "synthetic": True}
        edges = [self.LINK, {"edge_id": "P1.evidence.O1", "from_node_id": "S1", "to_node_id": "O1",
                             "edge_type": "DOCUMENTS", "synthetic": True}]
        pkg = self.run_rows([pattern, obs], edges)
        ids = [e.edge_id for e in pkg.edges]
        self.assertEqual(len(ids), len(set(ids)))
        collisions = pkg.issues_with(IssueCode.ID_COLLISION)
        self.assertEqual(len(collisions), 1)
        self.assertIn("supporting_event_ids", collisions[0].record)

    def test_generated_evidence_edge_without_collision(self) -> None:
        pattern = {"node_id": "P1", "node_type": "PatternHypothesis", "client_id": "C1", "synthetic": True,
                   "supporting_event_ids": ["O1"]}
        obs = {"node_id": "O1", "node_type": "Observation", "client_id": "C1", "synthetic": True}
        pkg = self.run_rows([pattern, obs])
        derived = [e for e in pkg.edges if e.relationship is RelationshipType.SUPPORTED_BY_EVIDENCE]
        self.assertEqual(len(derived), 1)
        self.assertFalse(pkg.issues_with(IssueCode.ID_COLLISION))

    def test_generated_evidence_not_duplicated_when_explicit_link_exists(self) -> None:
        pattern = {"node_id": "P1", "node_type": "PatternHypothesis", "client_id": "C1", "synthetic": True,
                   "supporting_event_ids": ["O1"]}
        obs = {"node_id": "O1", "node_type": "Observation", "client_id": "C1", "synthetic": True}
        edges = [self.LINK, {"edge_id": "E9", "from_node_id": "P1", "to_node_id": "O1",
                             "edge_type": "SUPPORTED_BY", "synthetic": True}]
        pkg = self.run_rows([pattern, obs], edges)
        self.assertEqual(len([e for e in pkg.edges if e.relationship is RelationshipType.SUPPORTED_BY_EVIDENCE]), 1)

    def test_causal_rows_rejected(self) -> None:
        ctx = {"node_id": "X1", "node_type": "Context", "client_id": "C1", "synthetic": True}
        obs = {"node_id": "O1", "node_type": "Observation", "client_id": "C1", "synthetic": True}
        edges = [self.LINK,
                 {"edge_id": "E2", "from_node_id": "X1", "to_node_id": "O1", "edge_type": "CAUSES", "synthetic": True},
                 {"edge_id": "E3", "from_node_id": "X1", "to_node_id": "O1", "edge_type": "INFLUENCES", "synthetic": True},
                 {"edge_id": "E4", "from_node_id": "X1", "to_node_id": "O1", "edge_type": "OCCURRED_BEFORE",
                  "synthetic": True, "causal_claim": True}]
        pkg = self.run_rows([ctx, obs], edges)
        self.assertEqual(len(pkg.issues_with(IssueCode.CAUSAL_RELATIONSHIP_REJECTED)), 2)
        self.assertEqual(len(pkg.issues_with(IssueCode.CAUSAL_CLAIM_MARKER)), 1)

    def test_reversed_mappings(self) -> None:
        goal = {"node_id": "G1", "node_type": "Goal", "client_id": "C1", "synthetic": True}
        obs = {"node_id": "O1", "node_type": "Observation", "client_id": "C1", "synthetic": True}
        intervention = {"node_id": "I1", "node_type": "Intervention", "client_id": "C1", "synthetic": True}
        pat = {"node_id": "P1", "node_type": "PatternHypothesis", "client_id": "C1", "synthetic": True}
        edges = [
            {"edge_id": "E1", "from_node_id": "S1", "to_node_id": "C1", "edge_type": "belongs_to", "synthetic": True},
            {"edge_id": "E2", "from_node_id": "G1", "to_node_id": "I1", "edge_type": "ADDRESSED_BY", "synthetic": True},
            {"edge_id": "E3", "from_node_id": "O1", "to_node_id": "S1", "edge_type": "OBSERVED_DURING", "synthetic": True},
            {"edge_id": "E4", "from_node_id": "G1", "to_node_id": "S1", "edge_type": "OBSERVED_DURING", "synthetic": True},
            {"edge_id": "E5", "from_node_id": "O1", "to_node_id": "P1", "edge_type": "may_form_pattern", "synthetic": True},
            {"edge_id": "E6", "from_node_id": "G1", "to_node_id": "C1", "edge_type": "belongs_to", "synthetic": True},
        ]
        pkg = self.run_rows([goal, obs, intervention, pat], edges)
        got = {(e.properties["source_edge_ids"][0], e.relationship.value,
                e.source_id.rsplit(":", 1)[-1], e.target_id.rsplit(":", 1)[-1]) for e in pkg.edges}
        self.assertEqual(got, {
            ("E1", "HAS_SESSION", "C1", "S1"),
            ("E2", "TARGETS", "I1", "G1"),
            ("E3", "DOCUMENTS", "S1", "O1"),
            ("E4", "ADDRESSES_GOAL", "S1", "G1"),
            ("E5", "SUPPORTED_BY_EVIDENCE", "P1", "O1"),
        })
        self.assertEqual(len(pkg.issues_with(IssueCode.UNSUPPORTED_COMBINATION)), 1)  # Goal belongs_to Client

    def test_knowledge_edge_in_client_package(self) -> None:
        a = {"node_id": "K1", "node_type": "Intervention", "client_specific": False, "synthetic": True}
        b = {"node_id": "K2", "node_type": "Symptom", "client_specific": False, "synthetic": True}
        edges = [self.LINK,
                 {"edge_id": "E2", "from_node_id": "K1", "to_node_id": "K2", "edge_type": "TARGETS", "synthetic": True},
                 {"edge_id": "E3", "from_node_id": "K1", "to_node_id": "K2", "edge_type": "TARGETS_SYMPTOM",
                  "synthetic": True, "source_ids": ["REF-1"]}]
        pkg = self.run_rows([a, b], edges)
        self.assertEqual(len(pkg.issues_with(IssueCode.KNOWLEDGE_EDGE_FROM_CLIENT_GRAPH)), 1)
        knowledge = [e for e in pkg.edges if e.scope is None]
        self.assertEqual(len(knowledge), 1)

    def test_knowledge_node_citing_client_record_refused(self) -> None:
        concept = {"node_id": "K1", "node_type": "Condition", "synthetic": True, "source_record_id": "SR1"}
        pkg = self.run_rows([concept])
        self.assertEqual(len(pkg.issues_with(IssueCode.PROVENANCE_SCOPE_CONFLICT)), 1)

    def test_unclassifiable_source_refused(self) -> None:
        obs = {"node_id": "O1", "node_type": "Observation", "client_id": "C1", "synthetic": True}
        edges = [self.LINK, {"edge_id": "E2", "from_node_id": "O1", "to_node_id": "MISSING",
                             "edge_type": "HAS_SOURCE", "synthetic": True}]
        pkg = self.run_rows([obs], edges)
        errors = [i for i in pkg.issues_with(IssueCode.SOURCE_NOT_IN_PACKAGE) if i.severity is IssueSeverity.ERROR]
        self.assertEqual(len(errors), 1)

    def test_duplicate_merge_keeps_properties(self) -> None:
        obs = {"node_id": "O1", "node_type": "Observation", "client_id": "C1", "synthetic": True}
        edges = [self.LINK,
                 {"edge_id": "E2", "from_node_id": "S1", "to_node_id": "O1", "edge_type": "DOCUMENTS",
                  "synthetic": True, "interpretation_note": "first"},
                 {"edge_id": "E3", "from_node_id": "S1", "to_node_id": "O1", "edge_type": "CONTAINS_OBSERVATION",
                  "synthetic": True, "interpretation_note": "second", "extra": 1}]
        pkg = self.run_rows([obs], edges)
        merged = [e for e in pkg.edges if e.relationship is RelationshipType.DOCUMENTS][0]
        self.assertEqual(merged.properties["source_edge_ids"], ("E2", "E3"))
        self.assertEqual(merged.properties["conflicting_properties"]["interpretation_note"], ("first", "second"))
        self.assertEqual(merged.properties["unmapped"], {"extra": 1})
        self.assertEqual(len(pkg.issues_with(IssueCode.DUPLICATE_PROPERTY_CONFLICT)), 1)

    def test_timestamps(self) -> None:
        rows = [
            {"node_id": "O1", "node_type": "Observation", "client_id": "C1", "synthetic": True, "timestamp": "2026-02-03"},
            {"node_id": "O2", "node_type": "Observation", "client_id": "C1", "synthetic": True,
             "timestamp": "2026-02-03T10:00:00"},
            {"node_id": "O3", "node_type": "Observation", "client_id": "C1", "synthetic": True, "timestamp": "soon"},
            {"node_id": "O4", "node_type": "Observation", "client_id": "C1", "synthetic": True,
             "timestamp": "2026-02-03T10:00:00+00:00"},
        ]
        pkg = self.run_rows(rows)
        self.assertEqual(pkg.node("O1").observed_date, date(2026, 2, 3))
        self.assertIsNone(pkg.node("O1").observed_at)
        self.assertIsNone(pkg.node("O2").observed_at)
        self.assertEqual(pkg.node("O2").properties["observed_text"], "2026-02-03T10:00:00")
        self.assertEqual(pkg.node("O3").properties["observed_text"], "soon")
        self.assertEqual(pkg.node("O4").observed_at, datetime(2026, 2, 3, 10, tzinfo=timezone.utc))
        self.assertEqual(len(pkg.issues_with(IssueCode.INVALID_TIMESTAMP)), 2)

    def test_attribution_mapping(self) -> None:
        rows = [
            {"node_id": "O1", "node_type": "Observation", "client_id": "C1", "synthetic": True,
             "attribution": "transcript_derived"},
            {"node_id": "O2", "node_type": "Observation", "client_id": "C1", "synthetic": True,
             "attribution": "telepathy"},
            {"node_id": "O3", "node_type": "Observation", "client_id": "C1", "synthetic": True,
             "source_type": "client_reported"},
        ]
        pkg = self.run_rows(rows)
        self.assertIs(pkg.node("O1").derivation, Derivation.TRANSCRIPT_DERIVED)
        self.assertIs(pkg.node("O2").attribution, Attribution.UNKNOWN)
        self.assertIs(pkg.node("O3").attribution, Attribution.UNKNOWN)  # source_type is not attribution
        self.assertEqual(len(pkg.issues_with(IssueCode.UNKNOWN_ATTRIBUTION)), 1)
        grant = grant_for(TEST_AUTH, next(iter(pkg.scopes)), ContextPurpose.AI_PROMPT)
        self.assertIn(ExclusionReason.TRANSCRIPT_DERIVED,
                      evaluate_for_context(GraphFact(pkg.node("O1")), grant=grant).reasons)

    def test_unknown_package_key(self) -> None:
        with self.assertRaises(ValueError):
            normalize_rows("unknown", [self.CLIENT], [self.LINK])


if __name__ == "__main__":
    unittest.main()
