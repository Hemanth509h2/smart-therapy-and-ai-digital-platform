"""Pattern-hypothesis eligibility: review, evidence re-validation, sessions, staleness."""

from __future__ import annotations

import dataclasses
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph.models import (  # noqa: E402
    Attribution,
    ContextPurpose,
    Derivation,
    GraphFact,
    ReviewStatus,
)
from staad_graph.ontology import NodeType, RelationshipType  # noqa: E402
from staad_graph.policy import (  # noqa: E402
    ExclusionReason,
    build_graph_context,
    check_pattern_eligibility,
    evaluate_for_context,
    linked_evidence,
)
from test_staad_graph_support import (  # noqa: E402
    apply_review,  # noqa: E402
    OTHER_THERAPIST,
    T1,
    T2,
    ai_fact,
    authority,
    edge,
    fixture_ref,
    note_ref,
    observation,
    pattern,
)

AUTH = authority()
CLINICIAN = AUTH.clinician_reviewer(therapist_id="therapist-a")
PROMPT = AUTH.context_grant(therapist_id="therapist-a", client_id="client-1", purpose=ContextPurpose.AI_PROMPT)
VIEW = AUTH.context_grant(therapist_id="therapist-a", client_id="client-1", purpose=ContextPurpose.CLINICIAN_VIEW)
SE = RelationshipType.SUPPORTED_BY_EVIDENCE


def link(i: int, p: GraphFact, e: GraphFact, **kw) -> GraphFact:
    return edge(f"ev-{i}", SE, p, e, **kw)


def graph_for(p: GraphFact, evidence: list[GraphFact], **link_kw) -> list[GraphFact]:
    return [p, *evidence, *(link(i, p, e, **link_kw) for i, e in enumerate(evidence, 1))]


def two_sessions() -> list[GraphFact]:
    return [observation("obs-1", session="session-1"), observation("obs-2", session="session-2")]


def confirmed(evidence: list[GraphFact], **link_kw) -> tuple[GraphFact, list[GraphFact]]:
    p = pattern()
    graph = graph_for(p, evidence, **link_kw)
    reviewed = apply_review(p, reviewer=CLINICIAN, decision=ReviewStatus.CONFIRMED, at=T1, graph=graph)
    return reviewed, [reviewed if f.fact_id == p.fact_id else f for f in graph]


def eligibility(p: GraphFact, graph) -> set:
    return set(check_pattern_eligibility(p, graph, PROMPT))


class ReviewRequirementTests(unittest.TestCase):
    def test_unreviewed_pattern_ineligible(self) -> None:
        p = pattern()
        self.assertEqual(eligibility(p, graph_for(p, two_sessions())), {ExclusionReason.PATTERN_UNREVIEWED})

    def test_confirmed_with_longitudinal_evidence_eligible(self) -> None:
        p, graph = confirmed(two_sessions())
        self.assertEqual(eligibility(p, graph), set())
        self.assertEqual(p.review.evidence_ids, ("obs-1", "obs-2"))
        ctx = build_graph_context(graph, grant=PROMPT)
        self.assertEqual({f.fact_id for f in ctx.facts},
                         {"node:pattern-1", "node:obs-1", "node:obs-2", "edge:ev-1", "edge:ev-2"})

    def test_rejected_pattern(self) -> None:
        p = pattern()
        graph = graph_for(p, two_sessions())
        rejected = apply_review(p, reviewer=CLINICIAN, decision=ReviewStatus.REJECTED, at=T1, graph=graph)
        self.assertIn(ExclusionReason.REVIEW_REJECTED, eligibility(rejected, graph))

    def test_pattern_content_change_requires_new_review(self) -> None:
        p, graph = confirmed(two_sessions())
        changed = GraphFact(dataclasses.replace(p.element, label="Broader claim"))
        self.assertIn(ExclusionReason.PATTERN_REVIEW_STALE, eligibility(changed, graph))

    def test_unreviewed_pattern_visible_to_clinician(self) -> None:
        p = pattern()
        self.assertTrue(evaluate_for_context(p, grant=VIEW, graph=graph_for(p, two_sessions())))


