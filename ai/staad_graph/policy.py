"""Clinical-safety, privacy and access policy for the STAAD knowledge graph.

Trust boundary (read this first)
--------------------------------
This package runs *inside* the trusted backend.  It cannot authenticate
anyone and it cannot defend against hostile code in the same Python process:
private tokens, issuer registries, frozen dataclasses and sealed contexts can
all be bypassed by code that deliberately reaches into private attributes
(``object.__setattr__``, importing private names, and so on).  These
mechanisms make *accidental* misuse fail loudly; they are not a sandbox.

What actually protects the data is how the backend uses the API:

1. At startup the backend creates **one** ``GraphAuthority`` with
   ``GraphAuthority.from_deployment(...)`` and keeps it private.
2. It supplies verifier callables backed by its *own* authorization data —
   ``relationship_verifier(therapist_id, client_id)`` and
   ``role_verifier(principal_id, role)`` — and a trusted ``clock``.  The
   package has no permissive defaults and ships no test authority.
3. Identifiers passed to the authority come from the authenticated session
   (``ProfileTherapist.id``), never from request bodies.
4. Graphs passed to policy functions (endpoints, evidence) are read from
   storage by the backend, never assembled from request data.  The package
   rejects duplicate ids, but it cannot prove that a lone node object is the
   stored one; that is the storage layer's job (Phase 2).
5. Only ``GraphContext`` objects produced by ``build_graph_context`` are
   passed to a prompt builder, in the same process.

Supersession policy (N9) — pending stakeholder decision
-------------------------------------------------------
Current behaviour: a fact is hidden as superseded only when a *strictly
newer* fact that is itself eligible for the grant replaces it.  If the newer
correction is not eligible (e.g. restricted, private, rejected, or an
unreviewed AI fact in a prompt context), the older fact stays visible.
Risk: a withdrawn or corrected fact may still reach a prompt when its
correction cannot be shown.  Options for STAAD approval:

  A. (current) Show the older fact; never reveal that an ineligible
     correction exists.
  B. Hide the older fact whenever any valid newer correction exists, even if
     the correction is ineligible.  Safer against stale content, but the
     absence can hint that a restricted correction exists, and information
     is lost.
  C. Show the older fact marked "superseded by a record not available in
     this context".  Transparent, but reveals that such a record exists.
  D. Exclude both from AI prompts and surface the conflict only in the
     clinician view for resolution.
"""

from __future__ import annotations

import dataclasses
import os
import weakref
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from enum import Enum
from types import MappingProxyType
from typing import Callable, Iterable, Mapping, Sequence, Union

from .models import (
    PURPOSE_ACCESS,
    Attribution,
    ContextPurpose,
    Derivation,
    GraphContext,
    GraphFact,
    GraphScope,
    ReviewerRole,
    ReviewRecord,
    ReviewStatus,
    ScopeError,
    SourceType,
    _mint_seal,
    context_binding,
    evidence_fingerprint,
    validate_edge_endpoints,
)
from .ontology import (
    CausalRelationshipError,
    NodeType,
    OntologyError,
    RelationshipType,
    parse_relationship_type,
)

POLICY_VERSION = "staad-graph-policy/4"
ENVIRONMENT_VARIABLE = "STAAD_GRAPH_ENVIRONMENT"
MIN_PATTERN_EVIDENCE = 2
MIN_PATTERN_SESSIONS = 2
#: Tolerated clock skew between the review clock and the reading clock.
MAX_CLOCK_SKEW = timedelta(minutes=5)

REVIEW_REQUIRED_PURPOSES = frozenset({ContextPurpose.AI_PROMPT, ContextPurpose.SHARED_SUMMARY})


class ExclusionReason(str, Enum):
    """Why a fact was refused.  Values are stable codes."""

    SCOPE_MISMATCH = "scope_mismatch"
    KNOWLEDGE_WRITE_DENIED = "knowledge_write_denied"
    MISSING_PROVENANCE = "missing_provenance"
    PRIVATE_NOTE = "private_note"
    TRANSCRIPT_DERIVED = "transcript_derived"
    CAUSAL_RELATIONSHIP = "causal_relationship"
    UNSUPPORTED_RELATIONSHIP = "unsupported_relationship"
    REVIEW_PRESET = "review_preset"
    UNREVIEWED_AI = "unreviewed_ai"
    REVIEW_STALE = "review_stale"
    REVIEW_FUTURE_DATED = "review_future_dated"
    REVIEW_REJECTED = "review_rejected"
    UNATTRIBUTED = "unattributed"
    PATTERN_UNREVIEWED = "pattern_unreviewed"
    PATTERN_REVIEW_STALE = "pattern_review_stale"
    PATTERN_INSUFFICIENT_EVIDENCE = "pattern_insufficient_evidence"
    ACCESS_NOT_PERMITTED = "access_not_permitted"
    SYNTHETIC_IN_PRODUCTION = "synthetic_in_production"
    REAL_DATA_IN_TEST = "real_data_in_test"
    ENDPOINT_MISSING = "endpoint_missing"
    ENDPOINT_INELIGIBLE = "endpoint_ineligible"
    ENDPOINT_EXCLUDED = "endpoint_excluded"
    INVALID_EDGE = "invalid_edge"
    SUPERSEDED = "superseded"
    SOURCE_NOT_APPROVED = "source_not_approved"


