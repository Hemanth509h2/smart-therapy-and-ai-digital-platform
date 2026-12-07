"""Unit tests for STAAD graph privacy, provenance, review and context-integrity policy."""

from __future__ import annotations

import dataclasses
import sys
import unittest
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph.models import (  # noqa: E402
    Attribution,
    ContextPurpose,
    Derivation,
    GraphEdge,
    GraphFact,
    ReviewStatus,
    SourceRef,
    SourceType,
)
from staad_graph.ontology import NodeType, RelationshipType  # noqa: E402
from staad_graph.policy import (  # noqa: E402
    POLICY_VERSION,
    ExclusionReason,
    PolicyViolation,
    build_graph_context,
    build_graph_context_with_audit,
    check_relationship_name,
    evaluate_for_context,
    evaluate_ingestion,
    require_ingestible,
    review_is_current,
)
from test_staad_graph_support import (  # noqa: E402
    apply_review,  # noqa: E402
    HASH_B,
    OTHER_CLIENT,
    OTHER_THERAPIST,
    SCOPE,
    T0,
    T1,
    T2,
    ai_fact,
    authority,
    client_anchor,
    concept,
    edge,
    note_ref,
    observation,
    report_ref,
)

P = ContextPurpose
AUTH = authority()
CLINICIAN = AUTH.clinician_reviewer(therapist_id="therapist-a")


def grant(purpose: ContextPurpose = P.AI_PROMPT, scope=SCOPE):
    return AUTH.context_grant(therapist_id=scope.therapist_id, client_id=scope.client_id, purpose=purpose)


INGEST = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1")


def reasons(decision) -> set:
    return set(decision.reasons)


def confirm(fact: GraphFact, at=T1, graph=()) -> GraphFact:
    return apply_review(fact, reviewer=CLINICIAN, decision=ReviewStatus.CONFIRMED, at=at, graph=graph)


class ScopeTests(unittest.TestCase):
    def test_own_scope_allowed(self) -> None:
        self.assertTrue(evaluate_ingestion(observation(), grant=INGEST))
        self.assertTrue(evaluate_for_context(observation(), grant=grant()))

    def test_cross_client_and_cross_therapist(self) -> None:
        for scope in (OTHER_CLIENT, OTHER_THERAPIST):
            self.assertIn(ExclusionReason.SCOPE_MISMATCH, reasons(evaluate_for_context(observation(), grant=grant(scope=scope))))
            other_ingest = AUTH.ingestion_grant(therapist_id=scope.therapist_id, client_id=scope.client_id)
            self.assertIn(ExclusionReason.SCOPE_MISMATCH, reasons(evaluate_ingestion(observation(), grant=other_ingest)))

    def test_knowledge_facts_readable_from_any_scope(self) -> None:
        self.assertTrue(evaluate_for_context(concept(), grant=grant(scope=OTHER_THERAPIST)))

    def test_build_drops_foreign_facts(self) -> None:
        ctx, audit = build_graph_context_with_audit([observation("obs-1"), observation("obs-2", scope=OTHER_THERAPIST)],
                                                    grant=grant())
        self.assertEqual([f.fact_id for f in ctx.facts], ["node:obs-1"])
        self.assertEqual(dict(audit.reason_counts), {"scope_mismatch": 1})
        self.assertEqual(ctx.policy_version, POLICY_VERSION)


class ProvenanceTests(unittest.TestCase):
    def test_missing_provenance_refused(self) -> None:
        fact = observation(provenance=())
        self.assertIn(ExclusionReason.MISSING_PROVENANCE, reasons(evaluate_ingestion(fact, grant=INGEST)))
        self.assertIn(ExclusionReason.MISSING_PROVENANCE, reasons(evaluate_for_context(fact, grant=grant())))
        with self.assertRaises(PolicyViolation):
            require_ingestible(fact, grant=INGEST)

    def test_edge_without_provenance(self) -> None:
        e = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept(), provenance=())
        graph = (observation(), concept())
        self.assertIn(ExclusionReason.MISSING_PROVENANCE, reasons(evaluate_for_context(e, grant=grant(), graph=graph)))
        self.assertIn(ExclusionReason.MISSING_PROVENANCE, reasons(evaluate_ingestion(e, grant=INGEST, graph=graph)))

    def test_valid_edge_with_endpoints(self) -> None:
        e = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept())
        graph = (observation(), concept())
        self.assertTrue(evaluate_for_context(e, grant=grant(), graph=graph))
        self.assertTrue(evaluate_ingestion(e, grant=INGEST, graph=graph))