class EvidenceCountTests(unittest.TestCase):
    def test_one_fact_insufficient(self) -> None:
        p, graph = confirmed([observation("obs-1")])
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(p, graph))

    def test_same_session_insufficient(self) -> None:
        p, graph = confirmed([observation("obs-1", session="session-1"), observation("obs-2", session="session-1")])
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(p, graph))

    def test_sessions_counted_from_own_session_not_provenance(self) -> None:
        spanning = [observation("obs-1", session="session-1", provenance=(note_ref("session-1"), note_ref("session-2"))),
                    observation("obs-2", session="session-1", provenance=(note_ref("session-3"),))]
        p, graph = confirmed(spanning)
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(p, graph))

    def test_sessionless_evidence_does_not_count_as_session(self) -> None:
        p, graph = confirmed([observation("obs-1", session="session-1"), observation("obs-2", session=None)])
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(p, graph))


class EvidenceRevalidationTests(unittest.TestCase):
    """Each piece of evidence is re-checked independently, whatever the caller passes."""

    def assert_rejected_evidence(self, bad: GraphFact) -> None:
        p, graph = confirmed([observation("obs-1", session="session-1"), bad])
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(p, graph))

    def test_private_evidence(self) -> None:
        self.assert_rejected_evidence(observation("obs-2", session="session-2", provenance=(note_ref("session-2", private=True),)))

    def test_unreviewed_ai_evidence(self) -> None:
        self.assert_rejected_evidence(ai_fact("obs-2", session="session-2"))

    def test_rejected_evidence(self) -> None:
        bad = apply_review(observation("obs-2", session="session-2"), reviewer=CLINICIAN,
                           decision=ReviewStatus.REJECTED, at=T1)
        self.assert_rejected_evidence(bad)

    def test_unattributed_evidence(self) -> None:
        self.assert_rejected_evidence(observation("obs-2", session="session-2", attribution=Attribution.UNKNOWN))

    def test_transcript_evidence(self) -> None:
        self.assert_rejected_evidence(ai_fact("obs-2", session="session-2", derivation=Derivation.TRANSCRIPT_DERIVED))

    def test_synthetic_evidence_in_production(self) -> None:
        bad = observation("obs-2", session="session-2", provenance=(fixture_ref(session="session-2"),),
                          synthetic=True, derivation=Derivation.STRUCTURED_IMPORT)
        p = pattern()
        graph = [p, observation("obs-1"), bad, link(1, p, observation("obs-1")), link(2, p, bad)]
        reviewed = apply_review(p, reviewer=CLINICIAN, decision=ReviewStatus.CONFIRMED, at=T1, graph=graph)
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(reviewed, [reviewed, *graph[1:]]))

    def test_unreviewed_ai_evidence_cannot_establish_reviewed_pattern(self) -> None:
        p, graph = confirmed([ai_fact("ai-1", session="session-1"), ai_fact("ai-2", session="session-2")])
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(p, graph))
        self.assertNotIn("node:pattern-1", {f.fact_id for f in build_graph_context(graph, grant=PROMPT).facts})

    def test_confirmed_ai_evidence_counts(self) -> None:
        e1 = apply_review(ai_fact("ai-1", session="session-1"), reviewer=CLINICIAN, decision=ReviewStatus.CONFIRMED, at=T1)
        e2 = apply_review(ai_fact("ai-2", session="session-2"), reviewer=CLINICIAN, decision=ReviewStatus.CONFIRMED, at=T1)
        p, graph = confirmed([e1, e2])
        self.assertEqual(eligibility(p, graph), set())

    def test_evidence_from_other_scope_cannot_be_linked(self) -> None:
        foreign = observation("obs-2", session="session-2", scope=OTHER_THERAPIST)
        p = pattern()
        own = observation("obs-1")
        forged_link = link(2, p, observation("obs-2", session="session-2"))
        graph = [p, own, foreign, link(1, p, own), forged_link]
        self.assertEqual([f.node.node_id for f in linked_evidence(p, graph, PROMPT)], ["obs-1"])

    def test_superseded_evidence_does_not_count(self) -> None:
        old = observation("obs-2", session="session-2")
        newer = observation("obs-3", session="session-3", created_at=T1, updated_at=T1)
        p, graph = confirmed([observation("obs-1"), old])
        graph = [*graph, newer, edge("sup", RelationshipType.SUPERSEDES, newer, old)]
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(p, graph))