#: Source types excluded from ingestion until their privacy and consent policy is
#: approved by STAAD (Phase 2B decision).  In-call notes have no privacy flag today.
UNAPPROVED_SOURCE_TYPES = frozenset({SourceType.IN_CALL_NOTE})


class DataEnvironment(str, Enum):
    PRODUCTION = "production"
    TEST = "test"


class Role(str, Enum):
    """Roles the backend's own authorization system must confirm via ``role_verifier``."""

    CLINICIAN = "clinician"
    SAFETY_REVIEWER = "safety_reviewer"
    KNOWLEDGE_CURATOR = "knowledge_curator"


RelationshipVerifier = Callable[[str, str], bool]
RoleVerifier = Callable[[str, Role], bool]
Clock = Callable[[], datetime]


@dataclass(frozen=True)
class PolicyDecision:
    allowed: bool
    reasons: tuple[ExclusionReason, ...] = ()

    @classmethod
    def from_reasons(cls, reasons: Iterable[ExclusionReason]) -> "PolicyDecision":
        unique = tuple(dict.fromkeys(reasons))
        return cls(allowed=not unique, reasons=unique)

    def __bool__(self) -> bool:
        return self.allowed


class PolicyViolation(Exception):
    def __init__(self, fact_id: str, decision: PolicyDecision) -> None:
        self.fact_id = fact_id
        self.decision = decision
        super().__init__(f"{fact_id} refused: {', '.join(r.value for r in decision.reasons)}")


# --------------------------------------------------------------------------
# Graph view: one index per evaluation (N4, N7)
# --------------------------------------------------------------------------


class GraphView:
    """An immutable, indexed view of a set of facts.

    Built once per evaluation so endpoint, evidence and supersession lookups
    are O(1) instead of rescanning the graph per edge (N7).  Duplicate fact
    ids — including a forged node sharing an id with a real one — are
    rejected (N4).  A view is only as authoritative as the facts it was
    built from; the backend must build it from storage reads.
    """

    __slots__ = ("facts", "nodes", "edges", "evidence_by_pattern", "supersedes")

    def __init__(self, facts: Iterable[GraphFact]) -> None:
        self.facts: tuple[GraphFact, ...] = tuple(facts)
        nodes: dict[str, GraphFact] = {}
        edges: list[GraphFact] = []
        evidence: dict[str, list[GraphFact]] = {}
        supersedes: list[GraphFact] = []
        seen: set[str] = set()
        for fact in self.facts:
            if not isinstance(fact, GraphFact):
                raise TypeError("graph entries must be GraphFact instances")
            if fact.fact_id in seen:
                raise ValueError(f"duplicate fact id {fact.fact_id} in graph")
            seen.add(fact.fact_id)
            if fact.is_node:
                nodes[fact.node.node_id] = fact
                continue
            edges.append(fact)
            if fact.relationship is RelationshipType.SUPPORTED_BY_EVIDENCE:
                evidence.setdefault(fact.edge.source_id, []).append(fact)
            elif fact.relationship is RelationshipType.SUPERSEDES:
                supersedes.append(fact)
        self.nodes: Mapping[str, GraphFact] = MappingProxyType(nodes)
        self.edges: tuple[GraphFact, ...] = tuple(edges)
        self.evidence_by_pattern: Mapping[str, tuple[GraphFact, ...]] = MappingProxyType(
            {k: tuple(v) for k, v in evidence.items()})
        self.supersedes: tuple[GraphFact, ...] = tuple(supersedes)

    @classmethod
    def of(cls, graph: Union["GraphView", Iterable[GraphFact]]) -> "GraphView":
        return graph if isinstance(graph, GraphView) else cls(graph)


GraphInput = Union[GraphView, Sequence[GraphFact]]


# --------------------------------------------------------------------------
# Authority, grants, reviewers
# --------------------------------------------------------------------------

_ISSUER = object()
_ISSUED_IDS: set[int] = set()


def _issue(obj):
    _ISSUED_IDS.add(id(obj))
    weakref.finalize(obj, _ISSUED_IDS.discard, id(obj))
    return obj


def _require_issued(obj: object) -> None:
    if getattr(obj, "_issuer", None) is not _ISSUER or id(obj) not in _ISSUED_IDS:
        raise PermissionError(f"{type(obj).__name__} must be issued by GraphAuthority")


def _verified(verifier: Callable[..., bool], *args: object) -> bool:
    """Run a backend verifier; anything but a literal ``True`` (including an error) denies."""
    try:
        return verifier(*args) is True
    except Exception:  # noqa: BLE001 - fail closed
        return False


def _system_clock() -> datetime:
    return datetime.now(timezone.utc)


