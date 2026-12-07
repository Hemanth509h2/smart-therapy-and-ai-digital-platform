"""Typed, validated models for the STAAD longitudinal knowledge graph.

Every model validates itself on construction, so an invalid instance cannot
exist.  Models are immutable, including nested ``properties``; use
``dataclasses.replace`` to derive a modified copy, which re-runs validation.

Identity rule
-------------
``therapist_id`` is always ``ProfileTherapist.id`` (the id stored in every
HIPAA-database row).  The Firebase uid is never a graph key.  No field is
named ``*uid*``, and mappings or properties that carry one are rejected.

Assertion model (Phase 1.1)
---------------------------
Two separate fields describe a fact's epistemic status:

* ``attribution``: *who stated it* in the source (client, informant,
  clinician, an AI-generated document, a knowledge source, the record system).
* ``derivation``: *how it entered the graph* (record linkage, structured
  import, direct clinician entry, AI extraction, AI inference, knowledge
  curation, transcript).

Both are validated against provenance, so a fact cannot claim a stronger
status than its sources support.  For example, anything sourced from an
AI-written session report must be AI-derived, however much a therapist edited
the report.

Client / knowledge isolation
----------------------------
Knowledge facts (no scope) may cite only knowledge documents or fixture-file
pointers, never a client session, note, report or other client record.

Immutability and trust boundary (D10)
-------------------------------------
Frozen dataclasses and deep-frozen ``properties`` protect against *ordinary*
mutation and accidental aliasing.  They do not protect against hostile code
running in the same Python process: ``object.__setattr__``, ``ctypes`` or
access to private module attributes can bypass them.  These models are
correctness guarantees for trusted code, not a security sandbox.  The trust
boundary is the backend process that owns the data and the
``GraphAuthority`` (see ``policy``).

Serialization (N8): ``MappingProxyType`` properties make models and contexts
intentionally unpicklable.  See ``GraphContext`` for the safe rebuild-and-
revalidate pattern; never add a pickle path that skips validation.

Database independence
---------------------
Nothing here imports a database driver, ORM or graph engine.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import date, datetime
from enum import Enum
from types import MappingProxyType
from typing import Any, Iterable, Literal, Mapping, Union

from .ontology import (
    DIAGNOSTIC_RELATIONSHIPS,
    AccessClassification,
    NodeType,
    OntologyError,
    RelationshipType,
    edge_requires_scope,
    minimum_edge_access,
    parse_node_type,
    validate_relationship,
)


class ScopeError(ValueError):
    """Raised when a fact's (therapist, client) scope is missing or mismatched."""


class AssertionValidationError(ValueError):
    """Raised when attribution/derivation are inconsistent with provenance."""


# --------------------------------------------------------------------------
# Enumerations
# --------------------------------------------------------------------------


class SourceType(str, Enum):
    """Where a fact came from.  Mirrors STAAD source records."""

    CLIENT_PROFILE = "client_profile"                    # ProfileClient structured fields
    SESSION_RECORD = "session_record"                    # Session row (anchor metadata)
    SESSION_REPORT = "session_report"                    # SessionReport (LLM-written)
    THERAPIST_NOTE = "therapist_note"                    # TherapistNote (isPrivate applies)
    PROGRESS_NOTE = "progress_note"                      # ProgressNote (isPrivate applies)
    PROGRESS_METRIC = "progress_metric"                  # ProgressMetric
    PROGRESS_REPORT = "progress_report"                  # ProgressReport
    MODULE_EVENT = "module_event"                        # Firestore moduleEvents
    IN_CALL_NOTE = "in_call_note"                        # Firestore therapistNotes
    CLINICIAN_ENTRY = "clinician_entry"                  # entered directly by the clinician
    TRANSCRIPT = "transcript"                            # representable so it can be refused
    AI_INSIGHT = "ai_insight"                            # live copilot output
    KNOWLEDGE_DOCUMENT = "knowledge_document"            # reviewed reference material
    SYNTHETIC_FIXTURE = "synthetic_fixture"              # pointer to a test fixture file/line
    SYNTHETIC_CLIENT_RECORD = "synthetic_client_record"  # a fixture's stand-in client record


NOTE_SOURCE_TYPES = frozenset({SourceType.THERAPIST_NOTE, SourceType.PROGRESS_NOTE})
TRANSCRIPT_SOURCE_TYPES = frozenset({SourceType.TRANSCRIPT, SourceType.AI_INSIGHT})
#: Source documents written by a language model.  Editing does not change this.
AI_AUTHORED_SOURCE_TYPES = frozenset({SourceType.SESSION_REPORT, SourceType.AI_INSIGHT})
#: Sources written by a clinician (or the clinician's structured entries).
CLINICIAN_AUTHORED_SOURCE_TYPES = frozenset({
    SourceType.THERAPIST_NOTE, SourceType.PROGRESS_NOTE, SourceType.IN_CALL_NOTE,
    SourceType.CLIENT_PROFILE, SourceType.PROGRESS_METRIC, SourceType.CLINICIAN_ENTRY,
})
STRUCTURED_SOURCE_TYPES = frozenset({
    SourceType.PROGRESS_METRIC, SourceType.CLIENT_PROFILE, SourceType.MODULE_EVENT,
})
RECORD_SOURCE_TYPES = frozenset({SourceType.CLIENT_PROFILE, SourceType.SESSION_RECORD})
#: Fixture pointers stand in for any real source type in source-type checks.
FIXTURE_SOURCE_TYPES = frozenset({SourceType.SYNTHETIC_FIXTURE, SourceType.SYNTHETIC_CLIENT_RECORD})
SYNTHETIC_ONLY_SOURCE_TYPES = FIXTURE_SOURCE_TYPES
#: The only sources a shared knowledge fact may cite.
KNOWLEDGE_SAFE_SOURCE_TYPES = frozenset({SourceType.KNOWLEDGE_DOCUMENT, SourceType.SYNTHETIC_FIXTURE})
#: Sources that describe a specific client.
CLIENT_SOURCE_TYPES = frozenset(set(SourceType) - KNOWLEDGE_SAFE_SOURCE_TYPES)


