"""GraphStore contract tests (Phase 2B), run against InMemoryGraphStore.

``StoreContract`` is written against the ``GraphStore`` protocol only, so a
future PostgresGraphStore (Phase 2C) can reuse it by overriding ``make_store``.
"""

from __future__ import annotations

import dataclasses
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph.codec import StoreIntegrityError, dumps, fact_to_record, loads  # noqa: E402
from staad_graph.models import (  # noqa: E402
    Attribution,
    ContextPurpose,
    Derivation,
    GraphFact,
    GraphScope,
    ReviewStatus,
    SourceRef,
    SourceType,
)
from staad_graph.ontology import AccessClassification, NodeType, RelationshipType  # noqa: E402
from staad_graph.policy import (  # noqa: E402
    ExclusionReason,
    GraphView,
    build_graph_context,
    build_graph_context_with_audit,
    check_pattern_eligibility,
    evaluate_for_context,
    evaluate_ingestion,
)
from staad_graph.store import (  # noqa: E402
    GraphStore,
    InMemoryGraphStore,
    InMemorySourceRegistry,
    IngestRunInfo,
    KnowledgeBoundaryError,
    KnowledgeCuration,
    SourceOwner,
    SourceOwnershipError,
    StoreAuthorizationError,
    StoreValidationError,
)
from test_staad_graph_support import (  # noqa: E402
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
    fixture_ref,
    knowledge_ref,
    note_ref,
    observation,
    pattern,
    report_ref,
)

A = AccessClassification
R = RelationshipType
P = ContextPurpose
AUTH = authority()
RUN = IngestRunInfo("run-1", "clinician_entry", T1)
CURATION = KnowledgeCuration("curator-1", True, "manual de-identification review", T1)
PROFILE = SourceRef(source_type=SourceType.CLIENT_PROFILE, source_id="client-1", content_hash=HASH_B)
ENTERED = Attribution.CLINICIAN_ENTERED  # a client-profile source can only be clinician-entered (D6)


def scoped(fact: GraphFact, scope: GraphScope) -> GraphFact:
    return GraphFact(dataclasses.replace(fact.element, scope=scope))


def default_registry() -> InMemorySourceRegistry:
    owners = []
    for therapist, client in (("therapist-a", "client-1"), ("therapist-a", "client-2"), ("therapist-b", "client-1")):
        for s in ("session-1", "session-2", "session-3"):
            sid = s if (therapist, client) == ("therapist-a", "client-1") else f"{s}-{therapist}-{client}"
            owners.append(SourceOwner(SourceType.SESSION_RECORD, sid, therapist, client, sid))
    for s in ("session-1", "session-2", "session-3"):
        owners.append(SourceOwner(SourceType.THERAPIST_NOTE, f"note-{s}", "therapist-a", "client-1", s))
        owners.append(SourceOwner(SourceType.SESSION_REPORT, f"report-{s}", "therapist-a", "client-1", s))
    owners.append(SourceOwner(SourceType.CLIENT_PROFILE, "client-1", "therapist-a", "client-1"))
    return InMemorySourceRegistry(owners)