@dataclass(frozen=True)
class AccessGrant:
    """Authorization to read or write graph facts.  Issued only by ``GraphAuthority``."""

    environment: DataEnvironment
    scope: GraphScope | None
    purpose: ContextPurpose | None
    ingestion: bool
    roles: frozenset[Role] = frozenset()
    _issuer: object = field(default=None, repr=False, compare=False)
    _clock: Clock | None = field(default=None, repr=False, compare=False)
    deletion: bool = False
    deletion_reason: str | None = None

    def __post_init__(self) -> None:
        if self._issuer is not _ISSUER:
            raise PermissionError("AccessGrant must be issued by GraphAuthority")
        if self.deletion and (self.ingestion or self.purpose is not None or self.scope is not None):
            raise ValueError("a deletion grant carries no scope, purpose or ingestion right")
        if self.deletion:
            if not isinstance(self.deletion_reason, str) or not self.deletion_reason.strip():
                raise ValueError("a deletion grant needs a reason")
            if len(self.deletion_reason) > 128 or any(ord(ch) < 32 for ch in self.deletion_reason):
                raise ValueError("deletion reason exceeds its limit or contains control characters")
        elif self.deletion_reason is not None:
            raise ValueError("only a deletion grant may carry a deletion reason")

    @property
    def is_knowledge_ingestion(self) -> bool:
        return self.ingestion and self.scope is None

    def now(self) -> datetime:
        return _trusted_now(self._clock or _system_clock)


@dataclass(frozen=True)
class Reviewer:
    """A reviewer whose role the backend verified, bound to its issuing authority (N5)."""

    reviewer_id: str
    role: ReviewerRole
    environment: DataEnvironment
    _issuer: object = field(default=None, repr=False, compare=False)
    _authority_token: object = field(default=None, repr=False, compare=False)

    def __post_init__(self) -> None:
        if self._issuer is not _ISSUER:
            raise PermissionError("Reviewer must be issued by GraphAuthority")


def _trusted_now(clock: Clock) -> datetime:
    value = clock()
    if not isinstance(value, datetime) or value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("the trusted clock must return a timezone-aware datetime")
    return value


