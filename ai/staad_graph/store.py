"""Graph persistence contracts and the in-memory reference store (Phase 2B).

Separation of concerns
----------------------
* ``policy`` decides what may be stored and what may be surfaced.
* ``GraphStore`` persists and loads.  It makes no clinical or eligibility
  decisions, but it *does* enforce structural and ownership invariants that
  must hold no matter which caller writes: scope, endpoints, the ontology,
  source ownership, never-stored source types, the shared-knowledge boundary
  and deletion cascades.  These mirror the SQL drafts in ``sql/`` so that a
  future ``PostgresGraphStore`` (Phase 2C) can satisfy the same contract tests.

Trusted identity
----------------
Every operation takes an ``AccessGrant`` issued by the backend's
``GraphAuthority``; the store never accepts a raw ``GraphScope`` from a
caller.  Scope always comes from ``grant.scope``, which the authority set
after the backend's verifiers confirmed the therapist-client relationship.
Database session variables and row-level security (in the SQL drafts) are
defence in depth, not authentication.

Source ownership
----------------
A source id that merely *exists* proves nothing about who it belongs to.
Writes therefore check every real source reference against a
``SourceRegistry`` that answers "which therapist, client and session own
this record?" (in Phase 2C: lookups against the HIPAA tables).  Unknown
sources, or sources owned by another therapist, client or session, are
refused.  Synthetic fixture sources are exempt and only accepted under a
test-environment grant.

Shared knowledge
----------------
The absence of client ids does not prove the absence of PHI.  Knowledge
writes therefore need an explicit ``KnowledgeCuration`` attestation from a
curator (de-identification boundary), and are refused if any of their text
appears verbatim in client memory, so client-derived text is never copied
into shared knowledge automatically.  The verbatim check is a backstop, not
a PHI detector; the curation step is the real control.
"""

from __future__ import annotations

import dataclasses
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from typing import Iterable, Literal, Mapping, Protocol, Sequence, runtime_checkable

from .codec import (
    StoreIntegrityError,
    dumps,
    fact_key,
    fact_to_record,
    loads,
    record_to_fact,
    record_to_review,
    review_to_record,
    text_values,
)
from .models import (
    NOTE_SOURCE_TYPES,
    GraphFact,
    GraphScope,
    ReviewRecord,
    SourceType,
    validate_edge_endpoints,
)
from .ontology import NodeType, OntologyError, RelationshipType
from .policy import (
    UNAPPROVED_SOURCE_TYPES,
    AccessGrant,
    ContextAudit,
    DataEnvironment,
    GraphView,
    _require_issued,
    check_environment,
)

# --------------------------------------------------------------------------
# Errors
# --------------------------------------------------------------------------


class StoreError(Exception):
    """Base class for store refusals."""


class StoreAuthorizationError(StoreError, PermissionError):
    """The grant does not authorize this operation or scope."""


class StoreValidationError(StoreError, ValueError):
    """The write violates a structural invariant (endpoints, types, never-stored sources)."""


class SourceOwnershipError(StoreError, PermissionError):
    """A cited source is unknown or owned by a different therapist, client or session."""


class KnowledgeBoundaryError(StoreError, PermissionError):
    """A shared-knowledge write lacks curation or appears to copy client text."""


# --------------------------------------------------------------------------
# Value types
# --------------------------------------------------------------------------

#: Never stored, whatever policy said (transcripts and live copilot output).
NEVER_STORED_SOURCE_TYPES = frozenset({SourceType.TRANSCRIPT, SourceType.AI_INSIGHT})
#: Sources that do not refer to a client-owned record and need no registry lookup.
OWNERSHIP_EXEMPT_SOURCE_TYPES = frozenset({
    SourceType.SYNTHETIC_FIXTURE, SourceType.SYNTHETIC_CLIENT_RECORD, SourceType.KNOWLEDGE_DOCUMENT,
})
#: Minimum normalized length for the verbatim client-text backstop.
MIN_BOUNDARY_TEXT_LENGTH = 12


@dataclass(frozen=True)
class SourceOwner:
    """Who owns a source record.  ``session_id`` is the record's session, if any."""

    source_type: SourceType
    source_id: str
    therapist_id: str
    client_id: str
    session_id: str | None = None


@runtime_checkable
class SourceRegistry(Protocol):
    """Answers ownership questions from the system of record (HIPAA tables in Phase 2C)."""

    def owner_of(self, source_type: SourceType, source_id: str) -> SourceOwner | None: ...


class InMemorySourceRegistry:
    """Registry for tests and the in-memory store.  The backend owns registration."""

    def __init__(self, owners: Iterable[SourceOwner] = ()) -> None:
        self._owners: dict[tuple[SourceType, str], SourceOwner] = {}
        for owner in owners:
            self.register(owner)

    def register(self, owner: SourceOwner) -> None:
        key = (SourceType(owner.source_type), owner.source_id)
        if key in self._owners and self._owners[key] != owner:
            raise ValueError(f"source {key} already registered to a different owner")
        self._owners[key] = owner

    def remove(self, source_type: SourceType, source_id: str) -> None:
        self._owners.pop((SourceType(source_type), source_id), None)

    def owners(self) -> tuple[SourceOwner, ...]:
        """Every registered owner, in a stable order (used to generate test seed data)."""
        return tuple(self._owners[k] for k in sorted(self._owners, key=lambda k: (k[0].value, k[1])))

    def owner_of(self, source_type: SourceType, source_id: str) -> SourceOwner | None:
        return self._owners.get((SourceType(source_type), source_id))


IngestKind = Literal["clinician_entry", "structured_import", "ai_extraction", "fixture_import", "knowledge_curation"]