class StoreContract:
    """Behaviour every GraphStore implementation must satisfy."""

    def make_store(self) -> GraphStore:  # pragma: no cover - overridden
        raise NotImplementedError

    # -- helpers --------------------------------------------------------------

    def setUp(self) -> None:  # noqa: N802
        self.store = self.make_store()
        self.ingest = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1")
        self.view = AUTH.context_grant(therapist_id="therapist-a", client_id="client-1", purpose=P.CLINICIAN_VIEW)
        self.prompt = AUTH.context_grant(therapist_id="therapist-a", client_id="client-1", purpose=P.AI_PROMPT)
        self.deletion = AUTH.deletion_grant(reason="contract test")
        curator = AUTH.knowledge_curator(curator_id="curator-1")
        self.kingest = AUTH.knowledge_ingestion_grant(curator=curator)
        self.store.write_facts(self.kingest, [concept()], ingest_run=IngestRunInfo("run-k", "knowledge_curation", T0),
                               curation=CURATION)

    def ids(self, view: GraphView) -> set[str]:
        return {f.fact_id for f in view.facts}

    def write(self, facts, grant=None, run=RUN):
        return self.store.write_facts(grant or self.ingest, facts, ingest_run=run)

    # -- protocol -------------------------------------------------------------

    def test_implements_protocol(self) -> None:
        self.assertIsInstance(self.store, GraphStore)

    def test_raw_scope_is_never_accepted(self) -> None:
        with self.assertRaises(PermissionError):
            self.store.load_client_graph(SCOPE)  # type: ignore[arg-type]
        with self.assertRaises(PermissionError):
            self.store.write_facts(SCOPE, [observation()], ingest_run=RUN)  # type: ignore[arg-type]

    def test_grant_kinds_are_not_interchangeable(self) -> None:
        with self.assertRaises(StoreAuthorizationError):
            self.store.write_facts(self.view, [observation()], ingest_run=RUN)
        with self.assertRaises(StoreAuthorizationError):
            self.store.load_client_graph(self.deletion)
        with self.assertRaises(StoreAuthorizationError):
            self.store.purge_client(self.ingest, "client-1")
        with self.assertRaises(StoreAuthorizationError):
            self.store.delete_for_source(self.view, SourceType.THERAPIST_NOTE, "note-session-1")

    # -- isolation ------------------------------------------------------------

    def test_partitions_are_isolated_even_with_identical_node_ids(self) -> None:
        for scope in (SCOPE, OTHER_CLIENT, OTHER_THERAPIST):
            grant = AUTH.ingestion_grant(therapist_id=scope.therapist_id, client_id=scope.client_id)
            fact = scoped(observation(label=f"Observation for {scope.client_id}/{scope.therapist_id}",
                                      session=None, provenance=(fixture_ref(),), synthetic=True,
                                      derivation=Derivation.STRUCTURED_IMPORT), scope)
            test_auth = authority("test")
            self.store.write_facts(test_auth.ingestion_grant(therapist_id=scope.therapist_id,
                                                             client_id=scope.client_id), [fact], ingest_run=RUN)
            self.assertIsNotNone(grant)
        for scope in (SCOPE, OTHER_CLIENT, OTHER_THERAPIST):
            grant = authority("test").context_grant(therapist_id=scope.therapist_id, client_id=scope.client_id,
                                                    purpose=P.CLINICIAN_VIEW)
            nodes = [f for f in self.store.load_client_graph(grant).facts if f.is_node and f.scope is not None]
            self.assertEqual(len(nodes), 1)
            self.assertEqual(nodes[0].scope, scope)

    def test_cross_client_write_rejected(self) -> None:
        with self.assertRaises(StoreAuthorizationError):
            self.write([observation(scope=OTHER_CLIENT)])

    def test_cross_therapist_write_rejected(self) -> None:
        with self.assertRaises(StoreAuthorizationError):
            self.write([observation(scope=OTHER_THERAPIST)])

    def test_cross_scope_reads_see_nothing(self) -> None:
        self.write([observation()])
        for scope in (OTHER_CLIENT, OTHER_THERAPIST):
            grant = AUTH.context_grant(therapist_id=scope.therapist_id, client_id=scope.client_id,
                                       purpose=P.CLINICIAN_VIEW)
            self.assertEqual(self.ids(self.store.load_client_graph(grant)), set())

    # -- endpoints ------------------------------------------------------------

    def test_edge_to_missing_endpoint_rejected_atomically(self) -> None:
        dangling = edge("e-1", R.NOTES_SYMPTOM, observation(), concept("missing-concept"))
        with self.assertRaises(StoreValidationError):
            self.write([observation(), dangling])
        self.assertEqual(self.ids(self.store.load_client_graph(self.view)), set())

    def test_edge_endpoint_type_mismatch_rejected(self) -> None:
        self.write([observation()])
        lying = edge("e-1", R.NOTES_SYMPTOM, ai_fact("obs-1"), concept())  # claims ReportedExperience
        with self.assertRaises(StoreValidationError):
            self.write([lying])

    def test_edge_less_restricted_than_endpoint_rejected(self) -> None:
        restricted = observation("obs-r", access=A.RESTRICTED)
        with self.assertRaises(StoreValidationError):
            self.write([restricted, edge("e-r", R.NOTES_SYMPTOM, restricted, concept())])
        self.write([restricted, edge("e-r", R.NOTES_SYMPTOM, restricted, concept(), access=A.RESTRICTED)])

    def test_updating_node_cannot_strand_stored_edges(self) -> None:
        self.write([observation(), edge("e-1", R.NOTES_SYMPTOM, observation(), concept())])
        raised = observation(access=A.RESTRICTED)
        with self.assertRaises(StoreValidationError):
            self.write([raised])
        result = self.write([raised, edge("e-1", R.NOTES_SYMPTOM, raised, concept(), access=A.RESTRICTED)])
        self.assertEqual(set(result.updated), {"node:obs-1", "edge:e-1"})

    def test_updating_knowledge_node_cannot_strand_stored_edges(self) -> None:
        therapy = concept("therapy-1", NodeType.THERAPY_APPROACH)
        skill = concept("skill-1", NodeType.SKILL_DOMAIN)
        relation = edge(
            "knowledge-edge-1",
            R.HAS_SKILL_DOMAIN,
            therapy,
            skill,
        )

        self.store.write_facts(
            self.kingest,
            [therapy, skill, relation],
            ingest_run=IngestRunInfo("run-k-edge-1", "knowledge_curation", T0),
            curation=CURATION,
        )

        restricted_therapy = concept(
            "therapy-1",
            NodeType.THERAPY_APPROACH,
            access=A.RESTRICTED,
        )

        with self.assertRaises(StoreValidationError):
            self.store.write_facts(
                self.kingest,
                [restricted_therapy],
                ingest_run=IngestRunInfo("run-k-edge-2", "knowledge_curation", T1),
                curation=CURATION,
            )

    def test_knowledge_node_and_dependent_edge_can_be_updated_together(self) -> None:
        therapy = concept("therapy-1", NodeType.THERAPY_APPROACH)
        skill = concept("skill-1", NodeType.SKILL_DOMAIN)
        relation = edge(
            "knowledge-edge-1",
            R.HAS_SKILL_DOMAIN,
            therapy,
            skill,
        )

        self.store.write_facts(
            self.kingest,
            [therapy, skill, relation],
            ingest_run=IngestRunInfo("run-k-edge-3", "knowledge_curation", T0),
            curation=CURATION,
        )

        restricted_therapy = concept(
            "therapy-1",
            NodeType.THERAPY_APPROACH,
            access=A.RESTRICTED,
        )
        restricted_relation = edge(
            "knowledge-edge-1",
            R.HAS_SKILL_DOMAIN,
            restricted_therapy,
            skill,
            access=A.RESTRICTED,
        )

        result = self.store.write_facts(
            self.kingest,
            [restricted_therapy, restricted_relation],
            ingest_run=IngestRunInfo("run-k-edge-4", "knowledge_curation", T1),
            curation=CURATION,
        )

        self.assertEqual(
            set(result.updated),
            {"node:therapy-1", "edge:knowledge-edge-1"},
        )

    def test_update_cannot_change_identity(self) -> None:
        self.write([observation()])
        with self.assertRaises(StoreValidationError):
            self.write([observation(node_type=NodeType.GOAL)])
        with self.assertRaises(StoreValidationError):
            self.write([observation(created_at=T1, updated_at=T1)])

    def test_unchanged_rewrite_is_idempotent(self) -> None:
        self.write([observation()])
        self.assertEqual(self.write([observation()]).unchanged, ("node:obs-1",))

    def test_reviews_cannot_be_written_with_facts(self) -> None:
        reviewed = AUTH.review(observation(), reviewer=AUTH.clinician_reviewer(therapist_id="therapist-a"),
                               decision=ReviewStatus.CONFIRMED)
        with self.assertRaises(StoreValidationError):
            self.write([reviewed])

    # -- closure completeness ---------------------------------------------------

    def goals(self):
        old = observation("goal-old", node_type=NodeType.GOAL, label="Attend one group session")
        new = observation("goal-new", node_type=NodeType.GOAL, label="Attend two group sessions",
                          created_at=T1, updated_at=T1)
        return old, new, edge("sup", R.SUPERSEDES, new, old)

    def test_supersession_closure_from_either_side(self) -> None:
        old, new, sup = self.goals()
        self.write([old, new, sup])
        only_old = self.store.load_client_graph(self.view, limit=1, since=None,
                                                node_types=frozenset({NodeType.GOAL}))
        self.assertEqual(self.ids(only_old), {"node:goal-old", "node:goal-new", "edge:sup"})
        session_filter = self.store.load_client_graph(self.view, session_ids=["session-2"])
        self.assertEqual(self.ids(session_filter), set())  # both goals are session-1 facts

    def test_supersession_closure_prevents_fail_open(self) -> None:
        old, new, sup = self.goals()
        self.write([old, new, sup])
        view = self.store.load_client_graph(self.view, node_types=frozenset({NodeType.GOAL}), limit=1)
        ctx = build_graph_context(view, grant=self.prompt)
        self.assertEqual({f.fact_id for f in ctx.facts}, {"node:goal-new"})

    def test_pattern_evidence_closure(self) -> None:
        p = pattern()
        e1, e2 = observation("obs-1", session="session-1"), observation("obs-2", session="session-2")
        links = [edge("ev-1", R.SUPPORTED_BY_EVIDENCE, p, e1), edge("ev-2", R.SUPPORTED_BY_EVIDENCE, p, e2)]
        self.write([p, e1, e2, *links])
        confirmed = AUTH.review(p, reviewer=AUTH.clinician_reviewer(therapist_id="therapist-a"),
                                decision=ReviewStatus.CONFIRMED, graph=[p, e1, e2, *links])
        self.store.record_review(self.ingest, confirmed)
        view = self.store.load_client_graph(self.view, node_types=frozenset({NodeType.PATTERN_HYPOTHESIS}))
        self.assertEqual(self.ids(view), {"node:pattern-1", "node:obs-1", "node:obs-2", "edge:ev-1", "edge:ev-2"})
        loaded = view.nodes["pattern-1"]
        self.assertEqual(check_pattern_eligibility(loaded, view, self.prompt), ())

    def test_knowledge_endpoints_included(self) -> None:
        self.write([observation(), edge("e-1", R.NOTES_SYMPTOM, observation(), concept())])
        self.assertIn("node:sym-avoid", self.ids(self.store.load_client_graph(self.view)))

    def test_neighbourhood(self) -> None:
        anchor = client_anchor()
        o1, o2 = observation("obs-1"), observation("obs-2", session="session-2")
        g = observation("goal-1", node_type=NodeType.GOAL, label="Speak once in group")
        facts = [anchor, o1, o2, g, edge("hg", R.HAS_GOAL, anchor, g),
                 edge("m1", R.MAY_BE_ASSOCIATED_WITH, o1, o2)]
        self.write(facts)
        near = self.store.neighbourhood(self.view, ["client-1"], depth=1)
        self.assertEqual(self.ids(near), {"node:client-1", "node:goal-1", "edge:hg"})
        with self.assertRaises(StoreValidationError):
            self.store.neighbourhood(self.view, ["not-here"])

    # -- reviews and fingerprints ----------------------------------------------

    def test_review_history_is_append_only_and_latest_wins(self) -> None:
        fact = ai_fact()
        self.write([fact])
        reviewer = AUTH.clinician_reviewer(therapist_id="therapist-a")
        rejected = AUTH.review(fact, reviewer=reviewer, decision=ReviewStatus.REJECTED)
        self.store.record_review(self.ingest, rejected)
        later = authority(clock=lambda: T2.replace(year=2026, month=4, day=2))
        confirmed = later.review(fact, reviewer=later.clinician_reviewer(therapist_id="therapist-a"),
                                 decision=ReviewStatus.CONFIRMED)
        self.store.record_review(self.ingest, confirmed)
        history = self.store.review_history(self.ingest, "node:ai-1")
        self.assertEqual([r.decision for r in history], [ReviewStatus.REJECTED, ReviewStatus.CONFIRMED])
        loaded = self.store.load_client_graph(self.view).nodes["ai-1"]
        self.assertIs(loaded.review_status, ReviewStatus.CONFIRMED)

    def test_review_of_outdated_version_refused(self) -> None:
        self.write([ai_fact()])
        reviewed = AUTH.review(ai_fact(), reviewer=AUTH.clinician_reviewer(therapist_id="therapist-a"),
                               decision=ReviewStatus.CONFIRMED)
        self.write([ai_fact(label="Reports worry about being judged")])
        with self.assertRaises(StoreIntegrityError):
            self.store.record_review(self.ingest, reviewed)

    def test_content_update_makes_stored_review_stale(self) -> None:
        self.write([ai_fact()])
        reviewed = AUTH.review(ai_fact(), reviewer=AUTH.clinician_reviewer(therapist_id="therapist-a"),
                               decision=ReviewStatus.CONFIRMED)
        self.store.record_review(self.ingest, reviewed)
        self.write([ai_fact(provenance=(report_ref(content_hash=HASH_B),))])
        loaded = self.store.load_client_graph(self.view).nodes["ai-1"]
        self.assertIn(ExclusionReason.REVIEW_STALE,
                      evaluate_for_context(loaded, grant=self.prompt).reasons)

    def test_review_requires_stored_fact_in_scope(self) -> None:
        reviewed = AUTH.review(ai_fact(), reviewer=AUTH.clinician_reviewer(therapist_id="therapist-a"),
                               decision=ReviewStatus.CONFIRMED)
        with self.assertRaises(StoreValidationError):
            self.store.record_review(self.ingest, reviewed)
        other = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-2")
        self.write([ai_fact()])
        with self.assertRaises(StoreAuthorizationError):
            self.store.record_review(other, reviewed)

    # -- source ownership -----------------------------------------------------

    def test_unknown_source_rejected(self) -> None:
        with self.assertRaises(SourceOwnershipError):
            self.write([observation(provenance=(SourceRef(source_type=SourceType.THERAPIST_NOTE, source_id="ghost",
                                                          session_id="session-1", is_private=False),))])

    def test_source_owned_by_another_scope_rejected(self) -> None:
        registry = default_registry()
        registry.register(SourceOwner(SourceType.THERAPIST_NOTE, "note-b", "therapist-b", "client-1", None))
        registry.register(SourceOwner(SourceType.THERAPIST_NOTE, "note-c2", "therapist-a", "client-2", None))
        store = InMemoryGraphStore(registry)
        for source_id in ("note-b", "note-c2"):
            ref = SourceRef(source_type=SourceType.THERAPIST_NOTE, source_id=source_id, is_private=False)
            with self.assertRaises(SourceOwnershipError, msg=source_id):
                store.write_facts(self.ingest, [observation(session=None, provenance=(ref,))], ingest_run=RUN)

    def test_source_from_a_different_session_rejected(self) -> None:
        ref = SourceRef(source_type=SourceType.THERAPIST_NOTE, source_id="note-session-1", session_id="session-2",
                        is_private=False)
        with self.assertRaises(SourceOwnershipError):
            self.write([observation(session="session-2", provenance=(ref,))])

    def test_fact_session_must_belong_to_scope(self) -> None:
        with self.assertRaises(SourceOwnershipError):
            self.write([observation(session="session-1-therapist-b-client-1",
                                    provenance=(PROFILE,), attribution=ENTERED,
                                    derivation=Derivation.CLINICIAN_ENTRY)])

    def test_synthetic_only_in_test_environment(self) -> None:
        synthetic = observation(session=None, provenance=(fixture_ref(),), synthetic=True,
                                derivation=Derivation.STRUCTURED_IMPORT)
        with self.assertRaises(StoreValidationError):
            self.write([synthetic])
        test_grant = authority("test").ingestion_grant(therapist_id="therapist-a", client_id="client-1")
        self.assertEqual(self.store.write_facts(test_grant, [synthetic], ingest_run=RUN).created, ("node:obs-1",))

    def test_never_stored_sources(self) -> None:
        cases = [
            SourceRef(source_type=SourceType.TRANSCRIPT, source_id="t-1", session_id="session-1", content_hash=HASH_B),
            SourceRef(source_type=SourceType.IN_CALL_NOTE, source_id="icn-1", session_id="session-1"),
            note_ref(private=True),
            note_ref(private=None),
        ]
        for ref in cases:
            fact = ai_fact(provenance=(ref,)) if ref.source_type is SourceType.TRANSCRIPT else \
                observation(provenance=(ref,))
            with self.assertRaises(StoreValidationError, msg=ref.source_type):
                self.write([fact])

    # -- deletion -------------------------------------------------------------

    def test_source_deletion_removes_sole_cited_facts_and_cascades(self) -> None:
        o = observation()
        self.write([o, edge("e-1", R.NOTES_SYMPTOM, o, concept(),
                            provenance=(PROFILE,), attribution=ENTERED)])
        self.store.record_review(self.ingest, AUTH.review(o, reviewer=AUTH.clinician_reviewer(therapist_id="therapist-a"),
                                                          decision=ReviewStatus.REJECTED))
        removed = self.store.delete_for_source(self.deletion, SourceType.THERAPIST_NOTE, "note-session-1")
        self.assertEqual(removed, 2)  # the observation and the edge that depended on it
        self.assertEqual(self.ids(self.store.load_client_graph(self.view)), set())
        self.assertEqual(self.store.review_history(self.ingest, "node:obs-1"), ())

    def test_source_deletion_rewrites_facts_with_other_sources(self) -> None:
        both = observation(provenance=(note_ref("session-1"), PROFILE), attribution=ENTERED)
        self.write([both])
        self.store.record_review(self.ingest, AUTH.review(both, reviewer=AUTH.clinician_reviewer(
            therapist_id="therapist-a"), decision=ReviewStatus.CONFIRMED))
        self.assertEqual(self.store.delete_for_source(self.deletion, SourceType.THERAPIST_NOTE, "note-session-1"), 0)
        kept = self.store.load_client_graph(self.view).nodes["obs-1"]
        self.assertEqual([r.source_type for r in kept.provenance], [SourceType.CLIENT_PROFILE])
        self.assertFalse(kept.review.fact_fingerprint == kept.fingerprint())  # earlier review is now stale

    def test_session_deletion_cascades_session_bound_facts(self) -> None:
        bound = observation(provenance=(PROFILE,), attribution=ENTERED)
        free = observation("obs-free", session=None,
                           provenance=(PROFILE,), attribution=ENTERED)
        self.write([bound, free])
        self.assertEqual(self.store.delete_for_source(self.deletion, SourceType.SESSION_RECORD, "session-1"), 1)
        self.assertEqual(self.ids(self.store.load_client_graph(self.view)), {"node:obs-free"})

    def test_knowledge_deletion_restricted_and_atomic(self) -> None:
        self.write([observation(), edge("e-1", R.NOTES_SYMPTOM, observation(), concept(),
                                        provenance=(PROFILE,), attribution=ENTERED)])
        with self.assertRaises(StoreIntegrityError):
            self.store.delete_for_source(self.deletion, SourceType.KNOWLEDGE_DOCUMENT, "kb-1")
        self.assertEqual(len(self.store.load_knowledge(self.view)), 1)
        self.assertIn("edge:e-1", self.ids(self.store.load_client_graph(self.view)))

    def test_purge_client_covers_all_therapists(self) -> None:
        self.write([observation()])
        b_grant = authority("test").ingestion_grant(therapist_id="therapist-b", client_id="client-1")
        self.store.write_facts(b_grant, [scoped(observation(session=None, provenance=(fixture_ref(),), synthetic=True,
                                                            derivation=Derivation.STRUCTURED_IMPORT),
                                                OTHER_THERAPIST)], ingest_run=RUN)
        self.assertEqual(self.store.purge_client(self.deletion, "client-1"), 2)
        self.assertEqual(self.ids(self.store.load_client_graph(self.view)), set())

    def test_purge_therapist_covers_all_clients_and_nothing_else(self) -> None:
        self.write([observation()])
        c2 = authority("test").ingestion_grant(therapist_id="therapist-a", client_id="client-2")
        self.store.write_facts(c2, [scoped(observation(session=None, provenance=(fixture_ref(),), synthetic=True,
                                                       derivation=Derivation.STRUCTURED_IMPORT), OTHER_CLIENT)],
                               ingest_run=RUN)
        b = authority("test").ingestion_grant(therapist_id="therapist-b", client_id="client-1")
        self.store.write_facts(b, [scoped(observation(session=None, provenance=(fixture_ref(),), synthetic=True,
                                                      derivation=Derivation.STRUCTURED_IMPORT), OTHER_THERAPIST)],
                               ingest_run=RUN)
        self.assertEqual(self.store.purge_therapist(self.deletion, "therapist-a"), 2)
        b_view = authority("test").context_grant(therapist_id="therapist-b", client_id="client-1",
                                                 purpose=P.CLINICIAN_VIEW)
        self.assertEqual(len(self.store.load_client_graph(b_view).facts), 1)
        self.assertEqual(len(self.store.load_knowledge(self.view)), 1)  # shared knowledge untouched

    # -- shared knowledge boundary ----------------------------------------------

    def test_knowledge_requires_curation(self) -> None:
        with self.assertRaises(KnowledgeBoundaryError):
            self.store.write_facts(self.kingest, [concept("sym-2", label="Worry")], ingest_run=RUN)
        with self.assertRaises(ValueError):
            KnowledgeCuration("curator-1", False, "none", T1)
        with self.assertRaises(StoreValidationError):
            self.store.write_facts(self.ingest, [observation()], ingest_run=RUN, curation=CURATION)

    def test_client_text_never_copied_into_knowledge(self) -> None:
        self.write([observation(label="Avoided speaking during the Tuesday group")])
        copied = concept("sym-copy", label="avoided  speaking during the TUESDAY group")
        with self.assertRaises(KnowledgeBoundaryError):
            self.store.write_facts(self.kingest, [copied], ingest_run=RUN, curation=CURATION)
        copied_in_props = concept("sym-copy2", label="Group avoidance",
                                  properties={"example": "Avoided speaking during the Tuesday group"})
        with self.assertRaises(KnowledgeBoundaryError):
            self.store.write_facts(self.kingest, [copied_in_props], ingest_run=RUN, curation=CURATION)

    def test_client_grant_cannot_write_knowledge_and_curations_logged(self) -> None:
        with self.assertRaises(StoreAuthorizationError):
            self.write([concept("sym-2", label="Worry")])
        self.assertEqual(self.store.curation_log(self.view)[0]["curator_id"], "curator-1")

    # -- audit, immutability, determinism -------------------------------------

    def test_access_log_counts_only(self) -> None:
        self.write([observation()])
        _, audit = build_graph_context_with_audit(self.store.load_client_graph(self.prompt), grant=self.prompt)
        self.store.log_access(self.prompt, audit)
        entry = self.store.access_log(self.prompt)[0]
        self.assertEqual((entry.facts_included, entry.facts_withheld, entry.purpose), (1, 0, "ai_prompt"))
        self.assertFalse(any(isinstance(v, (list, dict)) for v in dataclasses.asdict(entry).values()))
        with self.assertRaises(StoreAuthorizationError):
            self.store.log_access(self.ingest, audit)

    def test_loaded_facts_are_fresh_and_immutable(self) -> None:
        self.write([observation(properties={"tags": ["a"]})])
        first = self.store.load_client_graph(self.view).nodes["obs-1"]
        with self.assertRaises(TypeError):
            first.node.properties["tags"] = ("b",)  # type: ignore[index]
        object.__setattr__(first.node, "label", "mutated in caller")  # hostile mutation of a returned copy
        second = self.store.load_client_graph(self.view).nodes["obs-1"]
        self.assertEqual(second.node.label, "Avoided speaking in group")
        self.assertIsNot(first, second)

    def test_deterministic_order_and_ingest_runs(self) -> None:
        facts = [observation(f"obs-{i}") for i in (3, 1, 2)]
        self.write(facts)
        a = [f.fact_id for f in self.store.load_client_graph(self.view).facts]
        b = [f.fact_id for f in self.store.load_client_graph(self.view).facts]
        self.assertEqual(a, b)
        self.assertEqual(self.store.ingest_run_of(self.ingest, "node:obs-1"), "run-1")

    def test_end_to_end_with_policy(self) -> None:
        anchor = client_anchor()
        o = observation()
        self.write([anchor, o, edge("e-1", R.NOTES_SYMPTOM, o, concept())])
        view = self.store.load_client_graph(self.prompt)
        for fact in view.facts:
            if fact.scope is not None:
                self.assertTrue(evaluate_ingestion(GraphFact(dataclasses.replace(fact.element)),
                                                   grant=self.ingest, graph=view))
        ctx = build_graph_context(view, grant=self.prompt)
        self.assertEqual({f.fact_id for f in ctx.facts}, {"node:client-1", "node:obs-1", "node:sym-avoid", "edge:e-1"})