class GraphAuthority:
    """Issuer of grants and reviewers, and the only recorder of reviews.

    Created **once** by the backend at startup.  Holds the deployment
    environment, the backend's verifier callables and its trusted clock.
    Reviews are timestamped by that clock (N6) and only reviewers issued by
    this authority may record them (N5).
    """

    def __init__(
        self,
        *,
        _environment: DataEnvironment,
        _relationship_verifier: RelationshipVerifier,
        _role_verifier: RoleVerifier,
        _clock: Clock,
        _issuer: object,
    ) -> None:
        if _issuer is not _ISSUER:
            raise PermissionError("use GraphAuthority.from_deployment()")
        self._environment = _environment
        self._relationship_verifier = _relationship_verifier
        self._role_verifier = _role_verifier
        self._clock = _clock
        self._token = object()

    @classmethod
    def from_deployment(
        cls,
        environ: Mapping[str, str] | None = None,
        *,
        relationship_verifier: RelationshipVerifier,
        role_verifier: RoleVerifier,
        clock: Clock = _system_clock,
    ) -> "GraphAuthority":
        """Create the authority from deployment configuration and backend callables.

        ``STAAD_GRAPH_ENVIRONMENT`` selects production or test (unset means
        production).  Both verifiers are mandatory; there is no permissive
        default.  ``clock`` defaults to the system UTC clock.
        """
        if not callable(relationship_verifier) or not callable(role_verifier) or not callable(clock):
            raise TypeError("relationship_verifier, role_verifier and clock must be callables")
        source = os.environ if environ is None else environ
        raw = str(source.get(ENVIRONMENT_VARIABLE, DataEnvironment.PRODUCTION.value)).strip().lower()
        try:
            environment = DataEnvironment(raw)
        except ValueError:
            raise ValueError(f"{ENVIRONMENT_VARIABLE} must be 'production' or 'test'; got {raw!r}") from None
        _trusted_now(clock)
        return cls(_environment=environment, _relationship_verifier=relationship_verifier,
                   _role_verifier=role_verifier, _clock=clock, _issuer=_ISSUER)

    @property
    def environment(self) -> DataEnvironment:
        return self._environment

    def now(self) -> datetime:
        return _trusted_now(self._clock)

    def _require_relationship(self, therapist_id: str, client_id: str) -> GraphScope:
        scope = GraphScope(therapist_id, client_id)
        if not _verified(self._relationship_verifier, therapist_id, client_id):
            raise PermissionError("the backend did not verify this therapist-client relationship")
        return scope

    def _require_role(self, principal_id: str, role: Role) -> None:
        GraphScope(principal_id, "id-format-check")
        if not _verified(self._role_verifier, principal_id, role):
            raise PermissionError(f"the backend did not verify role {role.value} for this principal")

    def _grant(self, **kwargs) -> AccessGrant:
        return _issue(AccessGrant(environment=self._environment, _issuer=_ISSUER, _clock=self._clock, **kwargs))

    def context_grant(self, *, therapist_id: str, client_id: str, purpose: ContextPurpose) -> AccessGrant:
        purpose = ContextPurpose(purpose)
        scope = self._require_relationship(therapist_id, client_id)
        roles: frozenset[Role] = frozenset()
        if purpose is ContextPurpose.SAFETY_REVIEW:
            self._require_role(therapist_id, Role.SAFETY_REVIEWER)
            roles = frozenset({Role.SAFETY_REVIEWER})
        return self._grant(scope=scope, purpose=purpose, ingestion=False, roles=roles)

    def ingestion_grant(self, *, therapist_id: str, client_id: str) -> AccessGrant:
        scope = self._require_relationship(therapist_id, client_id)
        return self._grant(scope=scope, purpose=None, ingestion=True)

    def knowledge_ingestion_grant(self, *, curator: Reviewer) -> AccessGrant:
        self._require_own_reviewer(curator)
        if curator.role is not ReviewerRole.KNOWLEDGE_CURATOR:
            raise PermissionError("only a knowledge curator may write shared knowledge")
        return self._grant(scope=None, purpose=None, ingestion=True)

    def deletion_grant(self, *, reason: str) -> AccessGrant:
        """Grant for the backend's deletion paths (source deletion, client or therapist purge).

        Deletion only removes data, so it needs no relationship check, but it
        must still come from the trusted authority, never from request data.
        ``reason`` documents the caller (e.g. "deleteAccount", "session-deleted").
        """
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError("a deletion grant needs a reason")
        if len(reason) > 128 or any(ord(ch) < 32 for ch in reason):
            raise ValueError("deletion reason exceeds its limit or contains control characters")
        return self._grant(scope=None, purpose=None, ingestion=False, deletion=True, deletion_reason=reason)

    def _reviewer(self, reviewer_id: str, role: ReviewerRole) -> Reviewer:
        return _issue(Reviewer(reviewer_id, role, self._environment, _issuer=_ISSUER, _authority_token=self._token))

    def clinician_reviewer(self, *, therapist_id: str) -> Reviewer:
        self._require_role(therapist_id, Role.CLINICIAN)
        return self._reviewer(therapist_id, ReviewerRole.CLINICIAN)

    def knowledge_curator(self, *, curator_id: str) -> Reviewer:
        self._require_role(curator_id, Role.KNOWLEDGE_CURATOR)
        return self._reviewer(curator_id, ReviewerRole.KNOWLEDGE_CURATOR)

    def _require_own_reviewer(self, reviewer: Reviewer) -> None:
        _require_issued(reviewer)
        if reviewer._authority_token is not self._token:
            raise PermissionError("reviewer was issued by a different GraphAuthority")

    def review(
        self,
        fact: GraphFact,
        *,
        reviewer: Reviewer,
        decision: ReviewStatus,
        graph: GraphInput = (),
    ) -> GraphFact:
        """Record a human review decision, timestamped by the trusted clock.

        * The reviewer must have been issued by *this* authority (N5).
        * A production reviewer cannot review synthetic facts and a test
          reviewer cannot review real ones (N5).
        * Client facts: owning clinician only.  Knowledge facts: curator only.
        * Confirmation requires every source to be content-hashed (D1);
          rejection is always allowed.
        * The timestamp comes from the authority's clock, never the caller (N6),
          and may not precede the fact's creation (D8, enforced by the model).
        * For a pattern hypothesis the currently linked evidence is recorded.
        """
        self._require_own_reviewer(reviewer)
        decision = ReviewStatus(decision)
        if decision not in (ReviewStatus.CONFIRMED, ReviewStatus.REJECTED):
            raise ValueError("review decision must be confirmed or rejected")
        if check_environment(fact, self._environment):
            raise PermissionError(f"a {self._environment.value} reviewer cannot review this fact's data")
        if fact.scope is None:
            if reviewer.role is not ReviewerRole.KNOWLEDGE_CURATOR:
                raise PermissionError("knowledge facts are reviewed only by a knowledge curator")
        else:
            if reviewer.role is not ReviewerRole.CLINICIAN:
                raise PermissionError("client facts are reviewed only by the owning clinician")
            if reviewer.reviewer_id != fact.scope.therapist_id:
                raise ScopeError("only the owning therapist may review this fact")
        if decision is ReviewStatus.CONFIRMED and not sources_fully_hashed(fact):
            raise ValueError("cannot confirm a fact whose sources lack content hashes; "
                             "changes to them would be undetectable")

        at = self.now()
        evidence_ids: tuple[str, ...] = ()
        evidence_fp: str | None = None
        if fact.node_type is NodeType.PATTERN_HYPOTHESIS:
            grant = self._grant(scope=fact.scope, purpose=ContextPurpose.CLINICIAN_VIEW, ingestion=False)
            evidence = linked_evidence(fact, GraphView.of(graph), grant)
            evidence_ids = tuple(f.node.node_id for f in evidence)
            evidence_fp = evidence_fingerprint(evidence)

        record = ReviewRecord(
            decision=decision, reviewer_id=reviewer.reviewer_id, reviewer_role=reviewer.role,
            reviewed_at=at, fact_fingerprint=fact.fingerprint(),
            evidence_ids=evidence_ids, evidence_fingerprint=evidence_fp,
        )
        updated = dataclasses.replace(fact.element, review=record, updated_at=max(at, fact.element.updated_at))
        return GraphFact(updated)


ReasonList = tuple[ExclusionReason, ...]


# --------------------------------------------------------------------------
# Individual rules
# --------------------------------------------------------------------------


def check_scope(fact: GraphFact, grant: AccessGrant) -> ReasonList:
    if fact.scope is None:
        return ()
    return () if fact.scope == grant.scope else (ExclusionReason.SCOPE_MISMATCH,)