class PrivateNoteTests(unittest.TestCase):
    def test_private_and_unknown_privacy_excluded_everywhere(self) -> None:
        for ref in (note_ref(private=True), note_ref(private=None),
                    note_ref(private=True, source_type=SourceType.PROGRESS_NOTE)):
            fact = observation(provenance=(ref,))
            self.assertIn(ExclusionReason.PRIVATE_NOTE, reasons(evaluate_ingestion(fact, grant=INGEST)))
            for purpose in P:
                if purpose is P.SAFETY_REVIEW:
                    continue
                self.assertIn(ExclusionReason.PRIVATE_NOTE, reasons(evaluate_for_context(fact, grant=grant(purpose))))

    def test_one_private_source_taints(self) -> None:
        fact = observation(provenance=(note_ref(), note_ref("session-2", private=True)))
        self.assertIn(ExclusionReason.PRIVATE_NOTE, reasons(evaluate_for_context(fact, grant=grant())))

    def test_private_edge_excluded(self) -> None:
        e = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept(), provenance=(note_ref(private=True),))
        self.assertIn(ExclusionReason.PRIVATE_NOTE, reasons(evaluate_for_context(e, grant=grant())))


class TranscriptTests(unittest.TestCase):
    def test_transcript_sources_excluded(self) -> None:
        for source_type in (SourceType.TRANSCRIPT, SourceType.AI_INSIGHT):
            ref = SourceRef(source_type=source_type, source_id="t-1", session_id="session-1", content_hash=HASH_B)
            fact = ai_fact(provenance=(ref,), derivation=Derivation.AI_EXTRACTED)
            self.assertIn(ExclusionReason.TRANSCRIPT_DERIVED, reasons(evaluate_ingestion(fact, grant=INGEST)))
            self.assertIn(ExclusionReason.TRANSCRIPT_DERIVED, reasons(evaluate_for_context(fact, grant=grant())))

    def test_transcript_derivation_excluded(self) -> None:
        fact = ai_fact(derivation=Derivation.TRANSCRIPT_DERIVED)
        self.assertIn(ExclusionReason.TRANSCRIPT_DERIVED, reasons(evaluate_for_context(fact, grant=grant())))


class RelationshipNameTests(unittest.TestCase):
    def test_causal_and_unknown(self) -> None:
        for name in ("CAUSES", "leads_to", "AFFECTS_FUNCTION", "REDUCES_SYMPTOM", "contributes_to"):
            self.assertEqual(check_relationship_name(name).reasons, (ExclusionReason.CAUSAL_RELATIONSHIP,))
        self.assertEqual(check_relationship_name("FRIENDS_WITH").reasons, (ExclusionReason.UNSUPPORTED_RELATIONSHIP,))
        for rel in RelationshipType:
            self.assertTrue(check_relationship_name(rel.value), rel)