class Attribution(str, Enum):
    """Who stated the fact in its source."""

    CLIENT_REPORTED = "client_reported"
    INFORMANT_REPORTED = "informant_reported"    # parent / teacher / support person
    CLINICIAN_OBSERVED = "clinician_observed"
    CLINICIAN_ENTERED = "clinician_entered"      # clinician assessment, plan or diagnosis
    SYSTEM_GENERATED = "system_generated"        # text written by a model
    RECORD_SYSTEM = "record_system"              # STAAD's own records (client, session rows)
    KNOWLEDGE_SOURCE = "knowledge_source"
    UNKNOWN = "unknown"


class Derivation(str, Enum):
    """How the fact entered the graph."""

    RECORD_LINKAGE = "record_linkage"            # anchor rows and anchor-to-anchor links
    STRUCTURED_IMPORT = "structured_import"      # copied from a structured field
    CLINICIAN_ENTRY = "clinician_entry"          # stated directly by the clinician
    AI_EXTRACTED = "ai_extracted"
    AI_INFERRED = "ai_inferred"
    KNOWLEDGE_CURATION = "knowledge_curation"
    TRANSCRIPT_DERIVED = "transcript_derived"    # representable so it can be refused
    UNKNOWN = "unknown"


AI_DERIVATIONS = frozenset({Derivation.AI_EXTRACTED, Derivation.AI_INFERRED})
CLINICIAN_ATTRIBUTIONS = frozenset({Attribution.CLINICIAN_OBSERVED, Attribution.CLINICIAN_ENTERED})
DIAGNOSTIC_DERIVATIONS = frozenset({
    Derivation.CLINICIAN_ENTRY, Derivation.STRUCTURED_IMPORT, Derivation.UNKNOWN,
})

#: The only real sources that may establish a diagnosis (D9): the clinician-
#: entered diagnosis field on ProfileClient, or a direct clinician entry.
#: Notes, metrics, in-call notes and reports are never sufficient.
DIAGNOSIS_SOURCE_TYPES = frozenset({SourceType.CLIENT_PROFILE, SourceType.CLINICIAN_ENTRY})

#: Who may be credited with a statement taken from a structured source (D6).
#: A module event records the client's own activity, so it can never become
#: a clinician observation, whatever the input claims.
SOURCE_ATTRIBUTIONS: Mapping[SourceType, frozenset[Attribution]] = MappingProxyType({
    SourceType.MODULE_EVENT: frozenset({Attribution.CLIENT_REPORTED, Attribution.UNKNOWN}),
    SourceType.PROGRESS_METRIC: frozenset({
        Attribution.CLINICIAN_ENTERED, Attribution.CLINICIAN_OBSERVED,
        Attribution.CLIENT_REPORTED, Attribution.INFORMANT_REPORTED, Attribution.UNKNOWN,
    }),
    SourceType.CLIENT_PROFILE: frozenset({
        Attribution.CLINICIAN_ENTERED, Attribution.RECORD_SYSTEM, Attribution.UNKNOWN,
    }),
})

#: Diagnostic-assessment wording (D9 / N3).
#:
#: What it is: a conservative *wording* filter.  AI-generated client facts and
#: pattern hypotheses must be phrased as documented observations ("reports
#: difficulty starting tasks"), never as assessments.  Any label or property
#: text containing assessment language — diagnostic terms, hedged attributions
#: ("possible", "likely", "probable", "suspected", "rule out", "indicative of",
#: "consistent with", "X-like presentation", "meets criteria", ...) — is refused,
#: so the extraction step must rephrase it or leave it for a clinician.
#:
#: What it is not: a diagnosis classifier.  It does not recognise condition
#: names, does not infer anything, and cannot catch every paraphrase or other
#: languages.  It deliberately over-blocks (e.g. "possible sleep disruption"),
#: because ambiguity is resolved by excluding the AI wording, not by guessing.
#: The authoritative control is structural: diagnoses exist only as
#: HAS_DOCUMENTED_CONDITION from a clinician source, and AI-derived edges may
#: not touch condition-level concepts (``DIAGNOSIS_ADJACENT_TYPES``).
DIAGNOSTIC_LANGUAGE = re.compile(
    r"(?:\b(?:diagnos\w*|disorders?|syndrome|comorbid\w*|"
    r"meets?\s+(?:the\s+)?(?:\w+\s+)?criteria|criteria\s+for|"
    r"possible|possibly|likely|probable|probably|suspected|suspect|presumed|presumptive|query|"
    r"rule\s*(?:s|d)?\s*out|r/o|"
    r"indicative\s+of|suggestive\s+of|suggests|consistent\s+with|compatible\s+with|in\s+keeping\s+with|"
    r"characteristic\s+of|typical\s+of|features\s+of|traits\s+of|signs\s+of|"
    r"suffers?\s+from|has\s+(?:an?\s+)?(?:\w+\s+)?condition|screen(?:s|ed)?\s+positive)\b)"
    r"|(?:\w-like\b)",
    re.IGNORECASE,
)

#: Knowledge types that stand for conditions.  AI-derived edges may not touch
#: them, so AI cannot attach a client fact to a condition-level concept.
DIAGNOSIS_ADJACENT_TYPES = frozenset({
    NodeType.CONDITION, NodeType.CONDITION_PRESENTATION, NodeType.CLINICAL_CONCEPT,
})


