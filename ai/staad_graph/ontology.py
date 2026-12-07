"""Canonical ontology for the STAAD longitudinal knowledge graph.

The ontology is the single source of truth for which node types exist,
which relationship types exist, and which (source type, relationship,
target type) combinations are allowed.  It is deliberately closed: anything
not declared here is rejected.

Design rules encoded here:

* Node types are split into three categories.  ``CLIENT_ANCHOR`` and
  ``CLIENT_FACT`` nodes always belong to exactly one (therapist, client)
  partition.  ``KNOWLEDGE`` nodes are reusable terminology/guidance concepts
  and never carry client data.
* No relationship expresses causation.  Associations are named as
  associations ("ASSOCIATED_WITH_TRIGGER", "MAY_BE_ASSOCIATED_WITH") and
  temporal order is named as temporal order ("OCCURRED_BEFORE").  A module
  level self-check refuses to import if a causal name is ever added.
* Provenance is *not* modelled as nodes.  Source records are attached to
  nodes and edges as ``SourceRef`` values (see ``models.py``).

This module has no third-party dependencies and no database knowledge.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from enum import Enum
from typing import FrozenSet, Mapping


class OntologyError(ValueError):
    """Raised when a node type or relationship violates the ontology."""


class CausalRelationshipError(OntologyError):
    """Raised when a relationship name asserts causation."""


class NodeCategory(str, Enum):
    """Whether a node belongs to a client partition or to shared knowledge."""

    CLIENT_ANCHOR = "client_anchor"
    CLIENT_FACT = "client_fact"
    KNOWLEDGE = "knowledge"

    @property
    def is_client_scoped(self) -> bool:
        return self is not NodeCategory.KNOWLEDGE


class AccessClassification(str, Enum):
    """How widely a fact may be surfaced.  Ordered from least to most restricted."""

    STANDARD = "standard"
    SENSITIVE = "sensitive"
    RESTRICTED = "restricted"

    @property
    def rank(self) -> int:
        return _ACCESS_RANK[self]


_ACCESS_RANK = {
    AccessClassification.STANDARD: 0,
    AccessClassification.SENSITIVE: 1,
    AccessClassification.RESTRICTED: 2,
}


class NodeType(str, Enum):
    """Canonical node types."""

    # Client anchors
    CLIENT = "Client"
    SESSION = "Session"

    # Client-specific facts
    GOAL = "Goal"
    OBSERVATION = "Observation"
    REPORTED_EXPERIENCE = "ReportedExperience"
    CLIENT_SYMPTOM = "ClientSymptom"
    CONTEXT = "Context"
    TRIGGER = "Trigger"
    FUNCTIONAL_IMPACT = "FunctionalImpact"
    BEHAVIOUR = "Behaviour"
    SITUATION = "Situation"
    THOUGHT = "Thought"
    EMOTION = "Emotion"
    ACTIVITY = "Activity"
    CLIENT_INTERVENTION = "ClientIntervention"
    RESPONSE = "Response"
    PROGRESS_MEASURE = "ProgressMeasure"
    SUPPORT_STRATEGY = "SupportStrategy"
    SUPPORT_PREFERENCE = "SupportPreference"
    HEALTH_CONCERN = "HealthConcern"
    RISK_EVENT = "RiskEvent"
    PATTERN_HYPOTHESIS = "PatternHypothesis"

    # Knowledge-only concepts
    CONDITION = "Condition"
    CONDITION_PRESENTATION = "ConditionPresentation"
    SYMPTOM = "Symptom"
    FUNCTIONAL_DOMAIN = "FunctionalDomain"
    LEARNING_DOMAIN = "LearningDomain"
    INTERVENTION = "Intervention"
    THERAPY_APPROACH = "TherapyApproach"
    SKILL_DOMAIN = "SkillDomain"
    THERAPY_COMPONENT = "TherapyComponent"
    CLINICAL_CONCEPT = "ClinicalConcept"
    KNOWLEDGE_RECORD = "KnowledgeRecord"
    SUPPORT_APPROACH = "SupportApproach"
    MEASURE_DEFINITION = "MeasureDefinition"

    @property
    def spec(self) -> "NodeTypeSpec":
        return NODE_TYPE_SPECS[self]

    @property
    def category(self) -> NodeCategory:
        return NODE_TYPE_SPECS[self].category

    @property
    def is_client_scoped(self) -> bool:
        return self.category.is_client_scoped


class RelationshipType(str, Enum):
    """Canonical relationship types.  None of them asserts causation."""

    # Client anchor relationships
    HAS_SESSION = "HAS_SESSION"
    HAS_GOAL = "HAS_GOAL"
    HAS_DOCUMENTED_CONDITION = "HAS_DOCUMENTED_CONDITION"
    HAS_LEARNING_NEED = "HAS_LEARNING_NEED"
    HAS_DOCUMENTED_SYMPTOM = "HAS_DOCUMENTED_SYMPTOM"
    HAS_FUNCTIONAL_IMPACT = "HAS_FUNCTIONAL_IMPACT"
    HAS_CONTEXT = "HAS_CONTEXT"
    HAS_BEHAVIOUR = "HAS_BEHAVIOUR"
    HAS_SUPPORT_STRATEGY = "HAS_SUPPORT_STRATEGY"
    HAS_SUPPORT_PREFERENCE = "HAS_SUPPORT_PREFERENCE"
    HAS_HEALTH_CONCERN = "HAS_HEALTH_CONCERN"
    HAS_RISK_EVENT = "HAS_RISK_EVENT"
    HAS_PATTERN_HYPOTHESIS = "HAS_PATTERN_HYPOTHESIS"
    USES_SUPPORT_APPROACH = "USES_SUPPORT_APPROACH"

    # Session documentation
    DOCUMENTS = "DOCUMENTS"
    ADDRESSES_GOAL = "ADDRESSES_GOAL"
    INCLUDES_ACTIVITY = "INCLUDES_ACTIVITY"
    USES_INTERVENTION = "USES_INTERVENTION"
    RECORDS_RESPONSE = "RECORDS_RESPONSE"
    RECORDS_MEASURE = "RECORDS_MEASURE"
    USES_MEASURE = "USES_MEASURE"

    # Non-causal associations between documented facts
    NOTES_SYMPTOM = "NOTES_SYMPTOM"
    ASSOCIATED_WITH_IMPACT = "ASSOCIATED_WITH_IMPACT"
    ASSOCIATED_WITH_TRIGGER = "ASSOCIATED_WITH_TRIGGER"
    MAY_BE_ASSOCIATED_WITH = "MAY_BE_ASSOCIATED_WITH"
    SITUATION_INCLUDES = "SITUATION_INCLUDES"
    OCCURRED_BEFORE = "OCCURRED_BEFORE"

    # Goals, interventions and outcomes (intent / measurement, not effect)
    TARGETS = "TARGETS"
    RESPONSE_TO = "RESPONSE_TO"
    NOTES_CHANGE_IN = "NOTES_CHANGE_IN"
    MEASURES = "MEASURES"

    # Longitudinal reasoning
    SUPPORTED_BY_EVIDENCE = "SUPPORTED_BY_EVIDENCE"
    SUPERSEDES = "SUPERSEDES"

    # Knowledge-only structure
    HAS_PRESENTATION = "HAS_PRESENTATION"
    HAS_SKILL_DOMAIN = "HAS_SKILL_DOMAIN"
    INCLUDES_COMPONENT = "INCLUDES_COMPONENT"

    @property
    def spec(self) -> "RelationshipSpec":
        return RELATIONSHIP_SPECS[self]


@dataclass(frozen=True)
class NodeTypeSpec:
    """Static rules for one node type."""

    category: NodeCategory
    description: str
    minimum_access: AccessClassification = AccessClassification.STANDARD


@dataclass(frozen=True)
class RelationshipSpec:
    """Allowed endpoint types for one relationship.

    ``minimum_access`` is a floor for the edge itself.  An edge's effective
    floor is the highest of this value and both endpoint types' floors (see
    ``minimum_edge_access``), so the existence of a restricted node can never
    leak through a less-restricted edge.
    """

    sources: FrozenSet[NodeType]
    targets: FrozenSet[NodeType]
    description: str
    minimum_access: AccessClassification = AccessClassification.STANDARD


_A = NodeCategory.CLIENT_ANCHOR
_F = NodeCategory.CLIENT_FACT
_K = NodeCategory.KNOWLEDGE
_SENSITIVE = AccessClassification.SENSITIVE
_RESTRICTED = AccessClassification.RESTRICTED

NODE_TYPE_SPECS: Mapping[NodeType, NodeTypeSpec] = {
    NodeType.CLIENT: NodeTypeSpec(_A, "Pseudonymous client anchor (ProfileClient.id). Never holds identifiers."),
    NodeType.SESSION: NodeTypeSpec(_A, "A therapy session belonging to the client (Session.id)."),
    NodeType.GOAL: NodeTypeSpec(_F, "Goal stated by or agreed with the client."),
    NodeType.OBSERVATION: NodeTypeSpec(_F, "Clinician-documented observation."),
    NodeType.REPORTED_EXPERIENCE: NodeTypeSpec(_F, "Experience reported by the client or an informant; attribution preserved."),
    NodeType.CLIENT_SYMPTOM: NodeTypeSpec(_F, "Symptom or difficulty documented for this client; not a diagnosis."),
    NodeType.CONTEXT: NodeTypeSpec(_F, "Documented situational or life context."),
    NodeType.TRIGGER: NodeTypeSpec(_F, "Documented antecedent; association only, never a cause."),
    NodeType.FUNCTIONAL_IMPACT: NodeTypeSpec(_F, "Documented effect on daily, academic, social or work functioning."),
    NodeType.BEHAVIOUR: NodeTypeSpec(_F, "Documented behaviour, including avoidance."),
    NodeType.SITUATION: NodeTypeSpec(_F, "A situation discussed in session (e.g. CBT situation record)."),
    NodeType.THOUGHT: NodeTypeSpec(_F, "Client-reported thought linked to a situation."),
    NodeType.EMOTION: NodeTypeSpec(_F, "Client-reported emotion linked to a situation."),
    NodeType.ACTIVITY: NodeTypeSpec(_F, "Module, exercise or task used in a session."),
    NodeType.CLIENT_INTERVENTION: NodeTypeSpec(_F, "Intervention planned or used with this client."),
    NodeType.RESPONSE: NodeTypeSpec(_F, "Documented client response to an intervention or activity."),
    NodeType.PROGRESS_MEASURE: NodeTypeSpec(_F, "Structured progress measurement for this client."),
    NodeType.SUPPORT_STRATEGY: NodeTypeSpec(_F, "Accommodation or support strategy agreed for this client."),
    NodeType.SUPPORT_PREFERENCE: NodeTypeSpec(_F, "Client communication or support preference."),
    NodeType.HEALTH_CONCERN: NodeTypeSpec(_F, "Reported health concern requiring human review.", _SENSITIVE),
    NodeType.RISK_EVENT: NodeTypeSpec(_F, "Safety/risk event. Always restricted; human-led workflow only.", _RESTRICTED),
    NodeType.PATTERN_HYPOTHESIS: NodeTypeSpec(_F, "Tentative longitudinal pattern; needs evidence and clinician review.", _SENSITIVE),
    NodeType.CONDITION: NodeTypeSpec(_K, "Condition concept (terminology, not a client diagnosis)."),
    NodeType.CONDITION_PRESENTATION: NodeTypeSpec(_K, "Presentation/subtype concept of a condition."),
    NodeType.SYMPTOM: NodeTypeSpec(_K, "Symptom concept (terminology)."),
    NodeType.FUNCTIONAL_DOMAIN: NodeTypeSpec(_K, "Functional domain concept (e.g. academic functioning)."),
    NodeType.LEARNING_DOMAIN: NodeTypeSpec(_K, "Specific learning domain concept (e.g. reading)."),
    NodeType.INTERVENTION: NodeTypeSpec(_K, "Intervention/technique concept."),
    NodeType.THERAPY_APPROACH: NodeTypeSpec(_K, "Therapy approach (e.g. DBT)."),
    NodeType.SKILL_DOMAIN: NodeTypeSpec(_K, "Skill domain within a therapy approach."),
    NodeType.THERAPY_COMPONENT: NodeTypeSpec(_K, "Structural component of a therapy approach."),
    NodeType.CLINICAL_CONCEPT: NodeTypeSpec(_K, "Source-linked clinical/support principle."),
    NodeType.KNOWLEDGE_RECORD: NodeTypeSpec(_K, "Reference to a knowledge-memory record."),
    NodeType.SUPPORT_APPROACH: NodeTypeSpec(_K, "Accommodation/support approach concept (e.g. structured task presentation)."),
    NodeType.MEASURE_DEFINITION: NodeTypeSpec(_K, "Definition of a progress measure or instrument (not a result)."),
}

N = NodeType


def _s(*types: NodeType) -> FrozenSet[NodeType]:
    return frozenset(types)


_CLIENT_SYMPTOMS = _s(N.SYMPTOM, N.CLIENT_SYMPTOM)
_IMPACTS = _s(N.FUNCTIONAL_IMPACT, N.FUNCTIONAL_DOMAIN)
_INTERVENTIONS = _s(N.INTERVENTION, N.CLIENT_INTERVENTION)
_EVIDENCE = _s(
    N.OBSERVATION, N.REPORTED_EXPERIENCE, N.CLIENT_SYMPTOM, N.BEHAVIOUR,
    N.RESPONSE, N.PROGRESS_MEASURE,
)
_VERSIONED = _s(
    N.GOAL, N.SUPPORT_STRATEGY, N.PATTERN_HYPOTHESIS, N.CLIENT_INTERVENTION,
    # Documented facts can be corrected by a newer record of the same type.
    N.OBSERVATION, N.REPORTED_EXPERIENCE, N.CLIENT_SYMPTOM, N.PROGRESS_MEASURE,
)

RELATIONSHIP_SPECS: Mapping[RelationshipType, RelationshipSpec] = {
    RelationshipType.HAS_SESSION: RelationshipSpec(_s(N.CLIENT), _s(N.SESSION), "Client attended session."),
    RelationshipType.HAS_GOAL: RelationshipSpec(_s(N.CLIENT), _s(N.GOAL), "Client has goal."),
    RelationshipType.HAS_DOCUMENTED_CONDITION: RelationshipSpec(
        _s(N.CLIENT), _s(N.CONDITION, N.CONDITION_PRESENTATION),
        "A qualified professional documented this condition; graph never infers diagnoses."),
    RelationshipType.HAS_LEARNING_NEED: RelationshipSpec(_s(N.CLIENT), _s(N.LEARNING_DOMAIN), "Documented learning-domain need."),
    RelationshipType.HAS_DOCUMENTED_SYMPTOM: RelationshipSpec(_s(N.CLIENT), _CLIENT_SYMPTOMS, "Documented symptom or difficulty."),
    RelationshipType.HAS_FUNCTIONAL_IMPACT: RelationshipSpec(_s(N.CLIENT), _IMPACTS, "Documented functional impact."),
    RelationshipType.HAS_CONTEXT: RelationshipSpec(
        _s(N.CLIENT, N.OBSERVATION, N.REPORTED_EXPERIENCE, N.BEHAVIOUR), _s(N.CONTEXT),
        "Fact occurred in / relates to a documented context."),
    RelationshipType.HAS_BEHAVIOUR: RelationshipSpec(_s(N.CLIENT), _s(N.BEHAVIOUR), "Documented behaviour."),
    RelationshipType.HAS_SUPPORT_STRATEGY: RelationshipSpec(_s(N.CLIENT), _s(N.SUPPORT_STRATEGY), "Agreed support strategy."),
    RelationshipType.HAS_SUPPORT_PREFERENCE: RelationshipSpec(_s(N.CLIENT), _s(N.SUPPORT_PREFERENCE), "Stated preference."),
    RelationshipType.HAS_HEALTH_CONCERN: RelationshipSpec(_s(N.CLIENT), _s(N.HEALTH_CONCERN), "Reported health concern."),
    RelationshipType.HAS_RISK_EVENT: RelationshipSpec(
        _s(N.CLIENT, N.SESSION), _s(N.RISK_EVENT), "Restricted risk event.", _RESTRICTED),
    RelationshipType.HAS_PATTERN_HYPOTHESIS: RelationshipSpec(_s(N.CLIENT), _s(N.PATTERN_HYPOTHESIS), "Tentative pattern."),
    RelationshipType.USES_SUPPORT_APPROACH: RelationshipSpec(
        _s(N.CLIENT, N.SUPPORT_STRATEGY), _s(N.SUPPORT_APPROACH), "Client support draws on a known approach."),
    RelationshipType.ADDRESSES_GOAL: RelationshipSpec(_s(N.SESSION), _s(N.GOAL), "Goal was worked on in this session."),
    RelationshipType.USES_MEASURE: RelationshipSpec(
        _s(N.SESSION, N.PROGRESS_MEASURE), _s(N.MEASURE_DEFINITION), "Measure definition used."),
    RelationshipType.DOCUMENTS: RelationshipSpec(
        _s(N.SESSION),
        _s(N.OBSERVATION, N.REPORTED_EXPERIENCE, N.CLIENT_SYMPTOM, N.CONTEXT, N.FUNCTIONAL_IMPACT,
           N.SITUATION, N.HEALTH_CONCERN, N.BEHAVIOUR),
        "Session record documents the fact."),
    RelationshipType.INCLUDES_ACTIVITY: RelationshipSpec(_s(N.SESSION), _s(N.ACTIVITY), "Activity used in session."),
    RelationshipType.USES_INTERVENTION: RelationshipSpec(_s(N.SESSION, N.ACTIVITY), _INTERVENTIONS, "Intervention used."),
    RelationshipType.RECORDS_RESPONSE: RelationshipSpec(_s(N.SESSION), _s(N.RESPONSE), "Session records a response."),
    RelationshipType.RECORDS_MEASURE: RelationshipSpec(_s(N.SESSION), _s(N.PROGRESS_MEASURE), "Session records a measure."),
    RelationshipType.NOTES_SYMPTOM: RelationshipSpec(
        _s(N.OBSERVATION, N.REPORTED_EXPERIENCE), _CLIENT_SYMPTOMS, "Observation/report mentions a symptom."),
    RelationshipType.ASSOCIATED_WITH_IMPACT: RelationshipSpec(
        _s(N.OBSERVATION, N.REPORTED_EXPERIENCE, N.CLIENT_SYMPTOM, N.CONTEXT, N.BEHAVIOUR), _IMPACTS,
        "Documented co-occurrence with a functional impact; not an effect claim."),
    RelationshipType.ASSOCIATED_WITH_TRIGGER: RelationshipSpec(
        _s(N.OBSERVATION, N.REPORTED_EXPERIENCE, N.BEHAVIOUR), _s(N.TRIGGER),
        "Documented co-occurrence with an antecedent; not causation."),
    RelationshipType.MAY_BE_ASSOCIATED_WITH: RelationshipSpec(
        _s(N.OBSERVATION, N.REPORTED_EXPERIENCE, N.BEHAVIOUR, N.HEALTH_CONCERN, N.CLIENT_SYMPTOM, N.CONTEXT),
        _s(N.SYMPTOM, N.CLIENT_SYMPTOM, N.CLINICAL_CONCEPT, N.OBSERVATION, N.REPORTED_EXPERIENCE, N.CONTEXT),
        "Tentative association requiring human interpretation."),
    RelationshipType.SITUATION_INCLUDES: RelationshipSpec(
        _s(N.SITUATION), _s(N.THOUGHT, N.EMOTION, N.BEHAVIOUR), "Element reported within a situation."),
    RelationshipType.OCCURRED_BEFORE: RelationshipSpec(
        _s(N.CONTEXT, N.TRIGGER, N.OBSERVATION, N.REPORTED_EXPERIENCE),
        _s(N.OBSERVATION, N.REPORTED_EXPERIENCE, N.CLIENT_SYMPTOM),
        "Temporal order only; never causation."),
    RelationshipType.TARGETS: RelationshipSpec(
        _s(N.INTERVENTION, N.CLIENT_INTERVENTION, N.GOAL, N.SUPPORT_STRATEGY, N.SUPPORT_APPROACH),
        _s(N.SYMPTOM, N.CLIENT_SYMPTOM, N.GOAL, N.FUNCTIONAL_IMPACT, N.FUNCTIONAL_DOMAIN),
        "Intended focus of a goal, intervention or strategy; not an outcome claim."),
    RelationshipType.RESPONSE_TO: RelationshipSpec(
        _s(N.RESPONSE), _s(N.INTERVENTION, N.CLIENT_INTERVENTION, N.ACTIVITY), "Response documented during."),
    RelationshipType.NOTES_CHANGE_IN: RelationshipSpec(
        _s(N.RESPONSE, N.PROGRESS_MEASURE),
        _s(N.SYMPTOM, N.CLIENT_SYMPTOM, N.FUNCTIONAL_IMPACT, N.FUNCTIONAL_DOMAIN, N.GOAL),
        "Documented change; attribution of the change is not implied."),
    RelationshipType.MEASURES: RelationshipSpec(
        _s(N.PROGRESS_MEASURE, N.MEASURE_DEFINITION), _s(N.GOAL, N.FUNCTIONAL_IMPACT, N.FUNCTIONAL_DOMAIN, N.CLIENT_SYMPTOM),
        "Measure tracks this target."),
    RelationshipType.SUPPORTED_BY_EVIDENCE: RelationshipSpec(
        _s(N.PATTERN_HYPOTHESIS), _EVIDENCE, "Pattern hypothesis cites a supporting documented fact."),
    RelationshipType.SUPERSEDES: RelationshipSpec(_VERSIONED, _VERSIONED, "Newer version replaces older (same type)."),
    RelationshipType.HAS_PRESENTATION: RelationshipSpec(_s(N.CONDITION), _s(N.CONDITION_PRESENTATION), "Knowledge structure."),
    RelationshipType.HAS_SKILL_DOMAIN: RelationshipSpec(_s(N.THERAPY_APPROACH), _s(N.SKILL_DOMAIN), "Knowledge structure."),
    RelationshipType.INCLUDES_COMPONENT: RelationshipSpec(
        _s(N.THERAPY_APPROACH), _s(N.THERAPY_COMPONENT), "Knowledge structure."),
}

del N

# Tokens that make a relationship name causal.  Matching is on whole tokens,
# so the noun "trigger" (ASSOCIATED_WITH_TRIGGER) is allowed while the verb
# "triggers" is not.
CAUSAL_TOKENS: FrozenSet[str] = frozenset({
    "CAUSE", "CAUSES", "CAUSED", "CAUSING", "CAUSAL", "CAUSALLY",
    "AFFECT", "AFFECTS", "AFFECTED",
    "TRIGGERS", "TRIGGERED",
    "PRODUCES", "PRODUCED", "INDUCES", "INDUCED", "DRIVES", "DRIVEN",
    "PRECIPITATES", "PRECIPITATED", "BECAUSE", "EXPLAINS",
    # Effect / outcome verbs (Phase 1.1).  "IMPACT" the noun stays allowed
    # (HAS_FUNCTIONAL_IMPACT); only the verb forms are causal.
    "IMPACTS", "IMPACTED", "INFLUENCES", "INFLUENCED", "EFFECT", "EFFECTS",
    "IMPROVES", "IMPROVED", "WORSENS", "WORSENED", "REDUCES", "REDUCED",
    "INCREASES", "INCREASED", "DECREASES", "DECREASED", "PREVENTS", "PREVENTED",
    "TREATS", "TREATED", "CURES", "CURED", "MITIGATES", "MITIGATED",
    "EXACERBATES", "EXACERBATED", "ALLEVIATES", "ALLEVIATED", "PROVOKES", "PROVOKED",
    "ELICITS", "ELICITED", "DETERMINES", "DETERMINED",
})
CAUSAL_PHRASES: FrozenSet[tuple[str, ...]] = frozenset({
    ("LEADS", "TO"), ("LEAD", "TO"), ("LED", "TO"),
    ("RESULTS", "IN"), ("RESULTED", "IN"), ("DUE", "TO"), ("RESPONSIBLE", "FOR"),
    ("CONTRIBUTES", "TO"), ("CONTRIBUTED", "TO"), ("CONTRIBUTING", "TO"),
    ("ATTRIBUTABLE", "TO"), ("RESULT", "OF"),
})

#: Relationships that record a clinical diagnosis.  These may never be
#: established by AI extraction or inference (enforced in ``models``).
DIAGNOSTIC_RELATIONSHIPS: FrozenSet["RelationshipType"] = frozenset({
    RelationshipType.HAS_DOCUMENTED_CONDITION,
})

_CAMEL_BOUNDARY = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
_NON_ALNUM = re.compile(r"[^A-Za-z0-9]+")


def relationship_tokens(name: str) -> tuple[str, ...]:
    """Split a raw relationship name (snake, kebab, camel or upper) into tokens."""
    spaced = _CAMEL_BOUNDARY.sub("_", name)
    return tuple(t.upper() for t in _NON_ALNUM.split(spaced) if t)


def is_causal_relationship_name(name: str) -> bool:
    """True when ``name`` asserts causation, in any naming convention."""
    tokens = relationship_tokens(name)
    if any(t in CAUSAL_TOKENS for t in tokens):
        return True
    return any(tokens[i:i + 2] in CAUSAL_PHRASES for i in range(len(tokens) - 1))


def parse_node_type(value: str | NodeType) -> NodeType:
    """Return the canonical node type or raise ``OntologyError``."""
    if isinstance(value, NodeType):
        return value
    try:
        return NodeType(value)
    except ValueError:
        raise OntologyError(f"unsupported node type: {value!r}") from None


def parse_relationship_type(value: str | RelationshipType) -> RelationshipType:
    """Return the canonical relationship or raise.

    Causal names raise ``CausalRelationshipError`` specifically, so callers
    can tell "unknown" apart from "forbidden by clinical-safety policy".
    """
    if isinstance(value, RelationshipType):
        return value
    if is_causal_relationship_name(str(value)):
        raise CausalRelationshipError(f"causal relationships are not permitted: {value!r}")
    try:
        return RelationshipType(value)
    except ValueError:
        raise OntologyError(f"unsupported relationship type: {value!r}") from None


def is_allowed(source: NodeType, relationship: RelationshipType, target: NodeType) -> bool:
    """True when the (source, relationship, target) triple is declared."""
    spec = RELATIONSHIP_SPECS[relationship]
    if source not in spec.sources or target not in spec.targets:
        return False
    if relationship is RelationshipType.SUPERSEDES and source is not target:
        return False
    return True


def validate_relationship(
    source: NodeType | str,
    relationship: RelationshipType | str,
    target: NodeType | str,
) -> RelationshipType:
    """Validate a triple and return the canonical relationship type."""
    rel = parse_relationship_type(relationship)
    src = parse_node_type(source)
    tgt = parse_node_type(target)
    if not is_allowed(src, rel, tgt):
        raise OntologyError(
            f"relationship {src.value} -[{rel.value}]-> {tgt.value} is not allowed"
        )
    return rel


def max_access(*levels: AccessClassification) -> AccessClassification:
    """The most restrictive of ``levels``."""
    return max(levels, key=lambda level: level.rank)


def minimum_edge_access(
    source: NodeType, relationship: RelationshipType, target: NodeType,
) -> AccessClassification:
    """Access floor for an edge: never lower than either endpoint or the relationship."""
    return max_access(
        source.spec.minimum_access, relationship.spec.minimum_access, target.spec.minimum_access,
    )


def edge_requires_scope(source: NodeType, target: NodeType) -> bool:
    """An edge touching any client-scoped node belongs to that client partition."""
    return source.is_client_scoped or target.is_client_scoped


def client_node_types() -> FrozenSet[NodeType]:
    return frozenset(t for t in NodeType if t.is_client_scoped)


def knowledge_node_types() -> FrozenSet[NodeType]:
    return frozenset(t for t in NodeType if not t.is_client_scoped)


def _self_check() -> None:
    """Fail at import time if the ontology tables are inconsistent."""
    missing_nodes = set(NodeType) - set(NODE_TYPE_SPECS)
    missing_rels = set(RelationshipType) - set(RELATIONSHIP_SPECS)
    if missing_nodes or missing_rels:
        raise OntologyError(f"ontology tables incomplete: {missing_nodes or ''} {missing_rels or ''}")
    for rel, spec in RELATIONSHIP_SPECS.items():
        if is_causal_relationship_name(rel.value):
            raise CausalRelationshipError(f"canonical relationship is causal: {rel.value}")
        if not spec.sources or not spec.targets:
            raise OntologyError(f"relationship {rel.value} has no endpoints")


_self_check()