@dataclass(frozen=True)
class IngestRunInfo:
    """Describes the batch being written (who/what produced it).  No prompt text is stored."""

    run_id: str
    kind: IngestKind
    started_at: datetime
    extractor_version: str | None = None
    model_id: str | None = None

    def __post_init__(self) -> None:
        GraphScope(self.run_id, "id-format-check")
        if self.kind not in IngestKind.__args__:  # type: ignore[attr-defined]
            raise ValueError(f"unknown ingest kind {self.kind!r}")
        if self.started_at.tzinfo is None:
            raise ValueError("started_at must be timezone-aware")


@dataclass(frozen=True)
class KnowledgeCuration:
    """A curator's explicit de-identification attestation for a shared-knowledge write."""

    curator_id: str
    deidentified: bool
    method: str
    attested_at: datetime

    def __post_init__(self) -> None:
        GraphScope(self.curator_id, "id-format-check")
        if self.deidentified is not True:
            raise ValueError("shared knowledge requires an explicit de-identification attestation")
        if not isinstance(self.method, str) or not self.method.strip():
            raise ValueError("the curation method must be described")
        if self.attested_at.tzinfo is None:
            raise ValueError("attested_at must be timezone-aware")


@dataclass(frozen=True)
class WriteResult:
    run_id: str
    created: tuple[str, ...]
    updated: tuple[str, ...]
    unchanged: tuple[str, ...]


@dataclass(frozen=True)
class AccessLogEntry:
    """Counts only; never content."""

    therapist_id: str
    client_id: str
    purpose: str
    environment: str
    policy_version: str
    facts_included: int
    facts_withheld: int
    at: datetime


@dataclass(frozen=True)
class DeletionAuditEntry:
    """Append-only metadata describing a graph deletion operation."""

    operation: str
    target_type: str
    target_id: str
    reason: str
    environment: str
    at: datetime


# --------------------------------------------------------------------------
# The interface
# --------------------------------------------------------------------------