def _text_values(value: Any) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, Mapping):
        for inner in value.values():
            yield from _text_values(inner)
    elif isinstance(value, (list, tuple)):
        for inner in value:
            yield from _text_values(inner)


def diagnostic_language_hits(*texts: Any) -> list[str]:
    """Return the assessment phrases found in strings, mappings or sequences."""
    hits: list[str] = []
    for text in texts:
        for s in _text_values(text):
            hits.extend(m.group(0) for m in DIAGNOSTIC_LANGUAGE.finditer(s))
    return hits


class _Seal:
    """Proof that a GraphContext came from policy, bound to its exact contents (N2).

    A context whose fields differ from the binding (purpose, environment,
    scope, facts, reviews, timestamps, policy version) is refused, so
    ``dataclasses.replace`` cannot change what a context means.  Accident
    guard only; see the module docstring on in-process trust.
    """

    __slots__ = ("binding", "__weakref__")

    def __init__(self, binding: str) -> None:
        self.binding = binding


_SEALS: set[int] = set()


def _mint_seal(binding: str) -> _Seal:
    """Internal: used by ``policy.build_graph_context`` only."""
    import weakref

    seal = _Seal(binding)
    _SEALS.add(id(seal))
    weakref.finalize(seal, _SEALS.discard, id(seal))
    return seal


CONTEXT_ENVIRONMENTS = frozenset({"production", "test"})


class ReviewStatus(str, Enum):
    UNREVIEWED = "unreviewed"
    CONFIRMED = "confirmed"
    REJECTED = "rejected"


class ReviewerRole(str, Enum):
    CLINICIAN = "clinician"                  # owning therapist; client facts only
    KNOWLEDGE_CURATOR = "knowledge_curator"  # shared knowledge facts only


class ContextPurpose(str, Enum):
    """What a context will be used for.  Determines what it may contain."""

    AI_PROMPT = "ai_prompt"              # sent to a language model
    CLINICIAN_VIEW = "clinician_view"    # shown to the owning therapist (incl. review queue)
    SAFETY_REVIEW = "safety_review"      # human-led safety workflow; may include restricted
    SHARED_SUMMARY = "shared_summary"    # leaves the clinician (exports, client-facing)


ANCHOR_TYPES = frozenset({NodeType.CLIENT, NodeType.SESSION})

FORBIDDEN_PROPERTY_KEYS = frozenset({
    "therapist_uid", "therapistUid", "uid", "firebase_uid", "firebaseUid",
    "phone", "email", "parent_email", "parentEmail",
    "date_of_birth", "dateOfBirth", "dob", "name", "full_name", "fullName",
})

_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:\-]{0,199}$")
_SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")
MAX_LABEL_LENGTH = 500


def _check_id(value: Any, field_name: str) -> str:
    if not isinstance(value, str) or not _ID_PATTERN.match(value):
        raise ValueError(
            f"{field_name} must be 1-200 chars of [A-Za-z0-9_.:-] starting alphanumeric; got {value!r}"
        )
    return value


def _check_aware(value: datetime | None, field_name: str) -> None:
    if value is None:
        return
    if not isinstance(value, datetime):
        raise TypeError(f"{field_name} must be a datetime")
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError(f"{field_name} must be timezone-aware")


def _check_sha256(value: Any, field_name: str) -> None:
    if not isinstance(value, str) or not _SHA256_PATTERN.match(value):
        raise ValueError(f"{field_name} must be a lowercase hex SHA-256 digest")


def _coerce_enum(obj: Any, name: str, enum_type: type[Enum]) -> None:
    value = getattr(obj, name)
    if value is not None and not isinstance(value, enum_type):
        object.__setattr__(obj, name, enum_type(value))


# --------------------------------------------------------------------------
# Deep immutability and fingerprints
# --------------------------------------------------------------------------

_SCALARS = (str, int, float, bool, type(None))


def deep_freeze(value: Any, where: str = "properties") -> Any:
    """Return an immutable copy: mappings become read-only proxies, sequences tuples.

    Only JSON-like values are accepted.  Forbidden identifier keys are
    rejected at every depth.
    """
    if isinstance(value, Mapping):
        frozen = {}
        for key, inner in value.items():
            if not isinstance(key, str):
                raise TypeError(f"{where} keys must be strings")
            if key in FORBIDDEN_PROPERTY_KEYS:
                raise ValueError(f"{where} may not contain {key!r}")
            frozen[key] = deep_freeze(inner, f"{where}.{key}")
        return MappingProxyType(frozen)
    if isinstance(value, (list, tuple)):
        return tuple(deep_freeze(item, where) for item in value)
    if isinstance(value, _SCALARS):
        return value
    raise TypeError(f"{where} contains unsupported value type {type(value).__name__}")


def thaw(value: Any) -> Any:
    """Inverse of ``deep_freeze`` for serialization."""
    if isinstance(value, Mapping):
        return {k: thaw(v) for k, v in value.items()}
    if isinstance(value, tuple):
        return [thaw(v) for v in value]
    return value


def _digest(payload: Any) -> str:
    text = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# --------------------------------------------------------------------------