class LinkValidityTests(unittest.TestCase):
    def test_unlinked_evidence_is_ignored(self) -> None:
        p = pattern()
        graph = [p, *two_sessions()]  # no SUPPORTED_BY_EVIDENCE edges
        reviewed = apply_review(p, reviewer=CLINICIAN, decision=ReviewStatus.CONFIRMED, at=T1, graph=graph)
        self.assertEqual(reviewed.review.evidence_ids, ())
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(reviewed, [reviewed, *graph[1:]]))

    def test_private_link_is_ignored(self) -> None:
        p, graph = confirmed(two_sessions(), provenance=(note_ref(private=True),))
        self.assertEqual(p.review.evidence_ids, ())
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(p, graph))

    def test_link_with_wrong_endpoint_type_is_ignored(self) -> None:
        p = pattern()
        real = observation("obs-2", session="session-2")
        lying = link(2, p, ai_fact("obs-2", session="session-2"))  # claims ReportedExperience, node is Observation
        graph = [p, observation("obs-1"), real, link(1, p, observation("obs-1")), lying]
        self.assertEqual([f.node.node_id for f in linked_evidence(p, graph, PROMPT)], ["obs-1"])


class StalenessTests(unittest.TestCase):
    def test_evidence_added_after_review_requires_new_review(self) -> None:
        p, graph = confirmed(two_sessions())
        extra = observation("obs-3", session="session-3")
        graph = [*graph, extra, link(3, p, extra)]
        self.assertIn(ExclusionReason.PATTERN_REVIEW_STALE, eligibility(p, graph))
        self.assertNotIn("node:pattern-1", {f.fact_id for f in build_graph_context(graph, grant=PROMPT).facts})

    def test_evidence_changed_after_review_requires_new_review(self) -> None:
        p, graph = confirmed(two_sessions())
        graph = [GraphFact(dataclasses.replace(f.element, label="Edited later"))
                 if f.fact_id == "node:obs-2" else f for f in graph]
        self.assertIn(ExclusionReason.PATTERN_REVIEW_STALE, eligibility(p, graph))

    def test_evidence_removed_after_review_requires_new_review(self) -> None:
        p, graph = confirmed([*two_sessions(), observation("obs-3", session="session-3")])
        graph = [f for f in graph if f.fact_id != "edge:ev-3"]
        self.assertIn(ExclusionReason.PATTERN_REVIEW_STALE, eligibility(p, graph))

    def test_re_review_restores_eligibility(self) -> None:
        p, graph = confirmed(two_sessions())
        extra = observation("obs-3", session="session-3")
        graph = [*graph, extra, link(3, p, extra)]
        again = apply_review(p, reviewer=CLINICIAN, decision=ReviewStatus.CONFIRMED, at=T2, graph=graph)
        graph = [again if f.fact_id == p.fact_id else f for f in graph]
        self.assertEqual(eligibility(again, graph), set())
        self.assertEqual(again.review.evidence_ids, ("obs-1", "obs-2", "obs-3"))

    def test_unhashed_evidence_does_not_count(self) -> None:
        """D1: evidence whose source is unhashed cannot back a pattern (its change would be invisible)."""
        p, graph = confirmed([observation("obs-1", session="session-1"),
                              observation("obs-2", session="session-2", provenance=(note_ref("session-2", content_hash=None),))])
        self.assertIn(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE, eligibility(p, graph))

    def test_evidence_source_hash_change_requires_new_review(self) -> None:
        p, graph = confirmed(two_sessions())
        graph = [GraphFact(dataclasses.replace(f.element, provenance=(note_ref("session-2", content_hash="d" * 64),)))
                 if f.fact_id == "node:obs-2" else f for f in graph]
        self.assertIn(ExclusionReason.PATTERN_REVIEW_STALE, eligibility(p, graph))

    def test_pattern_review_cannot_precede_creation(self) -> None:
        p = pattern()
        with self.assertRaises(ValueError):
            apply_review(p, reviewer=CLINICIAN, decision=ReviewStatus.CONFIRMED,
                         at=p.element.created_at - (T2 - T1), graph=[p])

    def test_non_pattern_rejected_by_pattern_check(self) -> None:
        with self.assertRaises(ValueError):
            check_pattern_eligibility(observation(), [], PROMPT)

    def test_pattern_node_type_constant(self) -> None:
        self.assertIs(pattern().node_type, NodeType.PATTERN_HYPOTHESIS)


if __name__ == "__main__":
    unittest.main()
