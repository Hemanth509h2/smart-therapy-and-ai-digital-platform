"""STAAD longitudinal knowledge graph: database-agnostic core (Phase 1.1).

* ``ontology``: canonical node/relationship types and allowed combinations.
* ``models``: validated, deeply immutable graph models; attribution/derivation
  checked against provenance; reviews bound to content fingerprints.
* ``policy``: authority-issued grants, purpose-based access, privacy and
  clinical-safety rules, context assembly.
* ``normalizer``: maps the synthetic ``graph_client_memory`` packages onto the
  canonical models (test-only).
* ``codec``: explicit model <-> storage-record mapping (revalidates on decode).
* ``store``: ``GraphStore`` contract, shared ``StoreCore`` rules and ``InMemoryGraphStore``.
* ``postgres_store``: ``PostgresGraphStore`` (Phase 2C.1; DB-API, no driver import).
* ``schema_seed`` and ``sql/``: SQL migration drafts (not applied anywhere).
* Test builders and the test authority live in ``ai/tests`` (never in this package).

No dependency on PostgreSQL, Prisma, Neon, Neo4j or Apache AGE, and not wired
into ``staad_ai`` retrieval or any prompt.

Trust boundary: these safeguards prevent accidental misuse by trusted backend
code; they are not a defence against hostile code in the same process.  The
backend creates one ``GraphAuthority`` at startup with verifiers backed by its
own authorization data.  See ``README.md``.
"""

from .models import (
    AI_DERIVATIONS,
    AssertionValidationError,
    Attribution,
    ContextPurpose,
    Derivation,
    GraphContext,
    GraphEdge,
    GraphFact,
    GraphNode,
    GraphScope,
    ReviewerRole,
    ReviewRecord,
    ReviewStatus,
    ScopeError,
    SourceRef,
    SourceType,
    validate_edge_endpoints,
)
from .ontology import (
    AccessClassification,
    CausalRelationshipError,
    NodeCategory,
    NodeType,
    OntologyError,
    RelationshipType,
    is_allowed,
    is_causal_relationship_name,
    validate_relationship,
)
from .policy import (
    POLICY_VERSION,
    AccessGrant,
    ContextAudit,
    DataEnvironment,
    ExclusionReason,
    GraphAuthority,
    PolicyDecision,
    PolicyViolation,
    RelationshipVerifier,
    Reviewer,
    Role,
    RoleVerifier,
    GraphView,
    build_graph_context,
    build_graph_context_with_audit,
    evaluate_for_context,
    evaluate_ingestion,
    require_ingestible,
)

from .store import (
    DeletionAuditEntry,
    GraphStore,
    InMemoryGraphStore,
    InMemorySourceRegistry,
    IngestRunInfo,
    KnowledgeCuration,
    SourceOwner,
    SourceRegistry,
)

__all__ = [
    "DeletionAuditEntry", "GraphStore", "InMemoryGraphStore", "InMemorySourceRegistry", "IngestRunInfo", "KnowledgeCuration",
    "SourceOwner", "SourceRegistry",
    "AI_DERIVATIONS", "AccessClassification", "AccessGrant", "AssertionValidationError",
    "Attribution", "CausalRelationshipError", "ContextAudit", "ContextPurpose", "DataEnvironment",
    "Derivation", "ExclusionReason", "GraphAuthority", "GraphContext", "GraphEdge", "GraphFact",
    "GraphNode", "GraphScope", "NodeCategory", "NodeType", "OntologyError", "POLICY_VERSION",
    "PolicyDecision", "PolicyViolation", "RelationshipType", "RelationshipVerifier", "ReviewRecord",
    "ReviewStatus", "Reviewer", "ReviewerRole", "Role", "RoleVerifier", "ScopeError", "SourceRef", "SourceType", "GraphView",
    "build_graph_context", "build_graph_context_with_audit", "evaluate_for_context",
    "evaluate_ingestion", "is_allowed", "is_causal_relationship_name", "require_ingestible",
    "validate_edge_endpoints", "validate_relationship",
]