class InMemoryStoreContractTests(StoreContract, unittest.TestCase):
    def make_store(self) -> GraphStore:
        return InMemoryGraphStore(default_registry())

    def test_source_deletion_writes_audit(self) -> None:
        self.store.delete_for_source(
            self.deletion, SourceType.THERAPIST_NOTE, "note-session-1"
        )
        entry = self.store._deletion_audit[-1]
        self.assertEqual(entry.operation, "source_delete")
        self.assertEqual(entry.target_type, SourceType.THERAPIST_NOTE.value)
        self.assertEqual(entry.target_id, "note-session-1")
        self.assertEqual(entry.reason, "contract test")
        self.assertEqual(entry.environment, self.deletion.environment.value)

    def test_client_purge_writes_audit(self) -> None:
        self.store.purge_client(self.deletion, "client-1")
        entry = self.store._deletion_audit[-1]
        self.assertEqual(entry.operation, "client_purge")
        self.assertEqual(entry.target_type, "client")
        self.assertEqual(entry.target_id, "client-1")
        self.assertEqual(entry.reason, "contract test")

    def test_therapist_purge_writes_audit(self) -> None:
        self.store.purge_therapist(self.deletion, "therapist-a")
        entry = self.store._deletion_audit[-1]
        self.assertEqual(entry.operation, "therapist_purge")
        self.assertEqual(entry.target_type, "therapist")
        self.assertEqual(entry.target_id, "therapist-a")
        self.assertEqual(entry.reason, "contract test")

    def test_failed_deletion_rolls_back_audit(self) -> None:
        self.write([
            observation(),
            edge(
                "e-1", R.NOTES_SYMPTOM, observation(), concept(),
                provenance=(PROFILE,), attribution=ENTERED,
            ),
        ])
        before = list(self.store._deletion_audit)

        with self.assertRaises(StoreIntegrityError):
            self.store.delete_for_source(
                self.deletion, SourceType.KNOWLEDGE_DOCUMENT, "kb-1"
            )

        self.assertEqual(self.store._deletion_audit, before)
        self.assertEqual(len(self.store.load_knowledge(self.view)), 1)

    def test_deletion_audit_is_separate_from_access_log(self) -> None:
        self.write([observation()])
        _, context_audit = build_graph_context_with_audit(
            self.store.load_client_graph(self.prompt), grant=self.prompt
        )
        self.store.log_access(self.prompt, context_audit)

        self.store.delete_for_source(
            self.deletion, SourceType.THERAPIST_NOTE, "note-session-1"
        )

        self.assertEqual(len(self.store._access_log), 1)
        self.assertEqual(len(self.store._deletion_audit), 1)
        self.assertEqual(
            self.store._deletion_audit[0].operation, "source_delete"
        )