class ReviewTests(unittest.TestCase):
    def test_no_fact_arrives_reviewed(self) -> None:
        self.assertTrue(evaluate_ingestion(ai_fact(), grant=INGEST))
        self.assertIn(ExclusionReason.REVIEW_PRESET, reasons(evaluate_ingestion(confirm(ai_fact()), grant=INGEST)))
        self.assertIn(ExclusionReason.REVIEW_PRESET, reasons(evaluate_ingestion(confirm(observation()), grant=INGEST)))

    def test_unreviewed_ai_excluded_from_prompt_and_shared(self) -> None:
        for purpose in (P.AI_PROMPT, P.SHARED_SUMMARY):
            self.assertIn(ExclusionReason.UNREVIEWED_AI, reasons(evaluate_for_context(ai_fact(), grant=grant(purpose))))

    def test_unreviewed_ai_visible_in_clinician_review_queue(self) -> None:
        self.assertTrue(evaluate_for_context(ai_fact(), grant=grant(P.CLINICIAN_VIEW)))

    def test_system_generated_attribution_needs_review(self) -> None:
        fact = ai_fact(attribution=Attribution.SYSTEM_GENERATED)
        self.assertIn(ExclusionReason.UNREVIEWED_AI, reasons(evaluate_for_context(fact, grant=grant())))

    def test_confirmed_ai_fact_allowed(self) -> None:
        reviewed = confirm(ai_fact())
        self.assertTrue(review_is_current(reviewed))
        self.assertEqual(reviewed.review.reviewer_id, "therapist-a")
        self.assertTrue(evaluate_for_context(reviewed, grant=grant()))

    def test_rejected_excluded_everywhere(self) -> None:
        rejected = apply_review(ai_fact(), reviewer=CLINICIAN, decision=ReviewStatus.REJECTED, at=T1)
        for purpose in (P.AI_PROMPT, P.CLINICIAN_VIEW):
            self.assertIn(ExclusionReason.REVIEW_REJECTED, reasons(evaluate_for_context(rejected, grant=grant(purpose))))

    def test_source_hash_change_invalidates_review(self) -> None:
        reviewed = confirm(ai_fact())
        changed = GraphFact(dataclasses.replace(reviewed.element, provenance=(report_ref(content_hash=HASH_B),)))
        self.assertFalse(review_is_current(changed))
        self.assertIn(ExclusionReason.REVIEW_STALE, reasons(evaluate_for_context(changed, grant=grant())))

    def test_content_change_invalidates_review(self) -> None:
        reviewed = confirm(ai_fact())
        changed = GraphFact(dataclasses.replace(reviewed.element, label="Reports something else"))
        self.assertIn(ExclusionReason.REVIEW_STALE, reasons(evaluate_for_context(changed, grant=grant())))

    def test_editing_a_report_does_not_approve_and_invalidates_review(self) -> None:
        edited = ai_fact(provenance=(report_ref(edited=True),))
        self.assertIn(ExclusionReason.UNREVIEWED_AI, reasons(evaluate_for_context(edited, grant=grant())))
        reviewed = confirm(ai_fact())
        after_edit = GraphFact(dataclasses.replace(
            reviewed.element, provenance=(report_ref(edited=True, content_hash=HASH_B),)))
        self.assertIn(ExclusionReason.REVIEW_STALE, reasons(evaluate_for_context(after_edit, grant=grant())))

    def test_review_records_fingerprint(self) -> None:
        reviewed = confirm(ai_fact(), at=T2)
        self.assertEqual(reviewed.review.fact_fingerprint, ai_fact().fingerprint())
        self.assertEqual(reviewed.element.updated_at, T2)

    def test_unattributed_excluded_from_prompt(self) -> None:
        unattributed = observation(attribution=Attribution.UNKNOWN)
        self.assertIn(ExclusionReason.UNATTRIBUTED, reasons(evaluate_for_context(unattributed, grant=grant())))
        self.assertTrue(evaluate_for_context(unattributed, grant=grant(P.CLINICIAN_VIEW)))

    def test_clinician_entered_needs_no_review(self) -> None:
        self.assertTrue(evaluate_for_context(observation(), grant=grant()))

    def test_review_decision_must_be_terminal(self) -> None:
        with self.assertRaises(ValueError):
            apply_review(ai_fact(), reviewer=CLINICIAN, decision=ReviewStatus.UNREVIEWED, at=T1)

    def test_review_before_creation_refused(self) -> None:
        """D8 through the review API."""
        with self.assertRaises(ValueError):
            apply_review(ai_fact(), reviewer=CLINICIAN, decision=ReviewStatus.CONFIRMED, at=T0 - timedelta(days=1))