def check_provenance(fact: GraphFact) -> ReasonList:
    return () if fact.provenance else (ExclusionReason.MISSING_PROVENANCE,)


def check_private_notes(fact: GraphFact) -> ReasonList:
    return (ExclusionReason.PRIVATE_NOTE,) if any(r.is_private_note for r in fact.provenance) else ()


def check_transcript(fact: GraphFact) -> ReasonList:
    if fact.derivation is Derivation.TRANSCRIPT_DERIVED or any(r.is_transcript_derived for r in fact.provenance):
        return (ExclusionReason.TRANSCRIPT_DERIVED,)
    return ()


def check_environment(fact: GraphFact, environment: DataEnvironment) -> ReasonList:
    any_synthetic = fact.synthetic or any(r.synthetic for r in fact.provenance)
    all_synthetic = fact.synthetic and all(r.synthetic for r in fact.provenance)
    if environment is DataEnvironment.PRODUCTION and any_synthetic:
        return (ExclusionReason.SYNTHETIC_IN_PRODUCTION,)
    if environment is DataEnvironment.TEST and not all_synthetic:
        return (ExclusionReason.REAL_DATA_IN_TEST,)
    return ()


def check_access(fact: GraphFact, purpose: ContextPurpose) -> ReasonList:
    if fact.access not in PURPOSE_ACCESS[purpose]:
        return (ExclusionReason.ACCESS_NOT_PERMITTED,)
    if purpose is not ContextPurpose.SAFETY_REVIEW and fact.touches_risk_event:
        return (ExclusionReason.ACCESS_NOT_PERMITTED,)
    return ()


def sources_fully_hashed(fact: GraphFact) -> bool:
    return bool(fact.provenance) and all(r.content_hash is not None for r in fact.provenance)


def review_is_current(fact: GraphFact, now: datetime | None = None) -> bool:
    """Current = unchanged since review, fully hashed sources, and (given a trusted
    ``now``) not dated in the future beyond the allowed clock skew."""
    review = fact.review
    if review is None or not sources_fully_hashed(fact) or review.fact_fingerprint != fact.fingerprint():
        return False
    return now is None or review.reviewed_at <= now + MAX_CLOCK_SKEW


def _future_dated(fact: GraphFact, now: datetime | None) -> bool:
    return now is not None and fact.review is not None and fact.review.reviewed_at > now + MAX_CLOCK_SKEW


def check_review(fact: GraphFact, purpose: ContextPurpose, now: datetime | None = None) -> ReasonList:
    """Read-time review rules for ordinary (non-pattern) facts."""
    if fact.review_status is ReviewStatus.REJECTED:
        return (ExclusionReason.REVIEW_REJECTED,)
    if purpose not in REVIEW_REQUIRED_PURPOSES:
        return ()
    if fact.attribution is Attribution.UNKNOWN or fact.derivation is Derivation.UNKNOWN:
        return (ExclusionReason.UNATTRIBUTED,)
    if fact.needs_review:
        if fact.review is None:
            return (ExclusionReason.UNREVIEWED_AI,)
        if _future_dated(fact, now):
            return (ExclusionReason.REVIEW_FUTURE_DATED,)
        if not review_is_current(fact, now):
            return (ExclusionReason.REVIEW_STALE,)
    return ()


def check_relationship_name(name: str) -> PolicyDecision:
    try:
        parse_relationship_type(name)
    except CausalRelationshipError:
        return PolicyDecision.from_reasons([ExclusionReason.CAUSAL_RELATIONSHIP])
    except OntologyError:
        return PolicyDecision.from_reasons([ExclusionReason.UNSUPPORTED_RELATIONSHIP])
    return PolicyDecision(allowed=True)


def _base_reasons(fact: GraphFact, grant: AccessGrant) -> list[ExclusionReason]:
    return [
        *check_scope(fact, grant),
        *check_provenance(fact),
        *check_private_notes(fact),
        *check_transcript(fact),
        *check_environment(fact, grant.environment),
    ]


def _locally_eligible(fact: GraphFact, grant: AccessGrant, now: datetime | None) -> bool:
    """Node eligibility that needs no graph traversal (no evidence, no supersession)."""
    purpose = grant.purpose or ContextPurpose.CLINICIAN_VIEW
    if _base_reasons(fact, grant) or check_access(fact, purpose):
        return False
    if fact.node_type is NodeType.PATTERN_HYPOTHESIS:
        if fact.review_status is ReviewStatus.REJECTED:
            return False
        if purpose in REVIEW_REQUIRED_PURPOSES:
            return fact.review_status is ReviewStatus.CONFIRMED and review_is_current(fact, now)
        return True
    return not check_review(fact, purpose, now)