# Scope and provenance
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class GraphScope:
    """The (therapist, client) partition a client-scoped fact belongs to.

    ``therapist_id`` is ``ProfileTherapist.id``; ``client_id`` is
    ``ProfileClient.id``.  Scopes compare by both values.
    """

    therapist_id: str
    client_id: str

    def __post_init__(self) -> None:
        _check_id(self.therapist_id, "therapist_id")
        _check_id(self.client_id, "client_id")

    @classmethod
    def from_mapping(cls, data: Mapping[str, Any]) -> "GraphScope":
        """Build a scope from a request-like mapping; refuses Firebase uid keys."""
        bad = FORBIDDEN_PROPERTY_KEYS.intersection(data)
        if bad:
            raise ScopeError(f"scope must use therapist_id (ProfileTherapist.id); got {sorted(bad)}")
        try:
            return cls(therapist_id=data["therapist_id"], client_id=data["client_id"])
        except KeyError as exc:
            raise ScopeError(f"scope missing {exc.args[0]!r}") from None


@dataclass(frozen=True, kw_only=True)
class SourceRef:
    """Pointer to the record a fact was derived from.

    Holds identifiers, an optional locator and an optional content hash —
    never a copy of the source text.  ``edited_by_clinician`` records that a
    clinician edited an AI-written session report.  It is informational only
    and never upgrades the fact's derivation or review state.
    """

    source_type: SourceType
    source_id: str
    session_id: str | None = None
    locator: str | None = None
    content_hash: str | None = None
    is_private: bool | None = None
    edited_by_clinician: bool | None = None
    captured_at: datetime | None = None
    synthetic: bool = False

    def __post_init__(self) -> None:
        _coerce_enum(self, "source_type", SourceType)
        _check_id(self.source_id, "source_id")
        if self.session_id is not None:
            _check_id(self.session_id, "session_id")
        if self.locator is not None and (not isinstance(self.locator, str) or len(self.locator) > 200):
            raise ValueError("locator must be a string of at most 200 characters")
        if self.content_hash is not None:
            _check_sha256(self.content_hash, "content_hash")
        elif self.source_type in AI_AUTHORED_SOURCE_TYPES:
            # D1: without a hash, regeneration or editing of the source is undetectable.
            raise ValueError(f"{self.source_type.value} sources require a content_hash")
        if self.is_private is not None and not isinstance(self.is_private, bool):
            raise TypeError("is_private must be a bool or None")
        if self.is_private is True and self.source_type not in NOTE_SOURCE_TYPES:
            raise ValueError(f"is_private applies only to note sources, not {self.source_type.value}")
        if self.edited_by_clinician is not None and self.source_type is not SourceType.SESSION_REPORT:
            raise ValueError("edited_by_clinician applies only to session reports")
        _check_aware(self.captured_at, "captured_at")
        if self.source_type in SYNTHETIC_ONLY_SOURCE_TYPES and not self.synthetic:
            raise ValueError(f"{self.source_type.value} sources must be marked synthetic")

    @property
    def is_private_note(self) -> bool:
        """Fail closed: a note whose privacy is unknown is treated as private."""
        return self.source_type in NOTE_SOURCE_TYPES and self.is_private is not False

    @property
    def is_transcript_derived(self) -> bool:
        return self.source_type in TRANSCRIPT_SOURCE_TYPES

    @property
    def is_client_specific(self) -> bool:
        return self.source_type in CLIENT_SOURCE_TYPES or self.session_id is not None

    def fingerprint_payload(self) -> dict[str, Any]:
        return {
            "type": self.source_type.value, "id": self.source_id, "session": self.session_id,
            "locator": self.locator, "hash": self.content_hash, "private": self.is_private,
            "edited": self.edited_by_clinician, "synthetic": self.synthetic,
        }


@dataclass(frozen=True, kw_only=True)
class ReviewRecord:
    """A human review decision, bound to the exact content that was reviewed.

    ``fact_fingerprint`` covers the fact's content and provenance (including
    source content hashes).  If either changes, the review is stale.  For a
    pattern hypothesis, ``evidence_ids`` and ``evidence_fingerprint`` record
    exactly which supporting facts the clinician reviewed.
    """

    decision: ReviewStatus
    reviewer_id: str
    reviewer_role: ReviewerRole
    reviewed_at: datetime
    fact_fingerprint: str
    evidence_ids: tuple[str, ...] = ()
    evidence_fingerprint: str | None = None

    def __post_init__(self) -> None:
        _coerce_enum(self, "decision", ReviewStatus)
        _coerce_enum(self, "reviewer_role", ReviewerRole)
        if self.decision is ReviewStatus.UNREVIEWED:
            raise ValueError("a review record must confirm or reject")
        _check_id(self.reviewer_id, "reviewer_id")
        _check_aware(self.reviewed_at, "reviewed_at")
        if self.reviewed_at is None:
            raise ValueError("reviewed_at is required")
        _check_sha256(self.fact_fingerprint, "fact_fingerprint")
        ids = tuple(self.evidence_ids)
        if list(ids) != sorted(set(ids)):
            raise ValueError("evidence_ids must be sorted and unique")
        for evidence_id in ids:
            _check_id(evidence_id, "evidence_ids")
        object.__setattr__(self, "evidence_ids", ids)
        if self.evidence_fingerprint is not None:
            _check_sha256(self.evidence_fingerprint, "evidence_fingerprint")
        if ids and self.evidence_fingerprint is None:
            raise ValueError("evidence_ids require an evidence_fingerprint")


# --------------------------------------------------------------------------
# Nodes and edges
# --------------------------------------------------------------------------