class HashStalenessTests(unittest.TestCase):
    """D1: a missing hash can never keep a review valid."""

    def test_cannot_confirm_fact_with_unhashed_source(self) -> None:
        unhashed = observation(provenance=(note_ref(content_hash=None),))
        with self.assertRaises(ValueError):
            confirm(unhashed)
        rejected = apply_review(unhashed, reviewer=CLINICIAN, decision=ReviewStatus.REJECTED, at=T1)
        self.assertIs(rejected.review_status, ReviewStatus.REJECTED)

    def test_hash_removed_after_review_is_stale(self) -> None:
        reviewed = confirm(observation())
        stripped = GraphFact(dataclasses.replace(reviewed.element, provenance=(note_ref(content_hash=None),)))
        self.assertFalse(review_is_current(stripped))

    def test_changed_hash_is_stale_for_ai_fact(self) -> None:
        reviewed = confirm(ai_fact())
        changed = GraphFact(dataclasses.replace(reviewed.element, provenance=(report_ref(content_hash=HASH_B),)))
        self.assertIn(ExclusionReason.REVIEW_STALE, reasons(evaluate_for_context(changed, grant=grant())))

    def test_unchanged_hashed_review_current(self) -> None:
        self.assertTrue(review_is_current(confirm(ai_fact())))


class SupersessionTests(unittest.TestCase):
    def goals(self):
        old = observation("goal-old", node_type=NodeType.GOAL, label="Old goal")
        new = observation("goal-new", node_type=NodeType.GOAL, label="New goal", created_at=T1, updated_at=T1)
        return old, new

    def ids(self, facts, purpose=P.AI_PROMPT):
        return {f.fact_id for f in build_graph_context(facts, grant=grant(purpose)).facts}

    def test_private_newer_fact_does_not_supersede(self) -> None:
        old, _ = self.goals()
        newer = observation("goal-new", node_type=NodeType.GOAL, label="New goal", created_at=T1, updated_at=T1,
                            provenance=(note_ref(private=True),))
        self.assertIn("node:goal-old", self.ids([old, newer, edge("sup", RelationshipType.SUPERSEDES, newer, old)]))

    def test_rejected_newer_fact_does_not_supersede(self) -> None:
        old, newer = self.goals()
        rejected = apply_review(newer, reviewer=CLINICIAN, decision=ReviewStatus.REJECTED, at=T1)
        self.assertIn("node:goal-old", self.ids([old, rejected, edge("sup", RelationshipType.SUPERSEDES, rejected, old)]))

    def test_unreviewed_ai_newer_fact_does_not_supersede_in_prompt(self) -> None:
        old = observation("obs-old", label="Old")
        newer = ai_fact("obs-new", node_type=NodeType.OBSERVATION, label="New", created_at=T1, updated_at=T1)
        facts = [old, newer, edge("sup", RelationshipType.SUPERSEDES, newer, old)]
        self.assertIn("node:obs-old", self.ids(facts))
        confirmed = confirm(newer, at=T1)
        facts = [old, confirmed, edge("sup", RelationshipType.SUPERSEDES, confirmed, old)]
        self.assertEqual(self.ids(facts), {"node:obs-new"})

    def test_superseded_newer_fact_still_supersedes_its_predecessor(self) -> None:
        old, mid = self.goals()
        newest = observation("goal-newest", node_type=NodeType.GOAL, label="Newest", created_at=T2, updated_at=T2)
        facts = [old, mid, newest, edge("s1", RelationshipType.SUPERSEDES, mid, old),
                 edge("s2", RelationshipType.SUPERSEDES, newest, mid)]
        self.assertEqual(self.ids(facts), {"node:goal-newest"})

    def test_identical_timestamps_do_not_supersede(self) -> None:
        a = observation("goal-a", node_type=NodeType.GOAL, label="A")
        b = observation("goal-b", node_type=NodeType.GOAL, label="B")
        ctx, audit = build_graph_context_with_audit([a, b, edge("sup", RelationshipType.SUPERSEDES, b, a)],
                                                    grant=grant())
        self.assertEqual({f.fact_id for f in ctx.facts}, {"node:goal-a", "node:goal-b"})
        self.assertEqual(audit.reason_counts.get("invalid_edge"), 1)

    def test_superseded_fact_excluded(self) -> None:
        old, new = self.goals()
        link = edge("sup", RelationshipType.SUPERSEDES, new, old)
        ctx, audit = build_graph_context_with_audit([old, new, link], grant=grant())
        self.assertEqual({f.fact_id for f in ctx.facts}, {"node:goal-new"})
        self.assertEqual(audit.reason_counts["superseded"], 1)

    def test_backdated_supersession_ignored(self) -> None:
        old, new = self.goals()
        backwards = edge("sup", RelationshipType.SUPERSEDES, old, new)
        ids = {f.fact_id for f in build_graph_context([old, new, backwards], grant=grant()).facts}
        self.assertEqual(ids, {"node:goal-old", "node:goal-new"})  # the invalid edge itself is withheld

    def test_unreviewed_ai_supersession_ignored(self) -> None:
        old, new = self.goals()
        ai_link = edge("sup", RelationshipType.SUPERSEDES, new, old, provenance=(report_ref(),),
                       attribution=Attribution.SYSTEM_GENERATED, derivation=Derivation.AI_INFERRED)
        ids = {f.fact_id for f in build_graph_context([old, new, ai_link], grant=grant()).facts}
        self.assertIn("node:goal-old", ids)

    def test_private_supersession_ignored(self) -> None:
        old, new = self.goals()
        link = edge("sup", RelationshipType.SUPERSEDES, new, old, provenance=(note_ref(private=True),))
        ids = {f.fact_id for f in build_graph_context([old, new, link], grant=grant()).facts}
        self.assertIn("node:goal-old", ids)


