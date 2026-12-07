"""Test-only builders and a test authority for the graph test suites (contains no tests).

Moved out of the ``staad_graph`` package in Phase 1.3 (N1) so production code
cannot import an allow-all authority.  Everything here uses obviously fake
identifiers (``therapist-a``, ``client-1``) and contains no clinical data.
"""

from __future__ import annotations

import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from staad_graph.models import (  # noqa: E402
    Attribution,
    Derivation,
    GraphEdge,
    GraphFact,
    GraphNode,
    GraphScope,
    ReviewerRole,
    ReviewStatus,
    SourceRef,
    SourceType,
)
from staad_graph.ontology import NodeType, RelationshipType  # noqa: E402
from staad_graph.policy import ENVIRONMENT_VARIABLE, GraphAuthority, Reviewer, Role, _require_issued  # noqa: E402

T0 = datetime(2026, 3, 1, 9, 0, tzinfo=timezone.utc)
T1 = datetime(2026, 3, 8, 9, 0, tzinfo=timezone.utc)
T2 = datetime(2026, 3, 15, 9, 0, tzinfo=timezone.utc)
TNOW = datetime(2026, 4, 1, 9, 0, tzinfo=timezone.utc)  # default trusted clock for tests
SCOPE = GraphScope(therapist_id="therapist-a", client_id="client-1")
OTHER_CLIENT = GraphScope(therapist_id="therapist-a", client_id="client-2")
OTHER_THERAPIST = GraphScope(therapist_id="therapist-b", client_id="client-1")
HASH_A = "a" * 64
HASH_B = "b" * 64
HASH_C = "c" * 64


def fixed_clock(at: datetime) -> Callable[[], datetime]:
    return lambda: at


def authority(
    environment: str = "production",
    *,
    relationships: Iterable[tuple[str, str]] | None = None,
    safety_reviewers: Iterable[str] = (),
    curators: Iterable[str] = ("curator-1",),
    clinicians: Iterable[str] | None = None,
    clock: Callable[[], datetime] = fixed_clock(TNOW),
) -> GraphAuthority:
    """A *test* authority with explicit fake allow-lists and a fixed clock.

    ``relationships=None`` / ``clinicians=None`` allow all — acceptable only
    because this module lives in the test tree, never in the package.
    """
    allowed_pairs = None if relationships is None else frozenset(relationships)
    safety, curator_ids = frozenset(safety_reviewers), frozenset(curators)
    clinician_ids = None if clinicians is None else frozenset(clinicians)

    def relationship_verifier(therapist_id: str, client_id: str) -> bool:
        return allowed_pairs is None or (therapist_id, client_id) in allowed_pairs

    def role_verifier(principal_id: str, role: Role) -> bool:
        if role is Role.SAFETY_REVIEWER:
            return principal_id in safety
        if role is Role.KNOWLEDGE_CURATOR:
            return principal_id in curator_ids
        if role is Role.CLINICIAN:
            return clinician_ids is None or principal_id in clinician_ids
        return False

    return GraphAuthority.from_deployment(
        {ENVIRONMENT_VARIABLE: environment},
        relationship_verifier=relationship_verifier, role_verifier=role_verifier, clock=clock,
    )


def apply_review(fact: GraphFact, *, reviewer: Reviewer, decision: ReviewStatus, at: datetime, graph=()) -> GraphFact:
    """Test shim: record a review as if the trusted clock read ``at``.

    Requires a genuinely issued ``reviewer`` (forged reviewers still fail),
    then re-issues an equivalent reviewer from an authority whose clock is
    fixed at ``at`` and records the review through ``GraphAuthority.review``.
    """
    _require_issued(reviewer)
    auth = authority(reviewer.environment.value, curators=(reviewer.reviewer_id,), clock=fixed_clock(at))
    if reviewer.role is ReviewerRole.KNOWLEDGE_CURATOR:
        same = auth.knowledge_curator(curator_id=reviewer.reviewer_id)
    else:
        same = auth.clinician_reviewer(therapist_id=reviewer.reviewer_id)
    return auth.review(fact, reviewer=same, decision=decision, graph=graph)


def note_ref(session: str | None = "session-1", *, private: bool | None = False,
             source_type: SourceType = SourceType.THERAPIST_NOTE, synthetic: bool = False,
             content_hash: str | None = HASH_C) -> SourceRef:
    return SourceRef(source_type=source_type, source_id=f"note-{session}", session_id=session,
                     is_private=private, synthetic=synthetic, content_hash=content_hash)


def report_ref(session: str = "session-1", *, content_hash: str = HASH_A,
               edited: bool | None = None) -> SourceRef:
    return SourceRef(source_type=SourceType.SESSION_REPORT, source_id=f"report-{session}",
                     session_id=session, content_hash=content_hash, edited_by_clinician=edited)


def fixture_ref(name: str = "fixture-1", session: str | None = None) -> SourceRef:
    return SourceRef(source_type=SourceType.SYNTHETIC_FIXTURE, source_id=name, session_id=session,
                     synthetic=True)


def knowledge_ref(name: str = "kb-1") -> SourceRef:
    return SourceRef(source_type=SourceType.KNOWLEDGE_DOCUMENT, source_id=name, content_hash=HASH_A)