@dataclass(frozen=True, kw_only=True)
class _GraphElement:
    """Fields and validation shared by nodes and edges."""

    scope: GraphScope | None = None
    session_id: str | None = None
    provenance: tuple[SourceRef, ...] = ()
    attribution: Attribution = Attribution.UNKNOWN
    derivation: Derivation = Derivation.UNKNOWN
    review: ReviewRecord | None = None
    access: AccessClassification | None = None  # None -> the type's minimum
    synthetic: bool = False
    observed_at: datetime | None = None
    observed_date: date | None = None             # date-only observations, no invented time
    created_at: datetime
    updated_at: datetime
    properties: Mapping[str, Any] = field(default_factory=dict)

    # -- shared validation -------------------------------------------------

    def _validate_common(
        self,
        *,
        client_scoped: bool,
        anchor_only: bool,
        minimum: AccessClassification,
        diagnostic: bool = False,
        label: str | None = None,
        is_pattern: bool = False,
        diagnosis_adjacent: bool = False,
    ) -> None:
        _coerce_enum(self, "attribution", Attribution)
        _coerce_enum(self, "derivation", Derivation)
        _coerce_enum(self, "access", AccessClassification)
        if self.access is None:
            object.__setattr__(self, "access", minimum)
        elif self.access.rank < minimum.rank:
            raise ValueError(f"access must be >= {minimum.value}; got {self.access.value}")

        if not isinstance(self.provenance, tuple):
            object.__setattr__(self, "provenance", tuple(self.provenance))
        for ref in self.provenance:
            if not isinstance(ref, SourceRef):
                raise TypeError("provenance entries must be SourceRef instances")
        if self.review is not None and not isinstance(self.review, ReviewRecord):
            raise TypeError("review must be a ReviewRecord")

        object.__setattr__(self, "properties", deep_freeze(dict(self.properties or {})))

        if client_scoped:
            if not isinstance(self.scope, GraphScope):
                raise ScopeError("client-scoped facts require a GraphScope")
        else:
            if self.scope is not None:
                raise ScopeError("knowledge facts must not carry a client scope")
            if self.session_id is not None:
                raise ScopeError("knowledge facts must not carry a session_id")
            for ref in self.provenance:
                if ref.source_type not in KNOWLEDGE_SAFE_SOURCE_TYPES or ref.session_id is not None:
                    raise ScopeError(
                        f"knowledge facts may not cite client-specific sources ({ref.source_type.value})"
                    )
        if self.session_id is not None:
            _check_id(self.session_id, "session_id")

        for name in ("observed_at", "created_at", "updated_at"):
            _check_aware(getattr(self, name), name)
        if self.observed_date is not None:
            if isinstance(self.observed_date, datetime) or not isinstance(self.observed_date, date):
                raise TypeError("observed_date must be a date (not a datetime)")
            if self.observed_at is not None:
                raise ValueError("use observed_at or observed_date, not both")
        if self.updated_at < self.created_at:
            raise ValueError("updated_at must not be earlier than created_at")

        if not self.synthetic and any(ref.synthetic for ref in self.provenance):
            raise ValueError("a fact derived from synthetic sources must be marked synthetic")

        self._validate_assertion(
            client_scoped=client_scoped, anchor_only=anchor_only, diagnostic=diagnostic,
            label=label, requires_review=self.is_ai_generated or is_pattern,
        )
        if diagnosis_adjacent and self.is_ai_generated:
            raise AssertionValidationError(
                "AI-derived edges may not link to condition-level concepts; a clinician must make that link"
            )
        self._validate_review(client_scoped=client_scoped)

    def _validate_assertion(
        self,
        *,
        client_scoped: bool,
        anchor_only: bool,
        diagnostic: bool,
        label: str | None,
        requires_review: bool,
    ) -> None:
        attribution, derivation = self.attribution, self.derivation
        real = {r.source_type for r in self.provenance if r.source_type not in FIXTURE_SOURCE_TYPES}

        def fail(message: str) -> None:
            raise AssertionValidationError(message)

        if not client_scoped:
            if derivation is not Derivation.KNOWLEDGE_CURATION or attribution is not Attribution.KNOWLEDGE_SOURCE:
                fail("knowledge facts must be knowledge_source / knowledge_curation")
            return
        if derivation is Derivation.KNOWLEDGE_CURATION or attribution is Attribution.KNOWLEDGE_SOURCE:
            fail("client facts cannot use knowledge_source / knowledge_curation")

        if anchor_only != (derivation is Derivation.RECORD_LINKAGE):
            fail("record_linkage is required for, and limited to, client/session anchors and links between them")
        if (attribution is Attribution.RECORD_SYSTEM) != (derivation is Derivation.RECORD_LINKAGE):
            fail("record_system attribution goes only with record_linkage derivation")
        if derivation is Derivation.RECORD_LINKAGE and not real <= RECORD_SOURCE_TYPES:
            fail("record_linkage may cite only client-profile or session records")

        ai_authored = real & AI_AUTHORED_SOURCE_TYPES
        if ai_authored and derivation not in AI_DERIVATIONS | {Derivation.TRANSCRIPT_DERIVED}:
            fail(f"facts from AI-written sources ({sorted(t.value for t in ai_authored)}) must be AI-derived")
        if ai_authored and attribution in CLINICIAN_ATTRIBUTIONS:
            fail("an AI-written source cannot attribute a statement to the clinician")
        if derivation is Derivation.CLINICIAN_ENTRY and not real <= CLINICIAN_AUTHORED_SOURCE_TYPES:
            fail("clinician_entry may cite only clinician-authored sources")
        if derivation is Derivation.STRUCTURED_IMPORT and not real <= STRUCTURED_SOURCE_TYPES:
            fail("structured_import may cite only structured records (metrics, profile, module events)")

        for source_type in real:
            allowed = SOURCE_ATTRIBUTIONS.get(source_type)
            if allowed is not None and attribution not in allowed:
                fail(f"a {source_type.value} source cannot be attributed as {attribution.value}")

        if requires_review:
            unhashed = sorted({r.source_type.value for r in self.provenance
                               if r.source_type not in FIXTURE_SOURCE_TYPES and r.content_hash is None})
            if unhashed:
                fail(f"facts that need review must cite content-hashed sources; missing for {unhashed}")
            hits = diagnostic_language_hits(label, self.properties) if client_scoped else []
            if hits:
                fail("AI-generated facts and pattern hypotheses must be worded as observations, not "
                     f"assessments (found {sorted(set(h.lower() for h in hits))}); diagnoses enter only as "
                     "HAS_DOCUMENTED_CONDITION from a clinician source")

        if diagnostic:
            if derivation not in DIAGNOSTIC_DERIVATIONS:
                fail("diagnoses may never be AI-extracted or AI-inferred")
            if not real <= DIAGNOSIS_SOURCE_TYPES:
                fail("a diagnosis may cite only the client profile or a direct clinician entry; "
                     f"got {sorted(t.value for t in real - DIAGNOSIS_SOURCE_TYPES)}")
            if attribution not in (Attribution.CLINICIAN_ENTERED, Attribution.UNKNOWN):
                fail("a diagnosis must be attributed to a clinician")

    def _validate_review(self, *, client_scoped: bool) -> None:
        review = self.review
        if review is None:
            return
        if review.reviewed_at < self.created_at:
            raise ValueError("a review cannot precede the creation of the fact it reviews")
        if client_scoped:
            if review.reviewer_role is not ReviewerRole.CLINICIAN:
                raise PermissionError("client facts are reviewed only by the owning clinician")
            if review.reviewer_id != self.scope.therapist_id:  # type: ignore[union-attr]
                raise ScopeError("only the owning therapist (ProfileTherapist.id) may review a client fact")
        elif review.reviewer_role is not ReviewerRole.KNOWLEDGE_CURATOR:
            raise PermissionError("knowledge facts are reviewed only by a knowledge curator")

    # -- derived properties ------------------------------------------------

    @property
    def review_status(self) -> ReviewStatus:
        return ReviewStatus.UNREVIEWED if self.review is None else self.review.decision

    @property
    def is_ai_generated(self) -> bool:
        return self.derivation in AI_DERIVATIONS or self.attribution is Attribution.SYSTEM_GENERATED

    def _fingerprint_base(self) -> dict[str, Any]:
        return {
            "scope": [self.scope.therapist_id, self.scope.client_id] if self.scope else None,
            "session": self.session_id,
            "attribution": self.attribution.value,
            "derivation": self.derivation.value,
            "access": self.access.value if self.access else None,
            "synthetic": self.synthetic,
            "observed_at": self.observed_at.isoformat() if self.observed_at else None,
            "observed_date": self.observed_date.isoformat() if self.observed_date else None,
            "properties": thaw(self.properties),
            "provenance": sorted(
                (r.fingerprint_payload() for r in self.provenance),
                key=lambda p: json.dumps(p, sort_keys=True, default=str),
            ),
        }