class ContextIntegrityTests(unittest.TestCase):
    def test_edge_endpoint_type_mismatch_rejected(self) -> None:
        good = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept())
        lying = GraphEdge(**{**{f.name: getattr(good.edge, f.name) for f in dataclasses.fields(GraphEdge)},
                             "target_id": "obs-2", "target_type": NodeType.SYMPTOM})
        other = observation("obs-2", label="Not a symptom")
        _, audit = build_graph_context_with_audit([observation(), other, GraphFact(lying)], grant=grant())
        self.assertEqual(dict(audit.reason_counts), {"invalid_edge": 1})

    def test_edge_with_missing_endpoint(self) -> None:
        e = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept())
        _, audit = build_graph_context_with_audit([observation(), e], grant=grant())
        self.assertEqual(dict(audit.reason_counts), {"endpoint_missing": 1})

    def test_duplicates_raise(self) -> None:
        with self.assertRaises(ValueError):
            build_graph_context([observation(), observation()], grant=grant())

    def test_full_context(self) -> None:
        anchor = client_anchor()
        entry = SourceRef(source_type=SourceType.CLINICIAN_ENTRY, source_id="ce-1", content_hash=HASH_B)
        link = edge("e-dx", RelationshipType.HAS_DOCUMENTED_CONDITION, anchor, concept("cond", NodeType.CONDITION),
                    attribution=Attribution.CLINICIAN_ENTERED, provenance=(entry,))
        ctx = build_graph_context([anchor, concept("cond", NodeType.CONDITION), link, observation()],
                                  grant=grant())
        self.assertEqual(len(ctx.nodes), 3)
        self.assertEqual(len(ctx.edges), 1)
        self.assertFalse(ctx.synthetic)

    def test_empty(self) -> None:
        self.assertTrue(build_graph_context([], grant=grant()).is_empty)


if __name__ == "__main__":
    unittest.main()