def _endpoint_reasons(
    edge_fact: GraphFact,
    view: GraphView,
    grant: AccessGrant | None,
    now: datetime | None = None,
) -> list[ExclusionReason]:
    """Check an edge against its endpoints in ``view`` (D2, N4).

    Structural checks always apply (ids, types, scope, synthetic mix, access
    inheritance).  With a context grant, both endpoints must themselves be
    eligible for the grant (base rules, access, review), so a single-fact
    check of an edge can never be more permissive than assembling the graph.
    """
    edge = edge_fact.edge
    source, target = view.nodes.get(edge.source_id), view.nodes.get(edge.target_id)
    if source is None or target is None:
        return [ExclusionReason.ENDPOINT_MISSING]
    try:
        validate_edge_endpoints(edge, source.node, target.node)
    except (ValueError, OntologyError, PermissionError):
        return [ExclusionReason.INVALID_EDGE]
    if grant is not None and grant.purpose is not None:
        if check_access(source, grant.purpose) or check_access(target, grant.purpose):
            return [ExclusionReason.ACCESS_NOT_PERMITTED]
        if not (_locally_eligible(source, grant, now) and _locally_eligible(target, grant, now)):
            return [ExclusionReason.ENDPOINT_INELIGIBLE]
    return []


# --------------------------------------------------------------------------
# Supersession and pattern evidence
# --------------------------------------------------------------------------


def supersession(
    graph: GraphInput, grant: AccessGrant, now: datetime | None = None,
) -> tuple[frozenset[str], frozenset[str]]:
    """Return (superseded node ids, applied SUPERSEDES edge fact ids).  See module doc (N9)."""
    view = GraphView.of(graph)
    now = now or grant.now()
    replaced: set[str] = set()
    applied: set[str] = set()
    for fact in view.supersedes:
        if _base_reasons(fact, grant) or fact.review_status is ReviewStatus.REJECTED:
            continue
        if fact.needs_review and not (fact.review_status is ReviewStatus.CONFIRMED and review_is_current(fact, now)):
            continue
        if _endpoint_reasons(fact, view, None):
            continue
        newer, older = view.nodes[fact.edge.source_id], view.nodes[fact.edge.target_id]
        if not newer.node.created_at > older.node.created_at:
            continue
        if not _locally_eligible(newer, grant, now):
            continue
        replaced.add(older.node.node_id)
        applied.add(fact.fact_id)
    return frozenset(replaced), frozenset(applied)


def superseded_node_ids(graph: GraphInput, grant: AccessGrant) -> frozenset[str]:
    return supersession(graph, grant)[0]


def linked_evidence(pattern: GraphFact, graph: GraphInput, grant: AccessGrant) -> list[GraphFact]:
    """Evidence nodes linked to ``pattern`` by structurally valid SUPPORTED_BY_EVIDENCE edges."""
    view = GraphView.of(graph)
    found: dict[str, GraphFact] = {}
    for fact in view.evidence_by_pattern.get(pattern.node.node_id, ()):
        if _base_reasons(fact, grant) or fact.review_status is ReviewStatus.REJECTED:
            continue
        if _endpoint_reasons(fact, view, None):
            continue
        found[fact.edge.target_id] = view.nodes[fact.edge.target_id]
    return [found[k] for k in sorted(found)]


def evidence_is_eligible(
    evidence: GraphFact,
    pattern: GraphFact,
    grant: AccessGrant,
    superseded: frozenset[str] = frozenset(),
    now: datetime | None = None,
) -> bool:
    if not evidence.is_node or evidence.node_type is NodeType.PATTERN_HYPOTHESIS:
        return False
    if evidence.scope is None or evidence.scope != pattern.scope:
        return False
    if _base_reasons(evidence, grant) or check_access(evidence, ContextPurpose.AI_PROMPT):
        return False
    if check_review(evidence, ContextPurpose.AI_PROMPT, now) or not sources_fully_hashed(evidence):
        return False
    return evidence.node.node_id not in superseded


def check_pattern_eligibility(
    pattern: GraphFact,
    graph: GraphInput,
    grant: AccessGrant,
    superseded: frozenset[str] | None = None,
) -> ReasonList:
    if pattern.node_type is not NodeType.PATTERN_HYPOTHESIS:
        raise ValueError(f"{pattern.fact_id} is not a pattern hypothesis")
    view = GraphView.of(graph)
    now = grant.now()
    reasons: list[ExclusionReason] = []
    review = pattern.review
    linked = linked_evidence(pattern, view, grant)
    if review is None:
        reasons.append(ExclusionReason.PATTERN_UNREVIEWED)
    elif review.decision is ReviewStatus.REJECTED:
        reasons.append(ExclusionReason.REVIEW_REJECTED)
    elif _future_dated(pattern, now):
        reasons.append(ExclusionReason.REVIEW_FUTURE_DATED)
    elif not review_is_current(pattern, now):
        reasons.append(ExclusionReason.PATTERN_REVIEW_STALE)
    else:
        linked_ids = tuple(f.node.node_id for f in linked)
        if linked_ids != review.evidence_ids or evidence_fingerprint(linked) != review.evidence_fingerprint:
            reasons.append(ExclusionReason.PATTERN_REVIEW_STALE)

    if superseded is None:
        superseded = supersession(view, grant, now)[0]
    eligible = [f for f in linked if evidence_is_eligible(f, pattern, grant, superseded, now)]
    sessions = {f.session_id for f in eligible if f.session_id}
    if len(eligible) < MIN_PATTERN_EVIDENCE or len(sessions) < MIN_PATTERN_SESSIONS:
        reasons.append(ExclusionReason.PATTERN_INSUFFICIENT_EVIDENCE)
    return tuple(reasons)


# --------------------------------------------------------------------------
# Composite gates
# --------------------------------------------------------------------------