@dataclass(frozen=True, kw_only=True)
class GraphNode(_GraphElement):
    """A node.  Client-scoped types require ``scope``; knowledge types forbid it."""

    node_id: str
    node_type: NodeType
    label: str

    def __post_init__(self) -> None:
        object.__setattr__(self, "node_type", parse_node_type(self.node_type))
        _check_id(self.node_id, "node_id")
        if not isinstance(self.label, str) or not self.label.strip():
            raise ValueError("label must be a non-empty string")
        if len(self.label) > MAX_LABEL_LENGTH:
            raise ValueError(f"label exceeds {MAX_LABEL_LENGTH} characters")
        if self.node_type is NodeType.SESSION:
            if self.session_id not in (None, self.node_id):
                raise ScopeError("Session node session_id must equal node_id")
            object.__setattr__(self, "session_id", self.node_id)
        self._validate_common(
            client_scoped=self.node_type.is_client_scoped,
            anchor_only=self.node_type in ANCHOR_TYPES,
            minimum=self.node_type.spec.minimum_access,
            label=self.label if self.node_type.is_client_scoped else None,
            is_pattern=self.node_type is NodeType.PATTERN_HYPOTHESIS,
        )
        if self.node_type is NodeType.CLIENT and self.node_id != self.scope.client_id:  # type: ignore[union-attr]
            raise ScopeError("Client node_id must equal scope.client_id")

    def fingerprint(self) -> str:
        """SHA-256 of everything a reviewer approves (excludes review and timestamps).

        Cached per instance: models are frozen and every change goes through
        ``dataclasses.replace``, which creates a new instance with no cache.
        """
        cached = self.__dict__.get("_fingerprint_cache")
        if cached is None:
            payload = self._fingerprint_base()
            payload.update(kind="node", id=self.node_id, type=self.node_type.value, label=self.label)
            cached = _digest(payload)
            self.__dict__["_fingerprint_cache"] = cached
        return cached