class InMemoryStoreSpecificTests(unittest.TestCase):
    def test_registry_is_required(self) -> None:
        with self.assertRaises(TypeError):
            InMemoryGraphStore(None)  # type: ignore[arg-type]

    def test_registry_conflicting_owner_refused(self) -> None:
        registry = InMemorySourceRegistry([SourceOwner(SourceType.THERAPIST_NOTE, "n", "therapist-a", "client-1")])
        with self.assertRaises(ValueError):
            registry.register(SourceOwner(SourceType.THERAPIST_NOTE, "n", "therapist-b", "client-1"))

    def test_tampered_record_fails_closed(self) -> None:
        store = InMemoryGraphStore(default_registry())
        grant = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1")
        store.write_facts(grant, [observation()], ingest_run=RUN)
        partition = store._partitions[("therapist-a", "client-1")]  # simulate storage-level tampering
        record = loads(partition.nodes["node:obs-1"])
        record["label"] = "Edited directly in storage"
        partition.nodes["node:obs-1"] = dumps(record)
        with self.assertRaises(StoreIntegrityError):
            store.load_client_graph(grant)

    def test_ingest_run_and_curation_validation(self) -> None:
        from datetime import datetime
        with self.assertRaises(ValueError):
            IngestRunInfo("run x", "clinician_entry", T1)
        with self.assertRaises(ValueError):
            IngestRunInfo("run-x", "telepathy", T1)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            IngestRunInfo("run-x", "clinician_entry", datetime(2026, 1, 1))
        with self.assertRaises(ValueError):
            KnowledgeCuration("curator-1", True, " ", T1)


class PolicyAdditionsTests(unittest.TestCase):
    def test_in_call_notes_not_approved_for_ingestion(self) -> None:
        ref = SourceRef(source_type=SourceType.IN_CALL_NOTE, source_id="icn-1", session_id="session-1")
        decision = evaluate_ingestion(observation(provenance=(ref,)),
                                      grant=AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1"))
        self.assertIn(ExclusionReason.SOURCE_NOT_APPROVED, decision.reasons)

    def test_deletion_grant(self) -> None:
        with self.assertRaises(ValueError):
            AUTH.deletion_grant(reason=" ")
        grant = AUTH.deletion_grant(reason="deleteAccount")
        self.assertTrue(grant.deletion)
        self.assertIsNone(grant.scope)
        with self.assertRaises(PermissionError):
            build_graph_context([], grant=grant)
        with self.assertRaises(PermissionError):
            evaluate_ingestion(observation(), grant=grant)

    def test_knowledge_ref_helper_is_hashed(self) -> None:
        self.assertIsNotNone(knowledge_ref().content_hash)
        self.assertEqual(Attribution.CLINICIAN_OBSERVED.value, "clinician_observed")


if __name__ == "__main__":
    unittest.main()