def evaluate_ingestion(fact: GraphFact, *, grant: AccessGrant, graph: GraphInput = ()) -> PolicyDecision:
    """May this fact be stored under ``grant``?

    Edges are validated against their endpoints in ``graph``, which must be
    read from storage (or be the batch being stored).  Duplicate ids in
    ``graph`` raise ``ValueError`` (N4).
    """
    _require_issued(grant)
    if not grant.ingestion:
        raise PermissionError("ingestion requires an ingestion grant")
    view = GraphView.of(graph)
    reasons: list[ExclusionReason] = []
    if fact.scope is None:
        if not grant.is_knowledge_ingestion:
            reasons.append(ExclusionReason.KNOWLEDGE_WRITE_DENIED)
    elif grant.scope != fact.scope:
        reasons.append(ExclusionReason.SCOPE_MISMATCH)
    reasons += [
        *check_provenance(fact),
        *check_private_notes(fact),
        *check_transcript(fact),
        *check_environment(fact, grant.environment),
    ]
    if any(r.source_type in UNAPPROVED_SOURCE_TYPES for r in fact.provenance):
        reasons.append(ExclusionReason.SOURCE_NOT_APPROVED)
    if fact.review is not None:
        reasons.append(ExclusionReason.REVIEW_PRESET)
    if not fact.is_node:
        reasons += _endpoint_reasons(fact, view, None)
    return PolicyDecision.from_reasons(reasons)


def require_ingestible(fact: GraphFact, *, grant: AccessGrant, graph: GraphInput = ()) -> GraphFact:
    decision = evaluate_ingestion(fact, grant=grant, graph=graph)
    if not decision:
        raise PolicyViolation(fact.fact_id, decision)
    return fact


def _context_grant(grant: AccessGrant) -> ContextPurpose:
    _require_issued(grant)
    if grant.ingestion or grant.purpose is None or grant.scope is None:
        raise PermissionError("reading context requires a context grant")
    return grant.purpose


def _evaluate(
    fact: GraphFact,
    grant: AccessGrant,
    view: GraphView,
    now: datetime,
    superseded: frozenset[str],
) -> list[ExclusionReason]:
    purpose = grant.purpose  # type: ignore[assignment]
    reasons = _base_reasons(fact, grant) + list(check_access(fact, purpose))
    if fact.node_type is NodeType.PATTERN_HYPOTHESIS and purpose in REVIEW_REQUIRED_PURPOSES:
        reasons += check_pattern_eligibility(fact, view, grant, superseded)
    else:
        reasons += check_review(fact, purpose, now)
    if not fact.is_node:
        reasons += _endpoint_reasons(fact, view, grant, now)
    return reasons


def evaluate_for_context(fact: GraphFact, *, grant: AccessGrant, graph: GraphInput = ()) -> PolicyDecision:
    """May this single fact appear in a context for ``grant``?

    ``graph`` (or a prebuilt ``GraphView``) must contain an edge's endpoints
    and a pattern's evidence.  Duplicate ids raise ``ValueError`` (N4).
    """
    _context_grant(grant)
    view = GraphView.of(graph)
    now = grant.now()
    return PolicyDecision.from_reasons(_evaluate(fact, grant, view, now, supersession(view, grant, now)[0]))


@dataclass(frozen=True)
class ContextAudit:
    """Withholding statistics for the audit log only.  Never put this in a prompt."""

    policy_version: str
    total_considered: int
    total_included: int
    total_withheld: int
    reason_counts: Mapping[str, int]


def _covered_evidence_edge(edge_fact: GraphFact, nodes: Mapping[str, GraphFact]) -> bool:
    if edge_fact.relationship is not RelationshipType.SUPPORTED_BY_EVIDENCE:
        return False
    pattern = nodes.get(edge_fact.edge.source_id)
    return (
        pattern is not None and pattern.review is not None
        and pattern.review.decision is ReviewStatus.CONFIRMED
        and edge_fact.edge.target_id in pattern.review.evidence_ids
    )