@dataclass(frozen=True, kw_only=True)
class GraphEdge(_GraphElement):
    """A directed, ontology-validated relationship.

    The edge records its endpoint types so it can be validated on its own;
    ``validate_edge_endpoints`` checks them against the actual nodes.  Its
    access floor is inherited from the endpoint types and the relationship.
    """

    edge_id: str
    relationship: RelationshipType
    source_id: str
    source_type: NodeType
    target_id: str
    target_type: NodeType

    def __post_init__(self) -> None:
        _check_id(self.edge_id, "edge_id")
        _check_id(self.source_id, "source_id")
        _check_id(self.target_id, "target_id")
        if self.source_id == self.target_id:
            raise OntologyError("self-referencing edges are not allowed")
        object.__setattr__(self, "source_type", parse_node_type(self.source_type))
        object.__setattr__(self, "target_type", parse_node_type(self.target_type))
        rel = validate_relationship(self.source_type, self.relationship, self.target_type)
        object.__setattr__(self, "relationship", rel)
        if self.session_id is not None and not edge_requires_scope(self.source_type, self.target_type):
            raise ScopeError("knowledge edges must not carry a session_id")
        self._validate_common(
            client_scoped=edge_requires_scope(self.source_type, self.target_type),
            anchor_only=self.source_type in ANCHOR_TYPES and self.target_type in ANCHOR_TYPES,
            minimum=minimum_edge_access(self.source_type, rel, self.target_type),
            diagnostic=rel in DIAGNOSTIC_RELATIONSHIPS,
            diagnosis_adjacent=bool({self.source_type, self.target_type} & DIAGNOSIS_ADJACENT_TYPES),
        )

    def fingerprint(self) -> str:
        """Cached like ``GraphNode.fingerprint``."""
        cached = self.__dict__.get("_fingerprint_cache")
        if cached is None:
            payload = self._fingerprint_base()
            payload.update(
                kind="edge", id=self.edge_id, relationship=self.relationship.value,
                source=[self.source_id, self.source_type.value], target=[self.target_id, self.target_type.value],
            )
            cached = _digest(payload)
            self.__dict__["_fingerprint_cache"] = cached
        return cached


def validate_edge_endpoints(edge: GraphEdge, source: GraphNode, target: GraphNode) -> None:
    """Check an edge against its real endpoint nodes.

    Raises if ids or types disagree, if a client-scoped endpoint lives in a
    different (therapist, client) partition, if synthetic and real data are
    mixed, or if the edge is less restricted than either endpoint.
    """
    if source.node_id != edge.source_id or target.node_id != edge.target_id:
        raise ValueError(f"edge {edge.edge_id} endpoints do not match the supplied nodes")
    if source.node_type is not edge.source_type or target.node_type is not edge.target_type:
        raise OntologyError(f"edge {edge.edge_id} endpoint types do not match the supplied nodes")
    for node in (source, target):
        if node.scope is not None and node.scope != edge.scope:
            raise ScopeError(f"edge {edge.edge_id} crosses scopes via node {node.node_id}")
        if node.access.rank > edge.access.rank:  # type: ignore[union-attr]
            raise ValueError(f"edge {edge.edge_id} is less restricted than endpoint {node.node_id}")
        if node.synthetic != edge.synthetic:
            raise ValueError(f"edge {edge.edge_id} mixes synthetic and non-synthetic data")
        if edge.is_ai_generated and node.scope is None and diagnostic_language_hits(node.label):
            # N3: AI may not attach a client fact to a concept named in condition-like terms.
            raise ValueError(f"AI-derived edge {edge.edge_id} links to a condition-like concept {node.node_id}")


# --------------------------------------------------------------------------
# Facts and context
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class GraphFact:
    """One assertion, a node or an edge, as evaluated by policy."""

    element: Union[GraphNode, GraphEdge]

    def __post_init__(self) -> None:
        if not isinstance(self.element, (GraphNode, GraphEdge)):
            raise TypeError("GraphFact wraps a GraphNode or GraphEdge")

    @property
    def kind(self) -> Literal["node", "edge"]:
        return "node" if isinstance(self.element, GraphNode) else "edge"

    @property
    def fact_id(self) -> str:
        if isinstance(self.element, GraphNode):
            return f"node:{self.element.node_id}"
        return f"edge:{self.element.edge_id}"

    @property
    def is_node(self) -> bool:
        return isinstance(self.element, GraphNode)

    @property
    def node(self) -> GraphNode:
        if not isinstance(self.element, GraphNode):
            raise TypeError(f"{self.fact_id} is not a node")
        return self.element

    @property
    def edge(self) -> GraphEdge:
        if not isinstance(self.element, GraphEdge):
            raise TypeError(f"{self.fact_id} is not an edge")
        return self.element

    @property
    def scope(self) -> GraphScope | None:
        return self.element.scope

    @property
    def session_id(self) -> str | None:
        """The fact's own session (never inferred from provenance)."""
        return self.element.session_id

    @property
    def provenance(self) -> tuple[SourceRef, ...]:
        return self.element.provenance

    @property
    def attribution(self) -> Attribution:
        return self.element.attribution

    @property
    def derivation(self) -> Derivation:
        return self.element.derivation

    @property
    def review(self) -> ReviewRecord | None:
        return self.element.review

    @property
    def review_status(self) -> ReviewStatus:
        return self.element.review_status

    @property
    def access(self) -> AccessClassification:
        return self.element.access  # type: ignore[return-value]

    @property
    def synthetic(self) -> bool:
        return self.element.synthetic

    @property
    def node_type(self) -> NodeType | None:
        return self.element.node_type if isinstance(self.element, GraphNode) else None

    @property
    def relationship(self) -> RelationshipType | None:
        return self.element.relationship if isinstance(self.element, GraphEdge) else None

    @property
    def touches_risk_event(self) -> bool:
        if isinstance(self.element, GraphNode):
            return self.element.node_type is NodeType.RISK_EVENT
        return NodeType.RISK_EVENT in (self.element.source_type, self.element.target_type)

    @property
    def needs_review(self) -> bool:
        """AI-generated facts and every pattern hypothesis need clinician review."""
        return self.element.is_ai_generated or self.node_type is NodeType.PATTERN_HYPOTHESIS

    def fingerprint(self) -> str:
        return self.element.fingerprint()


def evidence_fingerprint(evidence: Iterable[GraphFact]) -> str:
    """Fingerprint of a set of evidence facts (ids + content)."""
    return _digest(sorted([f.fact_id, f.fingerprint()] for f in evidence))


