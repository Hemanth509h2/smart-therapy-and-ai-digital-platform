"""Normalize the synthetic ``graph_client_memory`` packages into canonical models.

The six STAAD test packages use five different field conventions.  This
module maps them onto the canonical ontology and models, conservatively:

* Every mapping is declared in a table below.  Anything not in a table is
  *flagged* as a ``NormalizationIssue`` and dropped or preserved verbatim.
* Dataset-specific corrections are explicit, reviewed entries in
  ``NODE_TYPE_OVERRIDES`` / ``NODE_REFUSALS`` — never label-based guesses.
* Source identifiers are preserved: each node/edge keeps its original id and
  type/relationship name, and a fixture ``SourceRef`` pointing at its file
  and line.  ``SourceRecord`` / ``Source`` rows become typed ``SourceRef``s
  (client record vs knowledge document) and their full metadata is kept in
  ``NormalizedPackage.source_records``.
* Client and knowledge memory stay separate.  A knowledge concept may not
  cite a client record, and a knowledge-to-knowledge edge found inside a
  client graph package is refused unless it cites a knowledge source.
* Output is always synthetic, in synthetic scopes, and never reviewed.

The normalizer only reads files: no writes, no database, standard library only.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass, field, replace
from datetime import date, datetime, timezone
from enum import Enum
from pathlib import Path
from types import MappingProxyType
from typing import Any, Iterable, Mapping

from .models import (
    Attribution,
    Derivation,
    GraphEdge,
    GraphFact,
    GraphNode,
    GraphScope,
    SourceRef,
    SourceType,
    deep_freeze,
    thaw,
    validate_edge_endpoints,
)
from .ontology import (
    NodeType,
    OntologyError,
    RelationshipType,
    is_allowed,
    is_causal_relationship_name,
    relationship_tokens,
)

DEFAULT_NORMALIZED_AT = datetime(2026, 1, 1, tzinfo=timezone.utc)

PACKAGE_KEYS: Mapping[str, str] = {
    "STAAD_ADHD_SLD": "adhd_sld",
    "STAAD_Anxiety": "anxiety",
    "STAAD_CBT": "cbt",
    "STAAD_DBT": "dbt",
    "STAAD_Depression": "depression",
    "STAAD_Intellectual_Disability": "intellectual_disability",
}


# --------------------------------------------------------------------------
# Issues and results
# --------------------------------------------------------------------------


class IssueSeverity(str, Enum):
    ERROR = "error"      # record dropped
    WARNING = "warning"  # record kept or converted, with a caveat
    INFO = "info"        # lossless conversion worth knowing about


class IssueCode(str, Enum):
    MISSING_SYNTHETIC_MARKER = "missing_synthetic_marker"
    NOT_MARKED_SYNTHETIC = "not_marked_synthetic"
    REAL_DATA_MARKER = "real_data_marker"
    PRODUCTION_ELIGIBLE_MARKER = "production_eligible_marker"
    DUPLICATE_RECORD_ID = "duplicate_record_id"
    ID_COLLISION = "id_collision"
    UNSUPPORTED_NODE_TYPE = "unsupported_node_type"
    NOT_A_GRAPH_FACT = "not_a_graph_fact"
    OVERRIDE_APPLIED = "override_applied"
    SCOPE_CONFLICT = "scope_conflict"
    AMBIGUOUS_SCOPE = "ambiguous_scope"
    SCOPE_UNRESOLVED = "scope_unresolved"
    UNSUPPORTED_RELATIONSHIP = "unsupported_relationship"
    APPROVAL_NOT_IMPORTED = "approval_not_imported"
    CAUSAL_RELATIONSHIP_REJECTED = "causal_relationship_rejected"
    CAUSAL_CLAIM_MARKER = "causal_claim_marker"
    UNSUPPORTED_COMBINATION = "unsupported_combination"
    KNOWLEDGE_EDGE_FROM_CLIENT_GRAPH = "knowledge_edge_from_client_graph"
    DANGLING_ENDPOINT = "dangling_endpoint"
    CROSS_SCOPE_EDGE = "cross_scope_edge"
    PROVENANCE_SCOPE_CONFLICT = "provenance_scope_conflict"
    PROVENANCE_CONVERTED = "provenance_converted"
    PROVENANCE_METADATA_PRESERVED = "provenance_metadata_preserved"
    SOURCE_NOT_IN_PACKAGE = "source_not_in_package"
    DUPLICATE_EDGE_MERGED = "duplicate_edge_merged"
    DUPLICATE_PROPERTY_CONFLICT = "duplicate_property_conflict"
    INVERSE_APPLIED = "inverse_applied"
    DERIVED_FROM_FIELD = "derived_from_field"
    REVIEW_CLAIM_NOT_TRUSTED = "review_claim_not_trusted"
    UNKNOWN_ATTRIBUTION = "unknown_attribution"
    UNATTRIBUTED_FACTS = "unattributed_facts"
    UNMAPPED_FIELD = "unmapped_field"
    INVALID_TIMESTAMP = "invalid_timestamp"
    MODEL_VALIDATION_FAILED = "model_validation_failed"


@dataclass(frozen=True)
class NormalizationIssue:
    severity: IssueSeverity
    code: IssueCode
    record: str
    message: str


@dataclass(frozen=True)
class NormalizedPackage:
    """Result of normalizing one package.  Read-only."""

    package_key: str
    package_dir: str
    convention: str
    node_file: str
    edge_file: str
    nodes: tuple[GraphNode, ...]
    edges: tuple[GraphEdge, ...]
    issues: tuple[NormalizationIssue, ...]
    stats: Mapping[str, int]
    source_records: Mapping[str, Any] = field(default_factory=lambda: MappingProxyType({}))

    @property
    def facts(self) -> tuple[GraphFact, ...]:
        return tuple(GraphFact(n) for n in self.nodes) + tuple(GraphFact(e) for e in self.edges)

    @property
    def scopes(self) -> frozenset[GraphScope]:
        return frozenset(n.scope for n in self.nodes if n.scope is not None)

    def issues_with(self, code: IssueCode) -> tuple[NormalizationIssue, ...]:
        return tuple(i for i in self.issues if i.code is code)

    def node(self, source_node_id: str) -> GraphNode | None:
        for n in self.nodes:
            if n.properties.get("source_node_id") == source_node_id:
                return n
        return None

    def edges_from(self, source_node_id: str) -> tuple[GraphEdge, ...]:
        node = self.node(source_node_id)
        return tuple(e for e in self.edges if node is not None and e.source_id == node.node_id)


# --------------------------------------------------------------------------
# Mapping tables
# --------------------------------------------------------------------------

#: raw node type -> (canonical type when client-specific, canonical type when knowledge)
NODE_TYPE_MAP: Mapping[str, tuple[NodeType | None, NodeType | None]] = {
    "Client": (NodeType.CLIENT, None),
    "Session": (NodeType.SESSION, None),
    "Goal": (NodeType.GOAL, None),
    "ClientGoal": (NodeType.GOAL, None),
    "Observation": (NodeType.OBSERVATION, None),
    "ObservedEvent": (NodeType.OBSERVATION, None),
    "ReportedExperience": (NodeType.REPORTED_EXPERIENCE, None),
    "Symptom": (NodeType.CLIENT_SYMPTOM, NodeType.SYMPTOM),
    "MoodOrSymptom": (NodeType.CLIENT_SYMPTOM, NodeType.SYMPTOM),
    "Context": (NodeType.CONTEXT, None),
    "Trigger": (NodeType.TRIGGER, None),
    "FunctionalImpact": (NodeType.FUNCTIONAL_IMPACT, NodeType.FUNCTIONAL_DOMAIN),
    "Behaviour": (NodeType.BEHAVIOUR, None),
    "AvoidanceBehaviour": (NodeType.BEHAVIOUR, None),
    "Situation": (NodeType.SITUATION, None),
    "Thought": (NodeType.THOUGHT, None),
    "Emotion": (NodeType.EMOTION, None),
    "Activity": (NodeType.ACTIVITY, None),
    "Intervention": (NodeType.CLIENT_INTERVENTION, NodeType.INTERVENTION),
    "Response": (NodeType.RESPONSE, None),
    "ProgressMeasure": (NodeType.PROGRESS_MEASURE, NodeType.MEASURE_DEFINITION),
    "Accommodation": (NodeType.SUPPORT_STRATEGY, NodeType.SUPPORT_APPROACH),
    "SupportStrategy": (NodeType.SUPPORT_STRATEGY, None),
    "SupportPreference": (NodeType.SUPPORT_PREFERENCE, None),
    "HealthConcern": (NodeType.HEALTH_CONCERN, None),
    "RiskEvent": (NodeType.RISK_EVENT, None),
    "Pattern": (NodeType.PATTERN_HYPOTHESIS, None),
    "PatternHypothesis": (NodeType.PATTERN_HYPOTHESIS, None),
    "Condition": (None, NodeType.CONDITION),
    "AnxietyPresentation": (None, NodeType.CONDITION_PRESENTATION),
    "SLDDomain": (None, NodeType.LEARNING_DOMAIN),
    "TherapyApproach": (None, NodeType.THERAPY_APPROACH),
    "SkillDomain": (None, NodeType.SKILL_DOMAIN),
    "ClinicalConcept": (None, NodeType.CLINICAL_CONCEPT),
    "KnowledgeRecord": (None, NodeType.KNOWLEDGE_RECORD),
}

#: Explicit, reviewed per-record corrections: (package, raw node id) -> (canonical type, reason).
#: Only knowledge types may be assigned here; overrides never invent a client.
NODE_TYPE_OVERRIDES: Mapping[tuple[str, str], tuple[NodeType, str]] = {
    ("dbt", "COMP-INDIVIDUAL"): (
        NodeType.THERAPY_COMPONENT,
        "typed 'Session' but is the DBT individual-therapy treatment component; it has no client",
    ),
    ("dbt", "COMP-SKILLS"): (
        NodeType.THERAPY_COMPONENT,
        "typed 'Session' but is the DBT skills-training treatment component; it has no client",
    ),
}

#: Explicit per-record refusals: (package, raw node id) -> reason.
NODE_REFUSALS: Mapping[tuple[str, str], str] = {
    ("dbt", "GUARD-LOCAL"): (
        "typed 'RiskEvent' but is a crisis-protocol guardrail; it belongs in the safety workflow "
        "configuration, not in client or knowledge memory"
    ),
}

PROVENANCE_NODE_TYPES = frozenset({"SourceRecord", "Source"})
PROVENANCE_RELATIONSHIPS = frozenset({"HAS_SOURCE", "RECORD_CITES_SOURCE"})
CONDITIONAL_PROVENANCE_RELATIONSHIPS = frozenset({"SUPPORTED_BY"})

_R = RelationshipType
_F, _T = False, True

#: normalized raw relationship -> candidate (canonical relationship, reverse); first valid wins.
RELATIONSHIP_MAP: Mapping[str, tuple[tuple[RelationshipType, bool], ...]] = {
    "HAS_CONDITION": ((_R.HAS_DOCUMENTED_CONDITION, _F),),
    "HAS_ANXIETY_PRESENTATION": ((_R.HAS_DOCUMENTED_CONDITION, _F),),
    "HAS_SLD_DOMAIN": ((_R.HAS_LEARNING_NEED, _F),),
    "HAS_SYMPTOM": ((_R.HAS_DOCUMENTED_SYMPTOM, _F),),
    "EXPERIENCES_FUNCTIONAL_IMPACT": ((_R.HAS_FUNCTIONAL_IMPACT, _F),),
    "HAS_GOAL": ((_R.HAS_GOAL, _F),),
    "CLIENT_HAS_GOAL": ((_R.HAS_GOAL, _F),),
    "WORKING_TOWARD": ((_R.HAS_GOAL, _F),),
    "HAS_SESSION": ((_R.HAS_SESSION, _F),),
    "CLIENT_HAS_SESSION": ((_R.HAS_SESSION, _F),),
    "BELONGS_TO": ((_R.HAS_SESSION, _T),),
    "HAS_CONTEXT": ((_R.HAS_CONTEXT, _F),),
    "ASSOCIATED_WITH_CONTEXT": ((_R.HAS_CONTEXT, _F),),
    "OCCURS_IN": ((_R.HAS_CONTEXT, _F),),
    "HAS_AVOIDANCE_BEHAVIOUR": ((_R.HAS_BEHAVIOUR, _F),),
    "HAS_ACCOMMODATION": ((_R.HAS_SUPPORT_STRATEGY, _F), (_R.USES_SUPPORT_APPROACH, _F)),
    "CONTAINS_OBSERVATION": ((_R.DOCUMENTS, _F),),
    "CONTAINS_REPORT": ((_R.DOCUMENTS, _F),),
    "DOCUMENTS": ((_R.DOCUMENTS, _F),),
    "SESSION_MENTIONS_SITUATION": ((_R.DOCUMENTS, _F),),
    "OBSERVED_DURING": ((_R.DOCUMENTS, _T), (_R.ADDRESSES_GOAL, _T)),
    "CONTAINS_ACTIVITY": ((_R.INCLUDES_ACTIVITY, _F),),
    "USES_INTERVENTION": ((_R.USES_INTERVENTION, _F),),
    "RECORDS_RESPONSE": ((_R.RECORDS_RESPONSE, _F),),
    "RESPONDED_WITH": ((_R.RECORDS_RESPONSE, _F),),
    "RECORDS_PROGRESS_MEASURE": ((_R.RECORDS_MEASURE, _F), (_R.USES_MEASURE, _F)),
    "INDICATES_SYMPTOM": ((_R.NOTES_SYMPTOM, _F),),
    "REPORTS_SYMPTOM": ((_R.NOTES_SYMPTOM, _F),),
    "REPORTS": ((_R.NOTES_SYMPTOM, _F),),
    "SHOWS_FUNCTIONAL_IMPACT": ((_R.ASSOCIATED_WITH_IMPACT, _F),),
    "ASSOCIATED_WITH_TRIGGER": ((_R.ASSOCIATED_WITH_TRIGGER, _F),),
    "MAY_INDICATE_TRIGGER": ((_R.ASSOCIATED_WITH_TRIGGER, _F),),
    "ASSOCIATED_WITH": ((_R.MAY_BE_ASSOCIATED_WITH, _F),),
    "MAY_BE_ASSOCIATED_WITH": ((_R.MAY_BE_ASSOCIATED_WITH, _F),),
    "RELATES_TO": ((_R.MAY_BE_ASSOCIATED_WITH, _F),),
    "MAY_FORM_PATTERN": ((_R.SUPPORTED_BY_EVIDENCE, _T),),
    "SUPPORTED_BY": ((_R.SUPPORTED_BY_EVIDENCE, _F),),
    "SITUATION_ASSOCIATED_WITH_THOUGHT": ((_R.SITUATION_INCLUDES, _F),),
    "SITUATION_ASSOCIATED_WITH_EMOTION": ((_R.SITUATION_INCLUDES, _F),),
    "SITUATION_ASSOCIATED_WITH_BEHAVIOUR": ((_R.SITUATION_INCLUDES, _F),),
    "TARGETS": ((_R.TARGETS, _F),),
    "TARGETS_SYMPTOM": ((_R.TARGETS, _F),),
    "SUPPORTS_GOAL": ((_R.TARGETS, _F),),
    "SUPPORTS": ((_R.TARGETS, _F),),
    "ADDRESSED_BY": ((_R.TARGETS, _T),),
    "APPROVED_FOR_USE_IN": ((_R.TARGETS, _F),),
    "TO_INTERVENTION": ((_R.RESPONSE_TO, _F),),
    "ASSOCIATED_WITH_ACTIVITY": ((_R.RESPONSE_TO, _F),),
    "SHOWS_CHANGE_IN": ((_R.NOTES_CHANGE_IN, _F),),
    "MEASURES_GOAL": ((_R.MEASURES, _F),),
    "MEASURES_FUNCTIONAL_IMPACT": ((_R.MEASURES, _F),),
    "HAS_SKILL_DOMAIN": ((_R.HAS_SKILL_DOMAIN, _F),),
    "INCLUDES_COMPONENT": ((_R.INCLUDES_COMPONENT, _F),),
}

#: Relationships whose approval meaning cannot be imported (no reviewer identity).
APPROVAL_RELATIONSHIPS = frozenset({"APPROVED_FOR_USE_IN"})

UNMAPPED_RELATIONSHIP_REASONS: Mapping[str, str] = {
    "PREFERS": "preference-to-strategy link has no canonical meaning; record the preference on the client",
}

#: Declared attribution values -> (attribution, derivation) for fixture rows.
ATTRIBUTION_MAP: Mapping[str, tuple[Attribution, Derivation]] = {
    "client_reported": (Attribution.CLIENT_REPORTED, Derivation.STRUCTURED_IMPORT),
    "informant_reported": (Attribution.INFORMANT_REPORTED, Derivation.STRUCTURED_IMPORT),
    "clinician_observed": (Attribution.CLINICIAN_OBSERVED, Derivation.STRUCTURED_IMPORT),
    "clinician_entered": (Attribution.CLINICIAN_ENTERED, Derivation.STRUCTURED_IMPORT),
    "system_summarized": (Attribution.SYSTEM_GENERATED, Derivation.STRUCTURED_IMPORT),
    "transcript_derived": (Attribution.UNKNOWN, Derivation.TRANSCRIPT_DERIVED),
}

_NODE_STRUCTURAL = frozenset({
    "node_id", "id", "entity_type", "node_type", "type", "label", "properties",
    "synthetic", "synthetic_example", "real_client_data", "production_eligible",
    "client_specific", "client_id", "session_id", "source_ids", "source_record_id",
    "timestamp", "session_date", "supporting_event_ids",
})
_EDGE_STRUCTURAL = frozenset({
    "edge_id", "source_id", "target_id", "source", "target", "from_node_id", "to_node_id",
    "from_node", "to_node", "relationship", "type", "edge_type", "synthetic",
    "synthetic_example", "real_client_data", "production_eligible", "causal_claim", "source_ids",
})
_PASSTHROUGH = frozenset({
    "note", "notes", "description", "content", "text_excerpt", "status", "clinical_status",
    "pattern_status", "supporting_session_count", "requires_review", "confidence", "domain",
    "goal_text", "client_reported_description", "client_reported_text", "client_reported_label",
    "preferred_language", "accessibility_preferences", "interpretation_note", "attribution",
    "source_type", "confidence_or_review_status", "review_status", "verified_status",
    "source_locator", "data_scope", "node_scope", "situation_id",
})
_REVIEW_FIELDS = ("confidence_or_review_status", "review_status", "verified_status")
_LABEL_FIELDS = (
    "label", "goal_text", "content", "client_reported_text", "client_reported_description",
    "client_reported_label", "description",
)
_CLIENT_SCOPE_MARKERS = {"synthetic_client_or_session_example", "synthetic_client_example"}
_KNOWLEDGE_SCOPE_MARKERS = {"schema_concept_used_in_synthetic_demo", "canonical_concept"}
_SAFE_ID = re.compile(r"[^A-Za-z0-9_.:\-]+")
_DATE_ONLY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def normalize_relationship_name(name: str) -> str:
    return "_".join(relationship_tokens(name))


# --------------------------------------------------------------------------
# Discovery and loading
# --------------------------------------------------------------------------


def default_datasets_root() -> Path:
    return Path(__file__).resolve().parent.parent / "staad_ai" / "datasets"


def package_key_for(path: Path) -> str:
    for part in path.parts:
        for prefix, key in PACKAGE_KEYS.items():
            if part.startswith(prefix):
                return key
    raise ValueError(f"no known STAAD package in path {path}")


def discover_packages(datasets_root: Path | None = None) -> dict[str, Path]:
    root = Path(datasets_root or default_datasets_root())
    found: dict[str, Path] = {}
    for directory in sorted(root.rglob("graph_client_memory")):
        if directory.is_dir():
            key = package_key_for(directory.relative_to(root))
            if key in found:
                raise ValueError(f"package {key} found twice: {found[key]} and {directory}")
            found[key] = directory
    return found


def _pick_file(directory: Path, kind: str) -> Path | None:
    for suffix in (".jsonl", ".json"):
        matches = sorted(p for p in directory.glob(f"*{kind}{suffix}") if "template" not in p.name)
        if matches:
            return matches[0]
    return None


def _load_rows(path: Path) -> list[tuple[int, dict[str, Any]]]:
    text = path.read_text(encoding="utf-8")
    if path.suffix == ".jsonl":
        rows = [(n, json.loads(line)) for n, line in enumerate(text.splitlines(), 1) if line.strip()]
    else:
        data = json.loads(text)
        if not isinstance(data, list):
            raise ValueError(f"{path.name}: expected a JSON array")
        rows = list(enumerate(data, 1))
    for n, row in rows:
        if not isinstance(row, dict):
            raise ValueError(f"{path.name}: row {n} is not an object")
    return rows


def detect_convention(node_row: Mapping[str, Any], edge_row: Mapping[str, Any]) -> str:
    if "properties" in node_row:
        node_style = "id/type/properties"
    elif "entity_type" in node_row and "node_scope" in node_row:
        node_style = "entity_type+node_scope"
    elif "entity_type" in node_row:
        node_style = "entity_type+client_specific"
    elif "node_type" in node_row:
        node_style = "node_type"
    else:
        node_style = "node_id/type+source_ids"
    if "relationship" in edge_row:
        edge_style = "source_id/relationship/target_id"
    elif "from_node_id" in edge_row or "from_node" in edge_row:
        edge_style = "edge_id/from/to/edge_type"
    else:
        edge_style = "source/target/type"
    return f"nodes[{node_style}] edges[{edge_style}]"


# --------------------------------------------------------------------------
# Normalization
# --------------------------------------------------------------------------


@dataclass
class _RawNode:
    raw_id: str
    raw_type: str
    line: int
    fields: dict[str, Any]
    from_properties: frozenset[str]


@dataclass
class _Mapped:
    raw: _RawNode
    node_type: NodeType
    scope: GraphScope | None
    session_id: str | None
    attachments: list[SourceRef] = field(default_factory=list)


class _Normalizer:
    def __init__(self, package_key: str, package_dir: str, normalized_at: datetime) -> None:
        if package_key not in PACKAGE_KEYS.values():
            raise ValueError(f"unknown package key {package_key!r}")
        self.dir = package_dir
        self.pkg = package_key
        self.at = normalized_at
        self.therapist_id = f"synthetic-therapist:{self.pkg}"
        self.issues: list[NormalizationIssue] = []
        self.stats: Counter[str] = Counter()
        self.unmapped_fields: Counter[str] = Counter()
        self.source_records: dict[str, Any] = {}
        self.used_edge_ids: set[str] = set()

    # -- helpers -----------------------------------------------------------

    def issue(self, severity: IssueSeverity, code: IssueCode, record: str, message: str) -> None:
        self.issues.append(NormalizationIssue(severity, code, record, message))

    def cid(self, raw_id: str) -> str:
        return f"synthetic:{self.pkg}:{_SAFE_ID.sub('-', str(raw_id))}"

    def fixture_ref(self, path: Path, line: int, raw_id: str, session_id: str | None = None) -> SourceRef:
        return SourceRef(
            source_type=SourceType.SYNTHETIC_FIXTURE,
            source_id=f"fixture:{self.pkg}:{path.stem}:{_SAFE_ID.sub('-', str(raw_id))}"[:200],
            session_id=session_id,
            locator=f"{path.name}#L{line}",
            synthetic=True,
        )

    def client_record_ref(self, raw_source_id: str, *, session_id: str | None) -> SourceRef:
        return SourceRef(source_type=SourceType.SYNTHETIC_CLIENT_RECORD, source_id=self.cid(raw_source_id),
                         session_id=session_id, synthetic=True)

    def knowledge_ref(self, raw_source_id: str, *, locator: str | None = None) -> SourceRef:
        return SourceRef(source_type=SourceType.KNOWLEDGE_DOCUMENT, source_id=self.cid(raw_source_id),
                         locator=locator[:200] if isinstance(locator, str) else None, synthetic=True)

    def check_markers(self, row: Mapping[str, Any], record: str, *, knowledge_hint: bool) -> bool:
        if row.get("real_client_data") is True:
            self.issue(IssueSeverity.ERROR, IssueCode.REAL_DATA_MARKER, record, "row claims real client data")
            return False
        if row.get("production_eligible") is True:
            self.issue(IssueSeverity.ERROR, IssueCode.PRODUCTION_ELIGIBLE_MARKER, record,
                       "row claims production eligibility")
            return False
        flags = [row[k] for k in ("synthetic", "synthetic_example") if k in row]
        if any(f is True for f in flags):
            return True
        if flags and knowledge_hint:
            self.stats["knowledge_concepts_marked_non_synthetic"] += 1
            return True
        code = IssueCode.NOT_MARKED_SYNTHETIC if flags else IssueCode.MISSING_SYNTHETIC_MARKER
        self.issue(IssueSeverity.ERROR, code, record, "row is not explicitly marked synthetic")
        return False

    def note_review_claims(self, row: Mapping[str, Any], record: str) -> None:
        for key in _REVIEW_FIELDS:
            value = row.get(key)
            if not isinstance(value, str):
                continue
            lowered = value.lower()
            claims = any(t in lowered for t in ("reviewed", "verified", "validated", "approved", "confirmed"))
            negated = any(t in lowered for t in ("unreviewed", "not_", "provisional", "illustrative"))
            if claims and not negated:
                self.issue(IssueSeverity.WARNING, IssueCode.REVIEW_CLAIM_NOT_TRUSTED, record,
                           f"{key}={value!r} kept as text; fact stays unreviewed (no reviewer identity)")

    def split_fields(self, row: Mapping[str, Any], structural: frozenset[str]) -> dict[str, Any]:
        props: dict[str, Any] = {}
        unmapped: dict[str, Any] = {}
        for key, value in row.items():
            if key in structural:
                continue
            if key in _PASSTHROUGH:
                props[key] = value
            else:
                unmapped[key] = value
                self.unmapped_fields[key] += 1
        if unmapped:
            props["unmapped"] = unmapped
        return props

    # -- nodes -------------------------------------------------------------

    def read_nodes(self, rows: list[tuple[int, dict[str, Any]]]) -> dict[str, _RawNode]:
        raws: dict[str, _RawNode] = {}
        for line, row in rows:
            fields = dict(row)
            from_props: set[str] = set()
            inner = fields.pop("properties", None)
            if isinstance(inner, Mapping):
                for key, value in inner.items():
                    if key not in fields:
                        fields[key] = value
                        from_props.add(key)
            raw_id = str(fields.get("node_id") or fields.get("id") or "")
            raw_type = str(fields.get("entity_type") or fields.get("node_type") or fields.get("type") or "")
            record = f"node {raw_id or '?'} (L{line})"
            if not raw_id or not raw_type:
                self.issue(IssueSeverity.ERROR, IssueCode.UNSUPPORTED_NODE_TYPE, record, "missing id or type")
                continue
            if raw_id in raws:
                self.issue(IssueSeverity.ERROR, IssueCode.DUPLICATE_RECORD_ID, record, "duplicate node id")
                continue
            for key in list(fields):
                if key.endswith("_id") and key not in ("client_id", "session_id", "situation_id") \
                        and fields[key] == raw_id and key in from_props:
                    fields.pop(key)
            raws[raw_id] = _RawNode(raw_id, raw_type, line, fields, frozenset(from_props))
        return raws

    def instance_scope(self, raw: _RawNode) -> str:
        f = raw.fields
        scope_marker = f.get("node_scope") or f.get("data_scope")
        if f.get("client_specific") is True or scope_marker in _CLIENT_SCOPE_MARKERS:
            return "client"
        if f.get("client_specific") is False or scope_marker in _KNOWLEDGE_SCOPE_MARKERS:
            return "knowledge"
        if f.get("client_id") or f.get("session_id"):
            return "client"
        return "unknown"

    def resolve_client(self, raw: _RawNode, raws: Mapping[str, _RawNode]) -> tuple[str | None, bool]:
        f = raw.fields
        if raw.raw_type == "Client":
            return raw.raw_id, False
        if f.get("client_id"):
            return str(f["client_id"]), False
        session = raws.get(str(f.get("session_id") or ""))
        if session and session.fields.get("client_id"):
            return str(session.fields["client_id"]), True
        clients = {r.raw_id for r in raws.values() if r.raw_type == "Client"}
        clients |= {str(r.fields["client_id"]) for r in raws.values() if r.fields.get("client_id")}
        if len(clients) == 1:
            return next(iter(clients)), True
        return None, False

    def map_nodes(self, raws: Mapping[str, _RawNode]) -> tuple[dict[str, _Mapped], dict[str, _RawNode]]:
        mapped: dict[str, _Mapped] = {}
        provenance_nodes: dict[str, _RawNode] = {}
        for raw in raws.values():
            record = f"node {raw.raw_id} ({raw.raw_type}, L{raw.line})"
            key = (self.pkg, raw.raw_id)
            scope_kind = self.instance_scope(raw)
            override = NODE_TYPE_OVERRIDES.get(key)
            if not self.check_markers(raw.fields, record,
                                      knowledge_hint=scope_kind == "knowledge" or override is not None):
                continue
            if key in NODE_REFUSALS:
                self.issue(IssueSeverity.ERROR, IssueCode.NOT_A_GRAPH_FACT, record, NODE_REFUSALS[key])
                continue
            if raw.raw_type in PROVENANCE_NODE_TYPES:
                provenance_nodes[raw.raw_id] = raw
                self.stats["provenance_nodes_converted"] += 1
                continue
            if override is not None:
                chosen, reason = override
                if chosen.is_client_scoped:
                    raise ValueError(f"override for {key} must target a knowledge type")
                self.issue(IssueSeverity.WARNING, IssueCode.OVERRIDE_APPLIED, record,
                           f"explicit override to {chosen.value}: {reason}")
                mapped[raw.raw_id] = _Mapped(raw, chosen, None, None)
                self.stats["overrides_applied"] += 1
                continue
            if raw.raw_type not in NODE_TYPE_MAP:
                self.issue(IssueSeverity.ERROR, IssueCode.UNSUPPORTED_NODE_TYPE, record,
                           f"no canonical mapping for type {raw.raw_type!r}")
                continue
            client_type, knowledge_type = NODE_TYPE_MAP[raw.raw_type]
            if scope_kind == "client":
                chosen = client_type
            elif scope_kind == "knowledge":
                chosen = knowledge_type
            elif client_type and knowledge_type:
                self.issue(IssueSeverity.ERROR, IssueCode.AMBIGUOUS_SCOPE, record,
                           f"{raw.raw_type} may be a client fact or a knowledge concept; dataset does not say")
                continue
            else:
                chosen = client_type or knowledge_type
            if chosen is None:
                other = "knowledge concept" if scope_kind == "client" else "client fact"
                self.issue(IssueSeverity.ERROR, IssueCode.SCOPE_CONFLICT, record,
                           f"dataset marks this {scope_kind}, but {raw.raw_type} is only defined as a {other}")
                continue

            scope = None
            session_id = None
            if chosen.is_client_scoped:
                raw_client, inferred = self.resolve_client(raw, raws)
                if raw_client is None:
                    self.issue(IssueSeverity.ERROR, IssueCode.SCOPE_UNRESOLVED, record,
                               f"{chosen.value} must belong to a client, but no client can be determined")
                    continue
                if inferred:
                    self.stats["scope_inferred_from_package_client"] += 1
                scope = GraphScope(therapist_id=self.therapist_id, client_id=self.cid(raw_client))
                if chosen is NodeType.SESSION:
                    session_id = self.cid(raw.raw_id)
                elif raw.fields.get("session_id"):
                    session_id = self.cid(raw.fields["session_id"])
            elif raw.fields.get("source_record_id"):
                self.issue(IssueSeverity.ERROR, IssueCode.PROVENANCE_SCOPE_CONFLICT, record,
                           "a knowledge concept cannot cite a client session record")
                continue
            mapped[raw.raw_id] = _Mapped(raw, chosen, scope, session_id)
        return mapped, provenance_nodes

    def node_assertion(self, m: _Mapped, record: str) -> tuple[Attribution, Derivation]:
        if m.node_type in (NodeType.CLIENT, NodeType.SESSION):
            return Attribution.RECORD_SYSTEM, Derivation.RECORD_LINKAGE
        if not m.node_type.is_client_scoped:
            return Attribution.KNOWLEDGE_SOURCE, Derivation.KNOWLEDGE_CURATION
        declared = m.raw.fields.get("attribution")
        if isinstance(declared, str):
            if declared in ATTRIBUTION_MAP:
                return ATTRIBUTION_MAP[declared]
            self.issue(IssueSeverity.WARNING, IssueCode.UNKNOWN_ATTRIBUTION, record,
                       f"attribution {declared!r} not recognised; left unknown")
            self.stats["unattributed_client_facts"] += 1
            return Attribution.UNKNOWN, Derivation.STRUCTURED_IMPORT
        if any(k.startswith("client_reported_") for k in m.raw.fields):
            return Attribution.CLIENT_REPORTED, Derivation.STRUCTURED_IMPORT
        self.stats["unattributed_client_facts"] += 1
        return Attribution.UNKNOWN, Derivation.STRUCTURED_IMPORT

    def parse_time(self, raw: _RawNode, record: str) -> tuple[datetime | None, date | None, dict[str, Any]]:
        """Return (observed_at, observed_date, extra properties) without inventing precision."""
        value = raw.fields.get("timestamp") or raw.fields.get("session_date")
        if not isinstance(value, str):
            return None, None, {}
        if _DATE_ONLY.match(value):
            try:
                return None, date.fromisoformat(value), {}
            except ValueError:
                pass
        try:
            parsed = datetime.fromisoformat(value)
        except ValueError:
            self.issue(IssueSeverity.WARNING, IssueCode.INVALID_TIMESTAMP, record,
                       f"cannot parse {value!r}; kept as text")
            return None, None, {"observed_text": value}
        if parsed.tzinfo is None:
            self.issue(IssueSeverity.WARNING, IssueCode.INVALID_TIMESTAMP, record,
                       f"{value!r} has no timezone; kept as text rather than assuming one")
            return None, None, {"observed_text": value}
        return parsed, None, {}

    def build_node(self, m: _Mapped, node_file: Path) -> GraphNode | None:
        raw = m.raw
        record = f"node {raw.raw_id} ({raw.raw_type}, L{raw.line})"
        self.note_review_claims(raw.fields, record)
        provenance = [self.fixture_ref(node_file, raw.line, raw.raw_id, m.session_id)]
        locator = raw.fields.get("source_locator")
        for source_id in raw.fields.get("source_ids") or ():
            provenance.append(self.knowledge_ref(str(source_id), locator=locator))
        if raw.fields.get("source_record_id"):
            provenance.append(self.client_record_ref(str(raw.fields["source_record_id"]), session_id=m.session_id))
        provenance.extend(m.attachments)

        props = self.split_fields(raw.fields, _NODE_STRUCTURAL)
        props.update({"source_node_id": raw.raw_id, "source_type_name": raw.raw_type, "source_package": self.pkg})
        if raw.fields.get("source_record_id"):
            props["source_record_id"] = raw.fields["source_record_id"]
        if raw.fields.get("supporting_event_ids"):
            props["supporting_event_ids"] = list(raw.fields["supporting_event_ids"])
        observed_at, observed_date, extra = self.parse_time(raw, record)
        props.update(extra)

        label = "Synthetic client" if m.node_type is NodeType.CLIENT else next(
            (str(raw.fields[k]) for k in _LABEL_FIELDS if raw.fields.get(k)), raw.raw_type)
        node_id = m.scope.client_id if m.node_type is NodeType.CLIENT else self.cid(raw.raw_id)  # type: ignore[union-attr]
        attribution, derivation = self.node_assertion(m, record)
        try:
            return GraphNode(
                node_id=node_id, node_type=m.node_type, label=label[:500], scope=m.scope,
                session_id=m.session_id, provenance=tuple(dict.fromkeys(provenance)),
                attribution=attribution, derivation=derivation, synthetic=True,
                observed_at=observed_at, observed_date=observed_date,
                created_at=self.at, updated_at=self.at, properties=props,
            )
        except (ValueError, TypeError, OntologyError, PermissionError) as exc:
            self.issue(IssueSeverity.ERROR, IssueCode.MODEL_VALIDATION_FAILED, record, str(exc))
            return None

    # -- provenance --------------------------------------------------------

    def preserve_source_record(self, raw: _RawNode, node_file: Path) -> None:
        canonical = self.cid(raw.raw_id)
        self.source_records[canonical] = {
            "source_node_id": raw.raw_id, "source_type_name": raw.raw_type,
            "source_package": self.pkg, "locator": f"{node_file.name}#L{raw.line}",
            "fields": dict(raw.fields),
        }
        self.issue(IssueSeverity.INFO, IssueCode.PROVENANCE_METADATA_PRESERVED, f"node {raw.raw_id}",
                   f"{raw.raw_type} metadata kept in source_records[{canonical!r}]")

    def provenance_kind(self, source_node: _RawNode) -> str:
        if source_node.raw_type == "SourceRecord" or self.instance_scope(source_node) == "client":
            return "client"
        return "knowledge"

    def edge_endpoints(self, row: Mapping[str, Any]) -> tuple[str, str, str]:
        source = row.get("source_id") or row.get("source") or row.get("from_node_id") or row.get("from_node")
        target = row.get("target_id") or row.get("target") or row.get("to_node_id") or row.get("to_node")
        rel = row.get("relationship") or row.get("type") or row.get("edge_type")
        return str(source or ""), str(rel or ""), str(target or "")

    def attach_provenance(self, rows, mapped, provenance_nodes) -> list:
        """First pass: convert provenance edges into typed SourceRefs.  Return the remaining edges."""
        remaining = []
        for line, row in rows:
            src, rel, tgt = self.edge_endpoints(row)
            key = normalize_relationship_name(rel)
            record = f"edge {row.get('edge_id') or f'L{line}'} {src} -[{rel}]-> {tgt}"
            is_provenance = key in PROVENANCE_RELATIONSHIPS or (
                key in CONDITIONAL_PROVENANCE_RELATIONSHIPS and tgt in provenance_nodes
            )
            if not is_provenance:
                remaining.append((line, row))
                continue
            if not self.check_markers(row, record, knowledge_hint=False):
                continue
            self.stats["provenance_edges_converted"] += 1
            subject = mapped.get(src)
            if subject is None:
                self.issue(IssueSeverity.WARNING, IssueCode.DANGLING_ENDPOINT, record,
                           "provenance subject was not normalized; source link dropped")
                continue
            source_node = provenance_nodes.get(tgt)
            if source_node is None:
                if key != "RECORD_CITES_SOURCE":
                    self.issue(IssueSeverity.ERROR, IssueCode.SOURCE_NOT_IN_PACKAGE, record,
                               f"source {tgt!r} is not in this package, so it cannot be classified "
                               "as a client record or a knowledge document")
                    continue
                kind = "knowledge"
                self.issue(IssueSeverity.INFO, IssueCode.SOURCE_NOT_IN_PACKAGE, record,
                           f"cited source {tgt!r} is not in this package; identifier kept as a knowledge citation")
            else:
                kind = self.provenance_kind(source_node)
            if kind == "client" and not subject.node_type.is_client_scoped:
                self.issue(IssueSeverity.ERROR, IssueCode.PROVENANCE_SCOPE_CONFLICT, record,
                           "a client-session source cannot be provenance for a shared knowledge concept")
                continue
            if kind == "client":
                subject.attachments.append(self.client_record_ref(tgt, session_id=subject.session_id))
            else:
                register_ids = list(source_node.fields.get("source_ids") or ()) if source_node else []
                locator = source_node.fields.get("source_locator") if source_node else None
                for register_id in register_ids or [tgt]:
                    subject.attachments.append(self.knowledge_ref(str(register_id), locator=locator))
            self.issue(IssueSeverity.INFO, IssueCode.PROVENANCE_CONVERTED, record,
                       f"converted to a {kind} SourceRef on the subject node")
        return remaining

    # -- edges -------------------------------------------------------------

    def build_edges(self, rows, nodes_by_raw: Mapping[str, GraphNode], edge_file: Path,
                    has_client_scope: bool) -> list[GraphEdge]:
        edges: dict[tuple[str, RelationshipType, str], GraphEdge] = {}
        used_ids = self.used_edge_ids

        def drop() -> None:
            self.stats["dropped_edges"] += 1

        for line, row in rows:
            src, rel, tgt = self.edge_endpoints(row)
            raw_edge_id = str(row.get("edge_id") or f"edge-L{line}")
            record = f"edge {raw_edge_id} {src} -[{rel}]-> {tgt}"
            if not self.check_markers(row, record, knowledge_hint=False):
                drop()
                continue
            if row.get("causal_claim") is True:
                self.issue(IssueSeverity.ERROR, IssueCode.CAUSAL_CLAIM_MARKER, record, "edge asserts causation")
                drop()
                continue
            if is_causal_relationship_name(rel):
                self.issue(IssueSeverity.ERROR, IssueCode.CAUSAL_RELATIONSHIP_REJECTED, record,
                           f"{rel!r} expresses causation; not representable in the ontology")
                drop()
                continue
            key = normalize_relationship_name(rel)
            candidates = RELATIONSHIP_MAP.get(key)
            if not candidates:
                self.issue(IssueSeverity.ERROR, IssueCode.UNSUPPORTED_RELATIONSHIP, record,
                           UNMAPPED_RELATIONSHIP_REASONS.get(key, "no canonical mapping"))
                drop()
                continue
            s_node, t_node = nodes_by_raw.get(src), nodes_by_raw.get(tgt)
            if s_node is None or t_node is None:
                missing = [x for x, n in ((src, s_node), (tgt, t_node)) if n is None]
                self.issue(IssueSeverity.ERROR, IssueCode.DANGLING_ENDPOINT, record,
                           f"endpoint(s) {missing} were not normalized")
                drop()
                continue
            choice = None
            for canonical, reverse in candidates:
                a, b = (t_node, s_node) if reverse else (s_node, t_node)
                if is_allowed(a.node_type, canonical, b.node_type):
                    choice = (canonical, reverse, a, b)
                    break
            if choice is None:
                options = ", ".join(c.value for c, _ in candidates)
                self.issue(IssueSeverity.ERROR, IssueCode.UNSUPPORTED_COMBINATION, record,
                           f"{s_node.node_type.value} -> {t_node.node_type.value} not allowed for {options}")
                drop()
                continue
            canonical, reverse, a, b = choice
            knowledge_edge = not a.node_type.is_client_scoped and not b.node_type.is_client_scoped
            if knowledge_edge and has_client_scope and not row.get("source_ids"):
                self.issue(IssueSeverity.ERROR, IssueCode.KNOWLEDGE_EDGE_FROM_CLIENT_GRAPH, record,
                           "a concept-to-concept link found in client memory has no knowledge source; "
                           "it would leak client-derived content into shared knowledge")
                drop()
                continue
            scopes = {n.scope for n in (a, b) if n.scope is not None}
            if len(scopes) > 1:
                self.issue(IssueSeverity.ERROR, IssueCode.CROSS_SCOPE_EDGE, record, "endpoints in different scopes")
                drop()
                continue
            if reverse:
                self.issue(IssueSeverity.INFO, IssueCode.INVERSE_APPLIED, record,
                           f"stored as {a.properties['source_node_id']} -[{canonical.value}]-> "
                           f"{b.properties['source_node_id']}")
            if key in APPROVAL_RELATIONSHIPS:
                self.issue(IssueSeverity.WARNING, IssueCode.APPROVAL_NOT_IMPORTED, record,
                           f"link kept as {canonical.value}; approval is not imported (no reviewer identity)")
            self.note_review_claims(row, record)
            provenance = [self.fixture_ref(edge_file, line, raw_edge_id)]
            provenance += [self.knowledge_ref(str(s)) for s in row.get("source_ids") or ()]
            props = self.split_fields(row, _EDGE_STRUCTURAL)
            props.update({"source_edge_ids": [raw_edge_id], "source_relationships": [rel],
                          "source_package": self.pkg})
            dedupe_key = (a.node_id, canonical, b.node_id)
            existing = edges.get(dedupe_key)
            if existing is not None:
                edges[dedupe_key] = self.merge_edges(existing, provenance, props, raw_edge_id, rel, record)
                continue
            edge_id = f"synthetic:{self.pkg}:{_SAFE_ID.sub('-', raw_edge_id)}"
            if edge_id in used_ids:
                self.issue(IssueSeverity.ERROR, IssueCode.ID_COLLISION, record,
                           f"canonical edge id {edge_id!r} already used by another edge")
                drop()
                continue
            edge = self.make_edge(edge_id, canonical, a, b, provenance, props, record)
            if edge is None:
                drop()
                continue
            used_ids.add(edge_id)
            edges[dedupe_key] = edge
        return list(edges.values())

    def merge_edges(self, existing: GraphEdge, provenance, props, raw_edge_id, rel, record) -> GraphEdge:
        merged = thaw(existing.properties)
        merged["source_edge_ids"] = [*merged["source_edge_ids"], raw_edge_id]
        merged["source_relationships"] = [*merged["source_relationships"], rel]
        conflicts = merged.get("conflicting_properties", {})
        for key, value in props.items():
            if key in ("source_edge_ids", "source_relationships", "source_package"):
                continue
            if key not in merged:
                merged[key] = value
            elif merged[key] != value:
                conflicts.setdefault(key, [merged[key]]).append(value)
                self.issue(IssueSeverity.WARNING, IssueCode.DUPLICATE_PROPERTY_CONFLICT, record,
                           f"property {key!r} differs between merged edges; both values kept")
        if conflicts:
            merged["conflicting_properties"] = conflicts
        self.issue(IssueSeverity.INFO, IssueCode.DUPLICATE_EDGE_MERGED, record,
                   f"same canonical edge as {merged['source_edge_ids'][0]}; provenance and properties merged")
        self.stats["merged_duplicate_edges"] += 1
        return replace(existing, provenance=tuple(dict.fromkeys([*existing.provenance, *provenance])),
                       properties=merged)

    def make_edge(self, edge_id, rel, a: GraphNode, b: GraphNode, provenance, props, record) -> GraphEdge | None:
        anchors = (NodeType.CLIENT, NodeType.SESSION)
        if a.node_type in anchors and b.node_type in anchors:
            attribution, derivation = Attribution.RECORD_SYSTEM, Derivation.RECORD_LINKAGE
        elif not a.node_type.is_client_scoped and not b.node_type.is_client_scoped:
            attribution, derivation = Attribution.KNOWLEDGE_SOURCE, Derivation.KNOWLEDGE_CURATION
        else:
            attribution, derivation = Attribution.UNKNOWN, Derivation.STRUCTURED_IMPORT
            self.stats["unattributed_client_edges"] += 1
        try:
            return GraphEdge(
                edge_id=edge_id, relationship=rel,
                source_id=a.node_id, source_type=a.node_type, target_id=b.node_id, target_type=b.node_type,
                scope=a.scope or b.scope, provenance=tuple(dict.fromkeys(provenance)),
                attribution=attribution, derivation=derivation, synthetic=True,
                created_at=self.at, updated_at=self.at, properties=props,
            )
        except (ValueError, TypeError, OntologyError, PermissionError) as exc:
            self.issue(IssueSeverity.ERROR, IssueCode.MODEL_VALIDATION_FAILED, record, str(exc))
            return None

    def derive_evidence_edges(self, nodes_by_raw, node_file: Path) -> list[GraphEdge]:
        derived = []
        for raw_id, node in nodes_by_raw.items():
            if node.node_type is not NodeType.PATTERN_HYPOTHESIS:
                continue
            for event_id in node.properties.get("supporting_event_ids", ()):
                record = f"node {raw_id}.supporting_event_ids[{event_id}]"
                target = nodes_by_raw.get(event_id)
                if target is None:
                    self.issue(IssueSeverity.ERROR, IssueCode.DANGLING_ENDPOINT, record, "evidence not normalized")
                    continue
                if not is_allowed(node.node_type, RelationshipType.SUPPORTED_BY_EVIDENCE, target.node_type):
                    self.issue(IssueSeverity.ERROR, IssueCode.UNSUPPORTED_COMBINATION, record,
                               f"{target.node_type.value} cannot be pattern evidence")
                    continue
                line = int(str(node.provenance[0].locator).rsplit("#L", 1)[-1])
                provenance = [self.fixture_ref(node_file, line, f"{raw_id}.supporting_event_ids")]
                edge_id = f"synthetic:{self.pkg}:{_SAFE_ID.sub('-', raw_id)}.evidence.{_SAFE_ID.sub('-', event_id)}"
                if edge_id in self.used_edge_ids:
                    self.issue(IssueSeverity.ERROR, IssueCode.ID_COLLISION, record,
                               f"generated evidence edge id {edge_id!r} collides with an existing edge id; "
                               "evidence edge not created")
                    continue
                if any(e.source_id == node.node_id and e.target_id == target.node_id
                       and e.relationship is RelationshipType.SUPPORTED_BY_EVIDENCE for e in self.built_edges):
                    continue  # already linked by an explicit dataset edge
                edge = self.make_edge(
                    edge_id, RelationshipType.SUPPORTED_BY_EVIDENCE, node, target, provenance,
                    {"derived_from_field": "supporting_event_ids", "source_package": self.pkg}, record,
                )
                if edge is None:
                    continue
                self.used_edge_ids.add(edge_id)
                derived.append(edge)
                self.issue(IssueSeverity.INFO, IssueCode.DERIVED_FROM_FIELD, record,
                           "SUPPORTED_BY_EVIDENCE edge created from the pattern's own supporting_event_ids")
                self.stats["derived_edges"] += 1
        return derived

    # -- driver ------------------------------------------------------------

    def run(self, node_file: Path, node_rows, edge_file: Path, edge_rows) -> NormalizedPackage:
        if not node_rows or not edge_rows:
            raise ValueError(f"{self.dir}: node and edge files must not be empty")
        self.stats["raw_nodes"] = len(node_rows)
        self.stats["raw_edges"] = len(edge_rows)
        convention = detect_convention(node_rows[0][1], edge_rows[0][1])

        raws = self.read_nodes(node_rows)
        mapped, provenance_nodes = self.map_nodes(raws)
        for raw in provenance_nodes.values():
            self.preserve_source_record(raw, node_file)
        remaining = self.attach_provenance(edge_rows, mapped, provenance_nodes)

        nodes_by_raw: dict[str, GraphNode] = {}
        canonical_owner: dict[str, str] = {}
        for raw_id, m in mapped.items():
            node = self.build_node(m, node_file)
            if node is None:
                continue
            if node.node_id in canonical_owner:
                self.issue(IssueSeverity.ERROR, IssueCode.ID_COLLISION,
                           f"node {raw_id} ({m.raw.raw_type}, L{m.raw.line})",
                           f"canonical id {node.node_id!r} collides with raw id {canonical_owner[node.node_id]!r}")
                continue
            canonical_owner[node.node_id] = raw_id
            nodes_by_raw[raw_id] = node

        has_client_scope = any(n.scope is not None for n in nodes_by_raw.values())
        edges = self.build_edges(remaining, nodes_by_raw, edge_file, has_client_scope)
        self.built_edges = list(edges)
        edges += self.derive_evidence_edges(nodes_by_raw, node_file)

        by_id = {n.node_id: n for n in nodes_by_raw.values()}
        for edge in edges:
            validate_edge_endpoints(edge, by_id[edge.source_id], by_id[edge.target_id])

        for name, count in sorted(self.unmapped_fields.items()):
            self.issue(IssueSeverity.INFO, IssueCode.UNMAPPED_FIELD, f"field {name}",
                       f"{count} record(s): no canonical field; preserved under properties['unmapped']")
        unattributed = self.stats["unattributed_client_facts"] + self.stats["unattributed_client_edges"]
        if unattributed:
            self.issue(IssueSeverity.WARNING, IssueCode.UNATTRIBUTED_FACTS, self.pkg,
                       f"{unattributed} client fact(s) have no declared attribution; kept, but "
                       "policy keeps them out of prompt and shared contexts")

        self.stats["nodes"] = len(nodes_by_raw)
        self.stats["edges"] = len(edges)
        self.stats["dropped_nodes"] = self.stats["raw_nodes"] - len(nodes_by_raw) - len(provenance_nodes)
        for severity in IssueSeverity:
            self.stats[f"issues_{severity.value}"] = sum(1 for i in self.issues if i.severity is severity)

        return NormalizedPackage(
            package_key=self.pkg, package_dir=self.dir, convention=convention,
            node_file=node_file.name, edge_file=edge_file.name,
            nodes=tuple(nodes_by_raw.values()), edges=tuple(edges),
            issues=tuple(self.issues), stats=MappingProxyType(dict(self.stats)),
            source_records=deep_freeze(self.source_records, "source_records"),
        )


def normalize_package(memory_dir: Path, *, normalized_at: datetime = DEFAULT_NORMALIZED_AT) -> NormalizedPackage:
    """Normalize one ``graph_client_memory`` directory (read-only)."""
    memory_dir = Path(memory_dir)
    node_file = _pick_file(memory_dir, "nodes")
    edge_file = _pick_file(memory_dir, "edges")
    if node_file is None or edge_file is None:
        raise FileNotFoundError(f"{memory_dir}: node or edge file missing")
    normalizer = _Normalizer(package_key_for(memory_dir), str(memory_dir), normalized_at)
    return normalizer.run(node_file, _load_rows(node_file), edge_file, _load_rows(edge_file))


def normalize_rows(
    package_key: str,
    node_rows: Iterable[Mapping[str, Any]],
    edge_rows: Iterable[Mapping[str, Any]],
    *,
    node_file: str = "nodes.jsonl",
    edge_file: str = "edges.jsonl",
    normalized_at: datetime = DEFAULT_NORMALIZED_AT,
) -> NormalizedPackage:
    """Normalize in-memory rows as if they came from ``node_file`` / ``edge_file`` (tests)."""
    nodes = [(n, dict(r)) for n, r in enumerate(node_rows, 1)]
    edges = [(n, dict(r)) for n, r in enumerate(edge_rows, 1)]
    normalizer = _Normalizer(package_key, f"<memory:{package_key}>", normalized_at)
    return normalizer.run(Path(node_file), nodes, Path(edge_file), edges)


def normalize_all(
    datasets_root: Path | None = None,
    *,
    normalized_at: datetime = DEFAULT_NORMALIZED_AT,
) -> dict[str, NormalizedPackage]:
    return {
        key: normalize_package(path, normalized_at=normalized_at)
        for key, path in discover_packages(datasets_root).items()
    }


def summarize(results: Iterable[NormalizedPackage]) -> str:
    """Plain-text summary: counts and codes only."""
    lines = []
    for pkg in results:
        s = pkg.stats
        codes = Counter(i.code.value for i in pkg.issues if i.severity is not IssueSeverity.INFO)
        lines.append(
            f"{pkg.package_key:24} {pkg.convention}\n"
            f"    raw {s.get('raw_nodes', 0)} nodes / {s.get('raw_edges', 0)} edges -> "
            f"{s.get('nodes', 0)} nodes / {s.get('edges', 0)} edges; "
            f"provenance converted: {s.get('provenance_nodes_converted', 0)} nodes, "
            f"{s.get('provenance_edges_converted', 0)} edges\n"
            f"    issues: {s.get('issues_error', 0)} error, {s.get('issues_warning', 0)} warning, "
            f"{s.get('issues_info', 0)} info; {dict(sorted(codes.items()))}"
        )
    return "\n".join(lines)


if __name__ == "__main__":  # pragma: no cover - manual inspection aid
    print(summarize(normalize_all().values()))