def _select(view: GraphView, grant: AccessGrant, now: datetime) -> tuple[list[GraphFact], Counter, int]:
    """Core selection shared by assembly and context revalidation.  O(N + E) plus pattern work."""
    purpose = grant.purpose  # type: ignore[assignment]
    superseded, applied = supersession(view, grant, now)
    kept: dict[str, GraphFact] = {}
    counted: Counter[str] = Counter()
    access_withheld: set[str] = set()
    withheld = 0

    def withhold(fact: GraphFact, reasons: Sequence[ExclusionReason]) -> None:
        nonlocal withheld
        withheld += 1
        if ExclusionReason.ACCESS_NOT_PERMITTED in reasons:
            if fact.is_node:
                access_withheld.add(fact.node.node_id)
            return
        for reason in dict.fromkeys(reasons):
            counted[reason.value] += 1

    node_facts = [f for f in view.facts if f.is_node]
    ordered = [f for f in node_facts if f.node_type is not NodeType.PATTERN_HYPOTHESIS] + \
              [f for f in node_facts if f.node_type is NodeType.PATTERN_HYPOTHESIS]
    for fact in ordered:
        reasons = _evaluate(fact, grant, view, now, superseded)
        if fact.node.node_id in superseded:
            reasons.append(ExclusionReason.SUPERSEDED)
        if reasons:
            withhold(fact, reasons)
        else:
            kept[fact.node.node_id] = fact

    kept_edges: list[GraphFact] = []
    for fact in view.edges:
        edge = fact.edge
        if fact.relationship is RelationshipType.SUPPORTED_BY_EVIDENCE:
            reasons = _base_reasons(fact, grant) + list(check_access(fact, purpose))
            reasons += _endpoint_reasons(fact, view, None)
            if fact.review_status is ReviewStatus.REJECTED:
                reasons.append(ExclusionReason.REVIEW_REJECTED)
            if not reasons and purpose in REVIEW_REQUIRED_PURPOSES and edge.source_id in kept \
                    and not _covered_evidence_edge(fact, kept):
                reasons.append(ExclusionReason.PATTERN_REVIEW_STALE)
        else:
            reasons = _base_reasons(fact, grant) + list(check_access(fact, purpose))
            reasons += check_review(fact, purpose, now)
            reasons += _endpoint_reasons(fact, view, None)
            if not reasons and fact.relationship is RelationshipType.SUPERSEDES and fact.fact_id not in applied:
                reasons = [ExclusionReason.INVALID_EDGE]
        if not reasons and (edge.source_id not in kept or edge.target_id not in kept):
            reasons = [ExclusionReason.ENDPOINT_EXCLUDED]
            if {edge.source_id, edge.target_id} & access_withheld:
                reasons.append(ExclusionReason.ACCESS_NOT_PERMITTED)
        elif not reasons:
            source, target = kept[edge.source_id], kept[edge.target_id]
            if check_access(source, purpose) or check_access(target, purpose):
                reasons = [ExclusionReason.ACCESS_NOT_PERMITTED]
        if reasons:
            withhold(fact, reasons)
        else:
            kept_edges.append(fact)
    return [*kept.values(), *kept_edges], counted, withheld


def build_graph_context_with_audit(
    facts: GraphInput,
    *,
    grant: AccessGrant,
) -> tuple[GraphContext, ContextAudit]:
    """Filter ``facts`` into a sealed ``GraphContext``.  Timestamped by the grant's trusted clock."""
    purpose = _context_grant(grant)
    view = GraphView.of(facts)
    now = grant.now()
    included, counted, withheld = _select(view, grant, now)
    environment = grant.environment.value
    binding = context_binding(scope=grant.scope, purpose=purpose, environment=environment,  # type: ignore[arg-type]
                              facts=included, policy_version=POLICY_VERSION, built_at=now)
    context = GraphContext(
        scope=grant.scope,  # type: ignore[arg-type]
        purpose=purpose,
        facts=tuple(included),
        policy_version=POLICY_VERSION,
        built_at=now,
        environment=environment,
        _seal=_mint_seal(binding),
    )
    audit = ContextAudit(
        policy_version=POLICY_VERSION,
        total_considered=len(view.facts),
        total_included=len(included),
        total_withheld=withheld,
        reason_counts=MappingProxyType(dict(counted)),
    )
    return context, audit


def build_graph_context(facts: GraphInput, *, grant: AccessGrant) -> GraphContext:
    """The only supported way to create a ``GraphContext``."""
    return build_graph_context_with_audit(facts, grant=grant)[0]


def validate_context_contents(context: GraphContext) -> None:
    """Full policy re-check run by every ``GraphContext`` construction (N2).

    Re-runs the same selection used to build the context — pattern evidence,
    supersession, provenance, access, review, environment and endpoints —
    over the context's own facts, and refuses the context unless every fact
    survives.  Uses the context's recorded environment and scope.
    """
    grant = _issue(AccessGrant(
        environment=DataEnvironment(context.environment), scope=context.scope, purpose=context.purpose,
        ingestion=False, _issuer=_ISSUER, _clock=lambda: context.built_at,
    ))
    view = GraphView(context.facts)
    included, counted, _ = _select(view, grant, context.built_at)
    if len(included) != len(view.facts):
        dropped = sorted({f.fact_id for f in view.facts} - {f.fact_id for f in included})
        raise PermissionError(
            f"{dropped[:3]} cannot appear in a {context.purpose.value} context "
            f"({', '.join(sorted(counted)) or 'access'})"
        )


__all__ = [
    "AccessGrant", "Clock", "ContextAudit", "DataEnvironment", "ENVIRONMENT_VARIABLE", "ExclusionReason",
    "GraphAuthority", "GraphView", "MAX_CLOCK_SKEW", "MIN_PATTERN_EVIDENCE", "MIN_PATTERN_SESSIONS",
    "POLICY_VERSION", "PolicyDecision", "PolicyViolation", "REVIEW_REQUIRED_PURPOSES",
    "RelationshipVerifier", "Reviewer", "Role", "RoleVerifier", "build_graph_context",
    "build_graph_context_with_audit", "check_access", "check_environment", "check_pattern_eligibility",
    "check_private_notes", "check_provenance", "check_relationship_name", "check_review", "check_scope",
    "check_transcript", "evaluate_for_context", "evaluate_ingestion", "evidence_is_eligible",
    "linked_evidence", "require_ingestible", "review_is_current", "sources_fully_hashed",
    "superseded_node_ids", "supersession", "validate_context_contents",
]