#: Access levels each purpose may contain.  Restricted never reaches a prompt.
PURPOSE_ACCESS: Mapping[ContextPurpose, frozenset[AccessClassification]] = MappingProxyType({
    ContextPurpose.AI_PROMPT: frozenset({AccessClassification.STANDARD, AccessClassification.SENSITIVE}),
    ContextPurpose.CLINICIAN_VIEW: frozenset({AccessClassification.STANDARD, AccessClassification.SENSITIVE}),
    ContextPurpose.SAFETY_REVIEW: frozenset(AccessClassification),
    ContextPurpose.SHARED_SUMMARY: frozenset({AccessClassification.STANDARD}),
})


def _review_payload(review: ReviewRecord | None) -> Any:
    if review is None:
        return None
    return [review.decision.value, review.reviewer_id, review.reviewer_role.value,
            review.reviewed_at.isoformat(), review.fact_fingerprint, list(review.evidence_ids),
            review.evidence_fingerprint]


def context_binding(
    *,
    scope: GraphScope,
    purpose: ContextPurpose,
    environment: str,
    facts: Iterable[GraphFact],
    policy_version: str,
    built_at: datetime,
) -> str:
    """Digest of everything a context means: who, why, where, when and exactly which facts.

    Includes each fact's content fingerprint *and* its review record, so no
    field of a sealed context can change without breaking the seal.
    """
    return _digest({
        "scope": [scope.therapist_id, scope.client_id],
        "purpose": ContextPurpose(purpose).value,
        "environment": environment,
        "policy_version": policy_version,
        "built_at": built_at.isoformat(),
        "facts": [[f.fact_id, f.fingerprint(), _review_payload(f.review)] for f in facts],
    })


@dataclass(frozen=True)
class GraphContext:
    """Policy-filtered graph content for one (therapist, client) scope and purpose.

    Create it only with ``policy.build_graph_context``.

    * Direct construction is refused (D4).
    * The seal is bound to the context's exact scope, purpose, environment,
      facts, reviews and timestamps (N2).  ``dataclasses.replace`` that
      changes *anything*, including purpose or environment, is refused rather
      than re-interpreted; to change purpose, build a new context from the
      underlying facts.
    * Every construction also re-runs the full policy content check,
      including pattern evidence and supersession (defence in depth).
    * ``environment`` records where the context was built ("production" or
      "test"); production contexts hold no synthetic facts and test contexts
      hold no real ones.

    Serialization (N8): facts hold ``MappingProxyType`` properties, so
    contexts are deliberately not picklable.  Never ship a context between
    processes as an object.  The safe pattern is to send fact *data* (plain
    JSON) to the trusted process that owns the authority, rebuild the
    ``GraphFact`` models (re-running model validation) and call
    ``build_graph_context`` there with a fresh grant.

    Carries no counts of withheld facts, so it cannot reveal that restricted
    facts exist.  Withholding statistics go to ``ContextAudit`` (audit log only).
    """

    scope: GraphScope
    purpose: ContextPurpose
    facts: tuple[GraphFact, ...]
    policy_version: str
    built_at: datetime
    environment: str
    _seal: object = field(default=None, repr=False, compare=False)

    def __post_init__(self) -> None:
        if not isinstance(self._seal, _Seal) or id(self._seal) not in _SEALS:
            raise PermissionError("GraphContext is created only by policy.build_graph_context")
        if not isinstance(self.scope, GraphScope):
            raise ScopeError("GraphContext requires a GraphScope")
        _coerce_enum(self, "purpose", ContextPurpose)
        if self.environment not in CONTEXT_ENVIRONMENTS:
            raise ValueError(f"environment must be one of {sorted(CONTEXT_ENVIRONMENTS)}")
        object.__setattr__(self, "facts", tuple(self.facts))
        _check_aware(self.built_at, "built_at")
        binding = context_binding(scope=self.scope, purpose=self.purpose, environment=self.environment,
                                  facts=self.facts, policy_version=self.policy_version, built_at=self.built_at)
        if self._seal.binding != binding:
            raise PermissionError("GraphContext fields differ from what policy sealed; build a new context instead")
        allowed = PURPOSE_ACCESS[self.purpose]
        seen: set[str] = set()
        for fact in self.facts:
            if not isinstance(fact, GraphFact):
                raise TypeError("GraphContext.facts must contain GraphFact instances")
            if fact.fact_id in seen:
                raise ValueError(f"duplicate fact {fact.fact_id}")
            seen.add(fact.fact_id)
            if fact.scope is not None and fact.scope != self.scope:
                raise ScopeError(f"{fact.fact_id} belongs to a different scope")
            if fact.access not in allowed:
                raise PermissionError(f"{fact.fact_id} ({fact.access.value}) not permitted for {self.purpose.value}")
            if self.purpose is not ContextPurpose.SAFETY_REVIEW and fact.touches_risk_event:
                raise PermissionError(f"{fact.fact_id} involves a risk event")
            if fact.synthetic != self.synthetic:
                raise ValueError(f"a {self.environment} context cannot hold "
                                 f"{'real' if self.synthetic else 'synthetic'} fact {fact.fact_id}")
        from .policy import validate_context_contents  # late import: policy depends on models

        validate_context_contents(self)

    @property
    def synthetic(self) -> bool:
        return self.environment == "test"

    @property
    def nodes(self) -> tuple[GraphNode, ...]:
        return tuple(f.node for f in self.facts if f.is_node)

    @property
    def edges(self) -> tuple[GraphEdge, ...]:
        return tuple(f.edge for f in self.facts if not f.is_node)

    @property
    def is_empty(self) -> bool:
        return not self.facts
