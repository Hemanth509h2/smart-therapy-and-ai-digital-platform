"""Unit tests for the STAAD graph ontology (standard-library unittest)."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph.ontology import (  # noqa: E402
    DIAGNOSTIC_RELATIONSHIPS,
    NODE_TYPE_SPECS,
    RELATIONSHIP_SPECS,
    AccessClassification,
    CausalRelationshipError,
    NodeCategory,
    NodeType,
    OntologyError,
    RelationshipType,
    client_node_types,
    edge_requires_scope,
    is_allowed,
    is_causal_relationship_name,
    knowledge_node_types,
    max_access,
    minimum_edge_access,
    parse_node_type,
    parse_relationship_type,
    relationship_tokens,
    validate_relationship,
)

N, R = NodeType, RelationshipType


class NodeTypeTests(unittest.TestCase):
    def test_every_node_type_has_a_spec(self) -> None:
        self.assertEqual(set(NodeType), set(NODE_TYPE_SPECS))

    def test_client_and_knowledge_types_partition_the_ontology(self) -> None:
        client, knowledge = client_node_types(), knowledge_node_types()
        self.assertFalse(client & knowledge)
        self.assertEqual(client | knowledge, set(NodeType))

    def test_anchor_types(self) -> None:
        self.assertEqual(N.CLIENT.category, NodeCategory.CLIENT_ANCHOR)
        self.assertEqual(N.SESSION.category, NodeCategory.CLIENT_ANCHOR)

    def test_knowledge_types(self) -> None:
        for t in (N.CONDITION, N.SYMPTOM, N.INTERVENTION, N.THERAPY_APPROACH, N.CLINICAL_CONCEPT,
                  N.SUPPORT_APPROACH, N.MEASURE_DEFINITION, N.THERAPY_COMPONENT):
            self.assertFalse(t.is_client_scoped, t)

    def test_dual_concepts_are_distinct_types(self) -> None:
        pairs = [(N.CLIENT_SYMPTOM, N.SYMPTOM), (N.CLIENT_INTERVENTION, N.INTERVENTION),
                 (N.FUNCTIONAL_IMPACT, N.FUNCTIONAL_DOMAIN), (N.SUPPORT_STRATEGY, N.SUPPORT_APPROACH),
                 (N.PROGRESS_MEASURE, N.MEASURE_DEFINITION)]
        for client, knowledge in pairs:
            self.assertTrue(client.is_client_scoped)
            self.assertFalse(knowledge.is_client_scoped)

    def test_access_floors(self) -> None:
        self.assertIs(N.RISK_EVENT.spec.minimum_access, AccessClassification.RESTRICTED)
        self.assertIs(N.PATTERN_HYPOTHESIS.spec.minimum_access, AccessClassification.SENSITIVE)
        self.assertIs(N.HEALTH_CONCERN.spec.minimum_access, AccessClassification.SENSITIVE)

    def test_parse_unknown_node_type(self) -> None:
        self.assertIs(parse_node_type("Goal"), N.GOAL)
        with self.assertRaises(OntologyError):
            parse_node_type("Diagnosis")


class RelationshipTests(unittest.TestCase):
    def test_every_relationship_has_a_spec(self) -> None:
        self.assertEqual(set(RelationshipType), set(RELATIONSHIP_SPECS))

    def test_no_canonical_relationship_is_causal(self) -> None:
        for rel in RelationshipType:
            self.assertFalse(is_causal_relationship_name(rel.value), rel)

    def test_valid_relationships(self) -> None:
        cases = [
            (N.CLIENT, R.HAS_SESSION, N.SESSION),
            (N.CLIENT, R.HAS_DOCUMENTED_CONDITION, N.CONDITION),
            (N.SESSION, R.DOCUMENTS, N.OBSERVATION),
            (N.SESSION, R.ADDRESSES_GOAL, N.GOAL),
            (N.SESSION, R.USES_MEASURE, N.MEASURE_DEFINITION),
            (N.MEASURE_DEFINITION, R.MEASURES, N.GOAL),
            (N.CLIENT, R.USES_SUPPORT_APPROACH, N.SUPPORT_APPROACH),
            (N.SUPPORT_STRATEGY, R.TARGETS, N.GOAL),
            (N.OBSERVATION, R.ASSOCIATED_WITH_TRIGGER, N.TRIGGER),
            (N.PATTERN_HYPOTHESIS, R.SUPPORTED_BY_EVIDENCE, N.OBSERVATION),
            (N.THERAPY_APPROACH, R.INCLUDES_COMPONENT, N.THERAPY_COMPONENT),
            (N.GOAL, R.SUPERSEDES, N.GOAL),
        ]
        for case in cases:
            self.assertTrue(is_allowed(*case), case)
            self.assertIs(validate_relationship(*case), case[1])

    def test_invalid_combinations_are_rejected(self) -> None:
        cases = [
            (N.CLIENT, R.HAS_GOAL, N.SYMPTOM),
            (N.SESSION, R.HAS_SESSION, N.CLIENT),
            (N.SESSION, R.DOCUMENTS, N.GOAL),
            (N.GOAL, R.ADDRESSES_GOAL, N.SESSION),
            (N.PATTERN_HYPOTHESIS, R.SUPPORTED_BY_EVIDENCE, N.PATTERN_HYPOTHESIS),
            (N.PATTERN_HYPOTHESIS, R.SUPPORTED_BY_EVIDENCE, N.RISK_EVENT),
            (N.GOAL, R.SUPERSEDES, N.SUPPORT_STRATEGY),
            (N.CONDITION, R.HAS_SKILL_DOMAIN, N.SKILL_DOMAIN),
        ]
        for case in cases:
            self.assertFalse(is_allowed(*case), case)
            with self.assertRaises(OntologyError):
                validate_relationship(*case)

    def test_unknown_relationship_is_not_reported_as_causal(self) -> None:
        with self.assertRaises(OntologyError) as ctx:
            parse_relationship_type("FRIENDS_WITH")
        self.assertNotIsInstance(ctx.exception, CausalRelationshipError)

    def test_knowledge_structure_never_touches_client_nodes(self) -> None:
        for rel in (R.HAS_SKILL_DOMAIN, R.INCLUDES_COMPONENT, R.HAS_PRESENTATION):
            spec = rel.spec
            self.assertTrue(all(not t.is_client_scoped for t in spec.sources | spec.targets), rel)

    def test_edge_scope_requirement(self) -> None:
        self.assertTrue(edge_requires_scope(N.CLIENT, N.CONDITION))
        self.assertTrue(edge_requires_scope(N.INTERVENTION, N.GOAL))
        self.assertFalse(edge_requires_scope(N.THERAPY_APPROACH, N.SKILL_DOMAIN))

    def test_diagnostic_relationships(self) -> None:
        self.assertEqual(DIAGNOSTIC_RELATIONSHIPS, {R.HAS_DOCUMENTED_CONDITION})


class EdgeAccessTests(unittest.TestCase):
    def test_edges_inherit_endpoint_restriction(self) -> None:
        self.assertIs(minimum_edge_access(N.CLIENT, R.HAS_RISK_EVENT, N.RISK_EVENT), AccessClassification.RESTRICTED)
        self.assertIs(minimum_edge_access(N.SESSION, R.HAS_RISK_EVENT, N.RISK_EVENT), AccessClassification.RESTRICTED)
        self.assertIs(minimum_edge_access(N.CLIENT, R.HAS_PATTERN_HYPOTHESIS, N.PATTERN_HYPOTHESIS),
                      AccessClassification.SENSITIVE)
        self.assertIs(minimum_edge_access(N.CLIENT, R.HAS_GOAL, N.GOAL), AccessClassification.STANDARD)

    def test_risk_relationship_itself_is_restricted(self) -> None:
        self.assertIs(R.HAS_RISK_EVENT.spec.minimum_access, AccessClassification.RESTRICTED)

    def test_max_access(self) -> None:
        A = AccessClassification
        self.assertIs(max_access(A.STANDARD, A.RESTRICTED, A.SENSITIVE), A.RESTRICTED)


class CausalNameTests(unittest.TestCase):
    CAUSAL = [
        "CAUSES", "causes", "CausedBy", "caused_by", "AFFECTS_FUNCTION", "affects",
        "leads_to", "LeadsTo", "RESULTS_IN", "due-to", "TRIGGERS", "is_responsible_for",
        "induces", "precipitates", "because_of", "EXPLAINS",
        # Phase 1.1 extensions
        "IMPACTS_FUNCTION", "influences", "contributes_to", "has_effect_on", "EFFECTS",
        "improves", "WORSENS", "reduces_symptom", "increases", "prevents", "treats", "cures",
        "mitigates", "exacerbates", "alleviates", "provokes", "elicits", "determines",
        "attributable_to", "result_of",
    ]
    NOT_CAUSAL = [
        "ASSOCIATED_WITH_TRIGGER", "may_indicate_trigger", "OCCURRED_BEFORE", "TARGETS",
        "has_trigger", "MAY_BE_ASSOCIATED_WITH", "MEASURES", "RESPONSE_TO", "results",
        "HAS_FUNCTIONAL_IMPACT", "ASSOCIATED_WITH_IMPACT", "shows_change_in", "experiences_functional_impact",
        "NOTES_CHANGE_IN", "supports_goal",
    ]

    def test_causal_names_detected_in_any_convention(self) -> None:
        for name in self.CAUSAL:
            self.assertTrue(is_causal_relationship_name(name), name)

    def test_non_causal_names_allowed(self) -> None:
        for name in self.NOT_CAUSAL:
            self.assertFalse(is_causal_relationship_name(name), name)

    def test_parse_rejects_causal_with_specific_error(self) -> None:
        for name in ("CAUSES", "leads_to", "AFFECTS_FUNCTION", "REDUCES_SYMPTOM"):
            with self.assertRaises(CausalRelationshipError):
                parse_relationship_type(name)
            with self.assertRaises(CausalRelationshipError):
                validate_relationship(N.CLIENT_SYMPTOM, name, N.FUNCTIONAL_IMPACT)

    def test_tokenizer(self) -> None:
        self.assertEqual(relationship_tokens("has_SLD_domain"), ("HAS", "SLD", "DOMAIN"))
        self.assertEqual(relationship_tokens("causedBy"), ("CAUSED", "BY"))
        self.assertEqual(relationship_tokens("due-to"), ("DUE", "TO"))


if __name__ == "__main__":
    unittest.main()