def observation(node_id: str = "obs-1", session: str | None = "session-1", **overrides: Any) -> GraphFact:
    values: dict[str, Any] = dict(
        node_id=node_id, node_type=NodeType.OBSERVATION, label="Avoided speaking in group",
        scope=SCOPE, session_id=session, provenance=(note_ref(session),),
        attribution=Attribution.CLINICIAN_OBSERVED, derivation=Derivation.CLINICIAN_ENTRY,
        created_at=T0, updated_at=T0,
    )
    values.update(overrides)
    return GraphFact(GraphNode(**values))


def ai_fact(node_id: str = "ai-1", session: str = "session-1", **overrides: Any) -> GraphFact:
    values: dict[str, Any] = dict(
        node_id=node_id, node_type=NodeType.REPORTED_EXPERIENCE, label="Reports fear of judgement",
        scope=SCOPE, session_id=session, provenance=(report_ref(session),),
        attribution=Attribution.CLIENT_REPORTED, derivation=Derivation.AI_EXTRACTED,
        created_at=T0, updated_at=T0,
    )
    values.update(overrides)
    return GraphFact(GraphNode(**values))


def client_anchor(**overrides: Any) -> GraphFact:
    values: dict[str, Any] = dict(
        node_id=SCOPE.client_id, node_type=NodeType.CLIENT, label="Client", scope=SCOPE,
        provenance=(SourceRef(source_type=SourceType.CLIENT_PROFILE, source_id="client-1", content_hash=HASH_A),),
        attribution=Attribution.RECORD_SYSTEM, derivation=Derivation.RECORD_LINKAGE,
        created_at=T0, updated_at=T0,
    )
    values.update(overrides)
    return GraphFact(GraphNode(**values))


def session_anchor(session: str = "session-1", **overrides: Any) -> GraphFact:
    values: dict[str, Any] = dict(
        node_id=session, node_type=NodeType.SESSION, label="Session", scope=SCOPE,
        provenance=(SourceRef(source_type=SourceType.SESSION_RECORD, source_id=session, session_id=session,
                              content_hash=HASH_A),),
        attribution=Attribution.RECORD_SYSTEM, derivation=Derivation.RECORD_LINKAGE,
        created_at=T0, updated_at=T0,
    )
    values.update(overrides)
    return GraphFact(GraphNode(**values))


def concept(node_id: str = "sym-avoid", node_type: NodeType = NodeType.SYMPTOM, **overrides: Any) -> GraphFact:
    values: dict[str, Any] = dict(
        node_id=node_id, node_type=node_type, label="Avoidance", provenance=(knowledge_ref(),),
        attribution=Attribution.KNOWLEDGE_SOURCE, derivation=Derivation.KNOWLEDGE_CURATION,
        created_at=T0, updated_at=T0,
    )
    values.update(overrides)
    return GraphFact(GraphNode(**values))


def risk_event(node_id: str = "risk-1", **overrides: Any) -> GraphFact:
    return observation(node_id, node_type=NodeType.RISK_EVENT, label="Safety concern documented", **overrides)


def pattern(node_id: str = "pattern-1", **overrides: Any) -> GraphFact:
    values: dict[str, Any] = dict(
        node_id=node_id, node_type=NodeType.PATTERN_HYPOTHESIS,
        label="Avoidance appears in group settings", scope=SCOPE,
        provenance=(note_ref("session-1"), note_ref("session-2")),
        attribution=Attribution.SYSTEM_GENERATED, derivation=Derivation.AI_INFERRED,
        created_at=T0, updated_at=T0,
    )
    values.update(overrides)
    return GraphFact(GraphNode(**values))


def edge(edge_id: str, relationship: RelationshipType, source: GraphFact, target: GraphFact,
         **overrides: Any) -> GraphFact:
    """Edge with assertion fields chosen to match its endpoints."""
    s, t = source.node, target.node
    anchors = (NodeType.CLIENT, NodeType.SESSION)
    if s.node_type in anchors and t.node_type in anchors:
        attribution, derivation = Attribution.RECORD_SYSTEM, Derivation.RECORD_LINKAGE
        provenance: tuple[SourceRef, ...] = (
            SourceRef(source_type=SourceType.SESSION_RECORD, source_id="session-1", content_hash=HASH_A),)
    elif not s.node_type.is_client_scoped and not t.node_type.is_client_scoped:
        attribution, derivation = Attribution.KNOWLEDGE_SOURCE, Derivation.KNOWLEDGE_CURATION
        provenance = (knowledge_ref(),)
    else:
        attribution, derivation = Attribution.CLINICIAN_OBSERVED, Derivation.CLINICIAN_ENTRY
        provenance = (note_ref(),)
    synthetic = s.synthetic or t.synthetic
    values: dict[str, Any] = dict(
        edge_id=edge_id, relationship=relationship,
        source_id=s.node_id, source_type=s.node_type, target_id=t.node_id, target_type=t.node_type,
        scope=s.scope or t.scope, provenance=provenance, attribution=attribution, derivation=derivation,
        synthetic=synthetic, created_at=T0, updated_at=T0,
    )
    if synthetic:
        values["provenance"] = (fixture_ref(f"fixture-{edge_id}"),)
        if derivation is Derivation.CLINICIAN_ENTRY:
            values["derivation"] = Derivation.STRUCTURED_IMPORT
            values["attribution"] = Attribution.UNKNOWN
    values.update(overrides)
    return GraphFact(GraphEdge(**values))