@runtime_checkable
class GraphStore(Protocol):
    """Persistence contract.  Implementations: ``InMemoryGraphStore`` now, Postgres in 2C.

    Read results are closure-complete: for every returned node, all SUPERSEDES
    edges touching it (and their other endpoint) and, for patterns, all
    SUPPORTED_BY_EVIDENCE edges (and their targets) are returned, together
    with every knowledge endpoint.  Missing supersession would fail open, so
    this is part of the contract, not an optimisation.
    """

    def load_client_graph(
        self, grant: AccessGrant, *,
        node_types: frozenset[NodeType] | None = None,
        since: datetime | None = None,
        session_ids: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> GraphView: ...

    def neighbourhood(
        self, grant: AccessGrant, seeds: Sequence[str], *,
        depth: int = 2,
        relationships: frozenset[RelationshipType] | None = None,
    ) -> GraphView: ...

    def load_knowledge(self, grant: AccessGrant, node_ids: Sequence[str] | None = None) -> tuple[GraphFact, ...]: ...

    def write_facts(
        self, grant: AccessGrant, facts: Sequence[GraphFact], *,
        ingest_run: IngestRunInfo,
        curation: KnowledgeCuration | None = None,
    ) -> WriteResult: ...

    def record_review(self, grant: AccessGrant, fact: GraphFact) -> None: ...

    def delete_for_source(self, grant: AccessGrant, source_type: SourceType, source_id: str) -> int: ...

    def purge_client(self, grant: AccessGrant, client_id: str) -> int: ...

    def purge_therapist(self, grant: AccessGrant, therapist_id: str) -> int: ...

    def log_access(self, grant: AccessGrant, audit: ContextAudit) -> None: ...


# --------------------------------------------------------------------------
# Grant helpers
# --------------------------------------------------------------------------


def _client_read_scope(grant: AccessGrant) -> GraphScope:
    _require_issued(grant)
    if grant.deletion or grant.scope is None:
        raise StoreAuthorizationError("client graph reads need a client context or ingestion grant")
    return grant.scope


def _require_deletion(grant: AccessGrant) -> None:
    _require_issued(grant)
    if not grant.deletion:
        raise StoreAuthorizationError("deletion and purge need a deletion grant from GraphAuthority")


def _normalize_text(text: str) -> str:
    return " ".join(text.lower().split())


# --------------------------------------------------------------------------
# Shared core: every rule lives here once, for every backend
# --------------------------------------------------------------------------


class StoreTransaction(Protocol):
    """What a backend must provide inside one atomic transaction.

    ``scope=None`` addresses the shared-knowledge partition.  Facts returned
    by ``partition``/``knowledge`` are fully decoded and revalidated (codec),
    with their latest review attached; maps are keyed by fact id
    (``node:<id>`` / ``edge:<id>``).  ``StoreCore`` makes every decision;
    a transaction only reads and writes.
    """

    def partition(
    self,
    scope: GraphScope,
    *,
    with_review: bool = True,
) -> tuple[dict[str, GraphFact], dict[str, GraphFact]]: ...

    def knowledge(
    self,
    *,
    with_review: bool = True,
) -> tuple[dict[str, GraphFact], dict[str, GraphFact]]: ...
    def stored_fact(self, scope: GraphScope | None, key: str) -> GraphFact | None: ...
    def acquire_knowledge_boundary_lock(self) -> None: ...
    def client_text_overlap(self, texts: frozenset[str]) -> bool: ...
    def knowledge_in_use(self, node_ids: frozenset[str]) -> bool: ...
    def record_run(self, scope: GraphScope, run: IngestRunInfo) -> None: ...
    def record_curation(self, run: IngestRunInfo, curation: KnowledgeCuration, fact_ids: Sequence[str]) -> object: ...
    def put_fact(self, scope: GraphScope | None, fact: GraphFact, *, run_id: str | None,
                 curation_ref: object | None) -> None: ...
    def rewrite_provenance(self, scope: GraphScope | None, fact: GraphFact) -> None:
        """Store ``fact``, which differs from the stored version only by REMOVED sources.

        Used by source deletion (the purge role).  Must not insert anything, change
        any other column (session, run, curation) or add sources; see
        ``check_provenance_rewrite``."""
        ...
    def delete_fact(self, scope: GraphScope | None, key: str) -> None: ...
    def append_review(self, scope: GraphScope | None, key: str, review: ReviewRecord) -> None: ...
    def partitions_citing(self, source_type: SourceType, source_id: str) -> list[GraphScope]: ...
    def partitions_with_session(self, session_id: str) -> list[GraphScope]: ...
    def partitions_for(self, *, client_id: str | None = None, therapist_id: str | None = None) -> list[GraphScope]: ...
    def drop_partition(self, scope: GraphScope) -> int: ...
    def log_access(self, entry: AccessLogEntry) -> None: ...
    def access_entries(self, scope: GraphScope) -> list[AccessLogEntry]: ...
    def record_deletion_audit(self, entry: DeletionAuditEntry) -> None: ...
    def review_history(self, scope: GraphScope | None, key: str) -> list[ReviewRecord]: ...
    def run_of(self, scope: GraphScope | None, key: str) -> str | None: ...
    def curations(self) -> list[Mapping[str, object]]: ...


def _closure(nodes: Mapping[str, GraphFact], edges: Mapping[str, GraphFact], selected: set[str],
             knowledge_nodes: Mapping[str, GraphFact]) -> GraphView:
    """Add supersession and evidence closure, the edges among the selection and knowledge endpoints.

    ``nodes`` is keyed by node id, ``edges`` and ``knowledge_nodes`` by fact id.
    """
    changed = True
    while changed:
        changed = False
        for edge in edges.values():
            e = edge.edge
            if e.relationship is RelationshipType.SUPERSEDES and ({e.source_id, e.target_id} & selected):
                new = {e.source_id, e.target_id} - selected
            elif e.relationship is RelationshipType.SUPPORTED_BY_EVIDENCE and e.source_id in selected:
                new = {e.target_id} - selected
            else:
                continue
            if new:
                selected |= new
                changed = True
    out: list[GraphFact] = [nodes[i] for i in sorted(selected) if i in nodes]
    knowledge_ids: set[str] = set()
    for key in sorted(edges):
        e = edges[key].edge
        ends = [(e.source_id, e.source_type), (e.target_id, e.target_type)]
        if all((i in selected) if t.is_client_scoped else True for i, t in ends) and \
                any(t.is_client_scoped for _, t in ends):
            out.append(edges[key])
            knowledge_ids |= {i for i, t in ends if not t.is_client_scoped}
    missing = sorted(i for i in knowledge_ids if f"node:{i}" not in knowledge_nodes)
    if missing:
        raise StoreIntegrityError(f"client edges reference missing knowledge concepts {missing}")
    out[0:0] = [knowledge_nodes[f"node:{i}"] for i in sorted(knowledge_ids)]
    return GraphView(out)


def _by_node_id(nodes_by_key: Mapping[str, GraphFact]) -> dict[str, GraphFact]:
    return {f.node.node_id: f for f in nodes_by_key.values()}


def _plan_source_removal(
    nodes: Mapping[str, GraphFact], edges: Mapping[str, GraphFact],
    source_type: SourceType, source_id: str, *, session_cascade: bool,
) -> tuple[list[str], list[GraphFact]]:
    """Decide which facts a deleted source removes and which it rewrites.

    Returns (fact ids to delete, rewritten facts).  A fact that cited only
    the deleted source, or whose remaining provenance no longer validates,
    is deleted; deleting a node deletes the edges that touch it.  Session
    deletion removes every fact bound to that session.
    """
    deletes: set[str] = set()
    rewrites: dict[str, GraphFact] = {}
    for key in sorted([*nodes, *edges]):
        fact = nodes.get(key) or edges[key]
        cites = any((r.source_type, r.source_id) == (source_type, source_id) for r in fact.provenance)
        bound = session_cascade and fact.element.session_id == source_id
        if not cites and not bound:
            continue
        remaining = tuple(r for r in fact.provenance if (r.source_type, r.source_id) != (source_type, source_id))
        rewritten = None
        if remaining and not bound:
            try:
                rewritten = GraphFact(dataclasses.replace(fact.element, provenance=remaining))
            except (ValueError, TypeError, OntologyError, PermissionError):
                rewritten = None  # what is left no longer validates: delete rather than keep an invalid fact
        if rewritten is None:
            deletes.add(key)
        else:
            rewrites[key] = rewritten
    gone_nodes = {k[5:] for k in deletes if k.startswith("node:")}
    for key, fact in edges.items():
        if {fact.edge.source_id, fact.edge.target_id} & gone_nodes:
            deletes.add(key)
            rewrites.pop(key, None)
    ordered = sorted(k for k in deletes if k.startswith("edge:")) + sorted(k for k in deletes if k.startswith("node:"))
    return ordered, [rewrites[k] for k in sorted(rewrites) if k not in deletes]


def check_provenance_rewrite(stored: GraphFact | None, fact: GraphFact) -> None:
    """Refuse a rewrite that would do anything but remove sources from a stored fact."""
    if stored is None:
        raise StoreValidationError(f"{fact.fact_id}: cannot rewrite the provenance of a fact that is not stored")
    kept, before = set(fact.provenance), set(stored.provenance)
    if not kept or not kept < before:
        raise StoreValidationError(f"{fact.fact_id}: a provenance rewrite may only remove sources")
    ignore = ("provenance", "fingerprint")
    before_rec, after_rec = fact_to_record(stored), fact_to_record(fact)
    if any(before_rec.get(k) != after_rec.get(k) for k in {*before_rec, *after_rec} if k not in ignore):
        raise StoreValidationError(f"{fact.fact_id}: a provenance rewrite may change nothing but provenance")


class StoreCore:
    """``GraphStore`` behaviour shared by every backend.

    Subclasses implement ``_transaction(role)``: a context manager yielding a
    ``StoreTransaction`` that commits on success and rolls back on any error.
    ``role`` names the database role the operation needs: ``"rw"`` (client
    reads and writes), ``"curator"`` (shared-knowledge writes) or ``"purge"``
    (deletion paths).
    """

    def __init__(self, registry: SourceRegistry) -> None:
        if not isinstance(registry, SourceRegistry):
            raise TypeError("a SourceRegistry is required for source-ownership checks")
        self._registry = registry

    def _transaction(self, role: str):  # pragma: no cover - abstract
        raise NotImplementedError

    # -- validation -----------------------------------------------------------

    def _check_sources(self, fact: GraphFact, scope: GraphScope | None, environment: DataEnvironment) -> None:
        reasons = check_environment(fact, environment)
        if reasons:
            raise StoreValidationError(f"{fact.fact_id}: {reasons[0].value}")
        if not fact.provenance:
            raise StoreValidationError(f"{fact.fact_id}: facts without provenance are never stored")
        for ref in fact.provenance:
            if ref.source_type in NEVER_STORED_SOURCE_TYPES:
                raise StoreValidationError(f"{fact.fact_id}: {ref.source_type.value} sources are never stored")
            if ref.source_type in UNAPPROVED_SOURCE_TYPES:
                raise StoreValidationError(f"{fact.fact_id}: {ref.source_type.value} sources are not approved "
                                           "for ingestion")
            if ref.source_type in NOTE_SOURCE_TYPES and ref.is_private is not False:
                raise StoreValidationError(f"{fact.fact_id}: private (or unknown-privacy) notes are never stored")
            if scope is None or ref.source_type in OWNERSHIP_EXEMPT_SOURCE_TYPES:
                continue
            owner = self._registry.owner_of(ref.source_type, ref.source_id)
            if owner is None:
                raise SourceOwnershipError(f"{fact.fact_id}: unknown source {ref.source_type.value}:{ref.source_id}")
            if (owner.therapist_id, owner.client_id) != (scope.therapist_id, scope.client_id):
                raise SourceOwnershipError(f"{fact.fact_id}: source {ref.source_id} belongs to another scope")
            if ref.session_id is not None and owner.session_id is not None and ref.session_id != owner.session_id:
                raise SourceOwnershipError(f"{fact.fact_id}: source {ref.source_id} is not from session {ref.session_id}")
            if ref.session_id is not None:
                self._check_session(fact, ref.session_id, scope)
        if scope is not None and fact.session_id is not None and not fact.synthetic:
            self._check_session(fact, fact.session_id, scope)

    def _check_session(self, fact: GraphFact, session_id: str, scope: GraphScope) -> None:
        owner = self._registry.owner_of(SourceType.SESSION_RECORD, session_id)
        if owner is None or (owner.therapist_id, owner.client_id) != (scope.therapist_id, scope.client_id):
            raise SourceOwnershipError(f"{fact.fact_id}: session {session_id} is not a session of this scope")

    @staticmethod
    def _boundary_texts(facts: Sequence[GraphFact]) -> dict[str, str]:
        texts: dict[str, str] = {}
        for fact in facts:
            for text in map(_normalize_text, text_values(fact)):
                if len(text) >= MIN_BOUNDARY_TEXT_LENGTH:
                    texts.setdefault(text, fact.fact_id)
        return texts

    # -- reads ----------------------------------------------------------------

    def load_client_graph(
        self, grant: AccessGrant, *,
        node_types: frozenset[NodeType] | None = None,
        since: datetime | None = None,
        session_ids: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> GraphView:
        scope = _client_read_scope(grant)
        if limit is not None and limit < 0:
            raise StoreValidationError("limit must be non-negative")
        with self._transaction("rw") as tx:
            nodes_by_key, edges = tx.partition(scope)
            knowledge_nodes, _ = tx.knowledge()
        nodes = _by_node_id(nodes_by_key)
        sessions = None if session_ids is None else set(session_ids)

        def keep(fact: GraphFact) -> bool:
            n = fact.node
            if node_types is not None and n.node_type not in node_types:
                return False
            if since is not None and n.created_at < since:
                return False
            if sessions is not None and n.session_id is not None and n.session_id not in sessions:
                return False
            return True

        chosen = sorted((f for f in nodes.values() if keep(f)),
                        key=lambda f: (-f.node.created_at.timestamp(), f.node.node_id))
        if limit is not None:
            chosen = chosen[:limit]
        return _closure(nodes, edges, {f.node.node_id for f in chosen}, knowledge_nodes)

    def neighbourhood(
        self, grant: AccessGrant, seeds: Sequence[str], *,
        depth: int = 2,
        relationships: frozenset[RelationshipType] | None = None,
    ) -> GraphView:
        scope = _client_read_scope(grant)
        if depth < 0:
            raise StoreValidationError("depth must be non-negative")
        with self._transaction("rw") as tx:
            nodes_by_key, edges = tx.partition(scope)
            knowledge_nodes, _ = tx.knowledge()
        nodes = _by_node_id(nodes_by_key)
        unknown = [s for s in seeds if s not in nodes]
        if unknown:
            raise StoreValidationError(f"seed nodes not in this scope: {sorted(unknown)}")
        adjacency: dict[str, set[str]] = {}
        for e in (f.edge for f in edges.values()):
            if relationships is not None and e.relationship not in relationships:
                continue
            if e.source_type.is_client_scoped and e.target_type.is_client_scoped:
                adjacency.setdefault(e.source_id, set()).add(e.target_id)
                adjacency.setdefault(e.target_id, set()).add(e.source_id)
        selected = set(seeds)
        queue = deque((s, 0) for s in sorted(seeds))
        while queue:
            current, d = queue.popleft()
            if d == depth:
                continue
            for nxt in sorted(adjacency.get(current, ())):
                if nxt not in selected:
                    selected.add(nxt)
                    queue.append((nxt, d + 1))
        return _closure(nodes, edges, selected, knowledge_nodes)

    def load_knowledge(self, grant: AccessGrant, node_ids: Sequence[str] | None = None) -> tuple[GraphFact, ...]:
        _require_issued(grant)
        if grant.deletion:
            raise StoreAuthorizationError("deletion grants cannot read")
        with self._transaction("rw") as tx:
            nodes, edges = tx.knowledge()
        wanted = None if node_ids is None else set(node_ids)
        chosen = [nodes[k] for k in sorted(nodes) if wanted is None or nodes[k].node.node_id in wanted]
        ids = {f.node.node_id for f in chosen}
        chosen += [edges[k] for k in sorted(edges) if edges[k].edge.source_id in ids and edges[k].edge.target_id in ids]
        return tuple(chosen)

    # -- writes ---------------------------------------------------------------

    def write_facts(
        self, grant: AccessGrant, facts: Sequence[GraphFact], *,
        ingest_run: IngestRunInfo,
        curation: KnowledgeCuration | None = None,
    ) -> WriteResult:
        """Validate the whole batch, then apply it in one transaction (all or nothing)."""
        _require_issued(grant)
        if not grant.ingestion:
            raise StoreAuthorizationError("writes need an ingestion grant")
        if not isinstance(ingest_run, IngestRunInfo):
            raise TypeError("ingest_run must be an IngestRunInfo")
        facts = list(facts)
        keys = [f.fact_id for f in facts]
        if len(keys) != len(set(keys)):
            raise StoreValidationError("duplicate fact ids in one batch")
        knowledge = grant.is_knowledge_ingestion
        scope = None if knowledge else grant.scope
        for fact in facts:
            if not isinstance(fact, GraphFact):
                raise TypeError("write_facts takes GraphFact instances")
            if fact.scope != scope:
                raise StoreAuthorizationError(f"{fact.fact_id} is outside the grant's scope")
            if fact.review is not None:
                raise StoreValidationError(f"{fact.fact_id}: reviews are recorded with record_review only")
            self._check_sources(fact, scope, grant.environment)
        if knowledge and curation is None:
            raise KnowledgeBoundaryError("shared-knowledge writes require a KnowledgeCuration attestation")
        if not knowledge and curation is not None:
            raise StoreValidationError("curation attestations apply only to shared-knowledge writes")

        with self._transaction("curator" if knowledge else "rw") as tx:
            if knowledge:
                texts = self._boundary_texts(facts)

                if texts:
                    tx.acquire_knowledge_boundary_lock()

                    if tx.client_text_overlap(frozenset(texts)):
                        raise KnowledgeBoundaryError(
                            "shared-knowledge text overlaps existing client text"
                        )

                existing_nodes, existing_edges = tx.knowledge()
                knowledge_nodes = existing_nodes

            else:
                existing_nodes, existing_edges = tx.partition(scope)  # type: ignore[arg-type]
                knowledge_nodes, _ = tx.knowledge()

            batch_nodes = {f.fact_id: f for f in facts if f.is_node}
            node_lookup = _by_node_id({**existing_nodes, **batch_nodes})
            knowledge_lookup = _by_node_id(knowledge_nodes)

            if knowledge:
                knowledge_lookup.update(_by_node_id(batch_nodes))

            created: list[str] = []
            updated: list[str] = []
            unchanged: list[str] = []
            staged: list[GraphFact] = []

            for fact in sorted(facts, key=lambda f: f.fact_id):
                key = fact.fact_id

                if not fact.is_node:
                    e = fact.edge
                    ends = []

                    for node_id, node_type in (
                        (e.source_id, e.source_type),
                        (e.target_id, e.target_type),
                    ):
                        end = (
                            node_lookup if node_type.is_client_scoped
                            else knowledge_lookup
                        ).get(node_id)

                        if end is None:
                            raise StoreValidationError(
                                f"{key}: endpoint {node_id} does not exist"
                            )

                        ends.append(end.node)

                    try:
                        validate_edge_endpoints(e, ends[0], ends[1])
                    except (ValueError, OntologyError, PermissionError) as exc:
                        raise StoreValidationError(f"{key}: {exc}") from None

                previous = (
                    existing_nodes.get(key)
                    if fact.is_node
                    else existing_edges.get(key)
                )

                if previous is not None:
                    same_identity = (
                        fact.node_type is previous.node_type
                        and fact.relationship is previous.relationship
                        and fact.element.created_at == previous.element.created_at
                    )

                    if not same_identity:
                        raise StoreValidationError(
                            f"{key}: an update cannot change type, relationship or created_at"
                        )

                    if previous.fingerprint() == fact.fingerprint():
                        unchanged.append(key)
                        continue

                    updated.append(key)
                else:
                    created.append(key)

                staged.append(fact)

            updated_nodes = {
                f.node.node_id: f
                for f in staged
                if f.is_node and f.fact_id in updated
            }

            if updated_nodes and not knowledge:
                batch_edges = {
                    f.fact_id for f in facts if not f.is_node
                }

                for edge_key, edge_fact in existing_edges.items():
                    e = edge_fact.edge

                    if edge_key in batch_edges or not (
                        {e.source_id, e.target_id} & set(updated_nodes)
                    ):
                        continue

                    ends = [
                        (
                            node_lookup if t.is_client_scoped
                            else knowledge_lookup
                        )[i].node
                        for i, t in (
                            (e.source_id, e.source_type),
                            (e.target_id, e.target_type),
                        )
                    ]

                    try:
                        validate_edge_endpoints(e, ends[0], ends[1])
                    except (ValueError, OntologyError, PermissionError) as exc:
                        raise StoreValidationError(
                            f"updating a node invalidates stored {edge_key}: {exc}"
                        ) from None

            if updated_nodes and knowledge:
                # Existing knowledge edges must remain valid when an endpoint is updated.
                # Edges included in this batch have already been validated against the
                # staged endpoints above.
                batch_edges = {
                    f.fact_id for f in facts if not f.is_node
                }

                for edge_key, edge_fact in existing_edges.items():
                    e = edge_fact.edge

                    if edge_key in batch_edges or not (
                        {e.source_id, e.target_id} & set(updated_nodes)
                    ):
                        continue

                    ends = [
                        knowledge_lookup[i].node
                        for i in (e.source_id, e.target_id)
                    ]

                    try:
                        validate_edge_endpoints(e, ends[0], ends[1])
                    except (ValueError, OntologyError, PermissionError) as exc:
                        raise StoreValidationError(
                            f"updating a knowledge node invalidates stored "
                            f"{edge_key}: {exc}"
                        ) from None

                # A knowledge concept used by client memory may not change the properties
                # that client edges were validated against.
                in_use = {
                    nid
                    for nid in updated_nodes
                    if tx.knowledge_in_use(frozenset({nid}))
                }

                for nid in sorted(in_use):
                    old = knowledge_nodes[f"node:{nid}"].node
                    new = updated_nodes[nid].node

                    if (old.access, old.synthetic, old.label) != (
                        new.access, new.synthetic, new.label
                    ):
                        raise StoreValidationError(
                            f"node:{nid} is used by client memory; its access, "
                            "label or synthetic flag cannot change"
                        )

            if knowledge:
                curation_ref = tx.record_curation(
                    ingest_run, curation, sorted(created + updated)
                )  # type: ignore[arg-type]
            else:
                tx.record_run(scope, ingest_run)  # type: ignore[arg-type]
                curation_ref = None

            for fact in sorted(staged, key=lambda f: (not f.is_node, f.fact_id)):
                tx.put_fact(
                    scope,
                    fact,
                    run_id=ingest_run.run_id,
                    curation_ref=curation_ref,
                )

        return WriteResult(
            ingest_run.run_id,
            tuple(created),
            tuple(updated),
            tuple(unchanged),
        )

    def record_review(self, grant: AccessGrant, fact: GraphFact) -> None:
        """Append ``fact.review`` to the stored fact's history.

        The review must target exactly the stored version (same fingerprint).
        """
        _require_issued(grant)
        if not grant.ingestion:
            raise StoreAuthorizationError("recording a review needs an ingestion grant")
        if fact.review is None:
            raise StoreValidationError("the fact carries no review")
        if fact.scope != (None if grant.is_knowledge_ingestion else grant.scope):
            raise StoreAuthorizationError(f"{fact.fact_id} is outside the grant's scope")
        with self._transaction("curator" if fact.scope is None else "rw") as tx:
            stored = tx.stored_fact(fact.scope, fact.fact_id)
            if stored is None:
                raise StoreValidationError(f"{fact.fact_id} is not stored")
            if stored.fingerprint() != fact.review.fact_fingerprint or stored.fingerprint() != fact.fingerprint():
                raise StoreIntegrityError(f"{fact.fact_id}: the review targets a different version of the fact")
            dataclasses.replace(stored.element, review=fact.review)  # validates reviewer/owner/time rules
            tx.append_review(fact.scope, fact.fact_id, fact.review)

    # -- deletion -------------------------------------------------------------

    def delete_for_source(self, grant: AccessGrant, source_type: SourceType, source_id: str) -> int:
        """Remove every citation of a deleted source record, atomically.

        Facts left without valid provenance are deleted with their edges and
        reviews; deleting a session record also deletes the facts bound to it;
        facts that keep other sources are rewritten (their earlier reviews
        become stale).  Knowledge concepts still used by client memory are
        never deleted (``ON DELETE RESTRICT``): the whole call is refused.
        Returns the number of facts deleted.
        """
        _require_deletion(grant)
        source_type = SourceType(source_type)
        session = source_type is SourceType.SESSION_RECORD
        total = 0
        with self._transaction("purge") as tx:
            scopes = set(tx.partitions_citing(source_type, source_id))
            if session:
                scopes |= set(tx.partitions_with_session(source_id))
            for scope in sorted(scopes, key=lambda s: (s.therapist_id, s.client_id)):
                nodes, edges = tx.partition(scope, with_review=False)
                deletes, rewrites = _plan_source_removal(nodes, edges, source_type, source_id, session_cascade=session)
                for key in deletes:
                    tx.delete_fact(scope, key)
                for fact in rewrites:
                    tx.rewrite_provenance(scope, fact)
                total += len(deletes)
            if source_type in OWNERSHIP_EXEMPT_SOURCE_TYPES:
                nodes, edges = tx.knowledge(with_review=False)
                deletes, rewrites = _plan_source_removal(nodes, edges, source_type, source_id, session_cascade=False)
                gone = frozenset(k[5:] for k in deletes if k.startswith("node:"))
                if gone and tx.knowledge_in_use(gone):
                    raise StoreIntegrityError("knowledge concepts referenced by client memory cannot be deleted "
                                              "(ON DELETE RESTRICT); re-point or purge the client edges first")
                for key in deletes:
                    tx.delete_fact(None, key)
                for fact in rewrites:
                    tx.rewrite_provenance(None, fact)
                total += len(deletes)

            tx.record_deletion_audit(DeletionAuditEntry(
                operation="source_delete",
                target_type=source_type.value,
                target_id=source_id,
                reason=grant.deletion_reason,
                environment=grant.environment.value,
                at=grant.now(),
            ))
        return total

    def purge_client(self, grant: AccessGrant, client_id: str) -> int:
        """Delete every partition of ``client_id`` (all therapists); mirrors the ProfileClient cascade."""
        _require_deletion(grant)
        with self._transaction("purge") as tx:
            total = sum(tx.drop_partition(s) for s in sorted(
                tx.partitions_for(client_id=client_id),
                key=lambda s: (s.therapist_id, s.client_id)
            ))
            tx.record_deletion_audit(DeletionAuditEntry(
                operation="client_purge",
                target_type="client",
                target_id=client_id,
                reason=grant.deletion_reason,
                environment=grant.environment.value,
                at=grant.now(),
            ))
        return total

    def purge_therapist(self, grant: AccessGrant, therapist_id: str) -> int:
        """Delete every partition of ``therapist_id``.  Therapists live in the app database, so no
        foreign-key cascade can do this; deleteAccount's unlink path must call it."""
        _require_deletion(grant)
        with self._transaction("purge") as tx:
            total = sum(tx.drop_partition(s) for s in sorted(
                tx.partitions_for(therapist_id=therapist_id),
                key=lambda s: (s.therapist_id, s.client_id)
            ))
            tx.record_deletion_audit(DeletionAuditEntry(
                operation="therapist_purge",
                target_type="therapist",
                target_id=therapist_id,
                reason=grant.deletion_reason,
                environment=grant.environment.value,
                at=grant.now(),
            ))
        return total

    # -- audit and inspection -------------------------------------------------

    def log_access(self, grant: AccessGrant, audit: ContextAudit) -> None:
        _require_issued(grant)
        if grant.purpose is None or grant.scope is None:
            raise StoreAuthorizationError("access is logged under a context grant")
        if not isinstance(audit, ContextAudit):
            raise TypeError("log_access takes a ContextAudit")
        entry = AccessLogEntry(
            therapist_id=grant.scope.therapist_id, client_id=grant.scope.client_id,
            purpose=grant.purpose.value, environment=grant.environment.value,
            policy_version=audit.policy_version, facts_included=audit.total_included,
            facts_withheld=audit.total_withheld, at=grant.now(),
        )
        with self._transaction("rw") as tx:
            tx.log_access(entry)

    def access_log(self, grant: AccessGrant) -> tuple[AccessLogEntry, ...]:
        scope = _client_read_scope(grant)
        with self._transaction("rw") as tx:
            return tuple(tx.access_entries(scope))

    def _inspection_scope(self, grant: AccessGrant) -> GraphScope | None:
        _require_issued(grant)
        return None if grant.is_knowledge_ingestion else _client_read_scope(grant)

    def review_history(self, grant: AccessGrant, fact_id: str) -> tuple[ReviewRecord, ...]:
        scope = self._inspection_scope(grant)
        with self._transaction("rw") as tx:
            return tuple(tx.review_history(scope, fact_id))

    def ingest_run_of(self, grant: AccessGrant, fact_id: str) -> str | None:
        scope = self._inspection_scope(grant)
        with self._transaction("rw") as tx:
            return tx.run_of(scope, fact_id)

    def curation_log(self, grant: AccessGrant) -> tuple[Mapping[str, object], ...]:
        _require_issued(grant)
        if grant.deletion:
            raise StoreAuthorizationError("deletion grants cannot read")
        with self._transaction("rw") as tx:
            return tuple(tx.curations())


# --------------------------------------------------------------------------
# In-memory implementation
# --------------------------------------------------------------------------


@dataclass
class _Partition:
    """One (therapist, client) partition or the shared-knowledge partition.

    Records are canonical JSON strings, so nothing handed to a caller can
    mutate stored data; every read re-decodes and revalidates.
    """

    nodes: dict[str, str]
    edges: dict[str, str]
    reviews: dict[str, list[str]]          # fact key -> append-only review records
    runs: dict[str, str]                   # fact key -> ingest run id

    @classmethod
    def empty(cls) -> "_Partition":
        return cls({}, {}, {}, {})

    def copy(self) -> "_Partition":
        return _Partition(dict(self.nodes), dict(self.edges),
                          {k: list(v) for k, v in self.reviews.items()}, dict(self.runs))

    def fact_count(self) -> int:
        return len(self.nodes) + len(self.edges)


class _MemoryTransaction:
    """Works on staged copies; ``InMemoryGraphStore`` swaps them in only on success."""

    def __init__(self, store: "InMemoryGraphStore") -> None:
        self.partitions = {k: p.copy() for k, p in store._partitions.items()}
        self.knowledge_partition = store._knowledge.copy()
        self.curation_records = list(store._curations)
        self.access = list(store._access_log)
        self.deletion_audit = list(store._deletion_audit)
        self.runs = dict(store._runs)

    def _get(self, scope: GraphScope | None, create: bool = False) -> _Partition | None:
        if scope is None:
            return self.knowledge_partition
        key = (scope.therapist_id, scope.client_id)
        if create and key not in self.partitions:
            self.partitions[key] = _Partition.empty()
        return self.partitions.get(key)

    @staticmethod
    def _decode(partition: _Partition, raw: str, with_review: bool = True) -> GraphFact:
        record = loads(raw)
        history = partition.reviews.get(fact_key(record)) if with_review else None
        return record_to_fact(record, record_to_review(loads(history[-1])) if history else None)

    def _decode_all(
    self,
    partition: _Partition | None,
    *,
    with_review: bool = True,
) -> tuple[dict[str, GraphFact], dict[str, GraphFact]]:

     if partition is None:
        return {}, {}

     return (
        {
            k: self._decode(partition, partition.nodes[k], with_review)
            for k in sorted(partition.nodes)
        },
        {
            k: self._decode(partition, partition.edges[k], with_review)
            for k in sorted(partition.edges)
        },
    )

    def partition(self, scope, *, with_review: bool = True):
        return self._decode_all(
        self._get(scope),
        with_review=with_review,
    )

    def knowledge(self, *, with_review: bool = True):
        return self._decode_all(
        self.knowledge_partition,
        with_review=with_review,
    )

    def stored_fact(self, scope, key):
        partition = self._get(scope)
        raw = None if partition is None else (partition.nodes if key.startswith("node:") else partition.edges).get(key)
        return None if raw is None else self._decode(partition, raw, with_review=False)  # type: ignore[arg-type]

    def acquire_knowledge_boundary_lock(self) -> None:
        """No database lock is needed by the in-memory backend."""
        return None
    
    def client_text_overlap(self, texts):
        for key in sorted(self.partitions):
            nodes, edges = self._decode_all(self.partitions[key])
            for fact in [*nodes.values(), *edges.values()]:
                if {_normalize_text(t) for t in text_values(fact)} & texts:
                    return True
        return False

    def knowledge_in_use(self, node_ids):
        for partition in self.partitions.values():
            for raw in partition.edges.values():
                record = loads(raw)
                if {record["source_id"], record["target_id"]} & node_ids:
                    return True
        return False

    def record_run(self, scope, run):
        self.runs[f"{scope.therapist_id}|{scope.client_id}|{run.run_id}"] = run.kind

    def record_curation(self, run, curation, fact_ids):
        self.curation_records.append(dumps({
            "run_id": run.run_id, "curator_id": curation.curator_id, "method": curation.method,
            "attested_at": curation.attested_at.isoformat(), "facts": list(fact_ids),
        }))
        return len(self.curation_records)

    def put_fact(self, scope, fact, *, run_id, curation_ref):
        partition = self._get(scope, create=True)
        (partition.nodes if fact.is_node else partition.edges)[fact.fact_id] = dumps(fact_to_record(fact))  # type: ignore[union-attr]
        if run_id is not None:
            partition.runs[fact.fact_id] = run_id  # type: ignore[union-attr]

    def rewrite_provenance(self, scope, fact):
        check_provenance_rewrite(self.stored_fact(scope, fact.fact_id), fact)
        self.put_fact(scope, fact, run_id=None, curation_ref=None)   # run_id=None keeps the recorded run

    def delete_fact(self, scope, key):
        partition = self._get(scope)
        if partition is None:
            return
        (partition.nodes if key.startswith("node:") else partition.edges).pop(key, None)
        partition.reviews.pop(key, None)
        partition.runs.pop(key, None)

    def append_review(self, scope, key, review):
        self._get(scope).reviews.setdefault(key, []).append(dumps(review_to_record(review)))  # type: ignore[union-attr]

    def partitions_citing(self, source_type, source_id):
        found = []
        for (therapist_id, client_id), partition in sorted(self.partitions.items()):
            for raw in [*partition.nodes.values(), *partition.edges.values()]:
                if any((r["source_type"], r["source_id"]) == (source_type.value, source_id)
                       for r in loads(raw)["provenance"]):
                    found.append(GraphScope(therapist_id, client_id))
                    break
        return found

    def partitions_with_session(self, session_id):
        return [GraphScope(t, c) for (t, c), p in sorted(self.partitions.items())
                if any(loads(raw).get("session_id") == session_id for raw in [*p.nodes.values(), *p.edges.values()])]

    def partitions_for(self, *, client_id=None, therapist_id=None):
        return [GraphScope(t, c) for (t, c) in sorted(self.partitions)
                if (client_id is None or c == client_id) and (therapist_id is None or t == therapist_id)]

    def drop_partition(self, scope):
        partition = self.partitions.pop((scope.therapist_id, scope.client_id), None)
        return 0 if partition is None else partition.fact_count()

    def log_access(self, entry):
        self.access.append(entry)

    def access_entries(self, scope):
        return [e for e in self.access if (e.therapist_id, e.client_id) == (scope.therapist_id, scope.client_id)]

    def record_deletion_audit(self, entry):
        self.deletion_audit.append(entry)

    def review_history(self, scope, key):
        partition = self._get(scope)
        return [] if partition is None else [record_to_review(loads(r)) for r in partition.reviews.get(key, ())]

    def run_of(self, scope, key):
        partition = self._get(scope)
        return None if partition is None else partition.runs.get(key)

    def curations(self):
        return [loads(r) for r in self.curation_records]


class InMemoryGraphStore(StoreCore):
    """Reference implementation of ``GraphStore`` (deterministic, single process)."""

    def __init__(self, registry: SourceRegistry) -> None:
        super().__init__(registry)
        self._partitions: dict[tuple[str, str], _Partition] = {}
        self._knowledge = _Partition.empty()
        self._runs: dict[str, str] = {}
        self._curations: list[str] = []
        self._access_log: list[AccessLogEntry] = []
        self._deletion_audit: list[DeletionAuditEntry] = []

    @contextmanager
    def _transaction(self, role: str):
        tx = _MemoryTransaction(self)
        yield tx  # an exception propagates here and the staged copies are discarded (rollback)
        self._partitions = {k: p for k, p in tx.partitions.items() if p.fact_count()}
        self._knowledge = tx.knowledge_partition
        self._curations = tx.curation_records
        self._access_log = tx.access
        self._deletion_audit = tx.deletion_audit
        self._runs = tx.runs


__all__ = [
    "AccessLogEntry", "DeletionAuditEntry", "GraphStore", "InMemoryGraphStore", "InMemorySourceRegistry", "IngestRunInfo",
    "KnowledgeBoundaryError", "KnowledgeCuration", "MIN_BOUNDARY_TEXT_LENGTH", "NEVER_STORED_SOURCE_TYPES",
    "OWNERSHIP_EXEMPT_SOURCE_TYPES", "SourceOwner", "SourceOwnershipError", "SourceRegistry", "StoreAuthorizationError",
    "StoreCore", "StoreError", "StoreIntegrityError", "StoreTransaction", "StoreValidationError", "WriteResult",
]
