# staad_graph — longitudinal knowledge graph core

A standalone Python package for the STAAD longitudinal knowledge graph. It defines the graph ontology, validated models, privacy and clinical-safety policies, and a normalizer for synthetic test datasets. It does not import `staad_ai` and is not yet integrated with STAAD's retrieval or prompt-building pipelines.

PostgreSQL persistence is provided through `PostgresGraphStore`.

## Package structure

| Module | Responsibility |
|---|---|
| `ontology.py` | Node and relationship types, allowed combinations, causal-name detection, edge access floors |
| `models.py` | Validated models; attribution and derivation checked against provenance; review fingerprints; sealed `GraphContext` |
| `policy.py` | `GraphAuthority`, grants, purposes, ingestion and context rules, pattern eligibility, supersession, review |
| `normalizer.py` | Maps the six synthetic `graph_client_memory` packages into canonical models (test-only) |
| `codec.py` | Explicit mapping between models and storage records. Decoding re-runs model validation and checks the fingerprint |
| `store.py` | The `GraphStore` persistence contract, shared `StoreCore` rules, `InMemoryGraphStore` and `InMemorySourceRegistry` |
| `postgres_store.py` | `PostgresGraphStore`: the same `StoreCore` over PostgreSQL through injected DB-API connections |
| `schema_seed.py`, `sql/` | PostgreSQL migrations `0001`–`0011` and the ontology seed generator |
| `sql/test_fixtures/` | Test-only stand-ins, synthetic seed, login-role template, reset and role-safety check for a disposable validation database |

## Ontology overview

The ontology separates client-scoped graph information from reusable knowledge concepts.

Client-side node types include `Client`, `Session`, `Goal`, `Observation`, `ReportedExperience`, `ClientSymptom`, `Context`, `Trigger`, `FunctionalImpact`, `Behaviour`, `Situation`, `Thought`, `Emotion`, `Activity`, `ClientIntervention`, `Response`, `ProgressMeasure`, `SupportStrategy`, `SupportPreference`, `HealthConcern`, `RiskEvent` and `PatternHypothesis`.

Knowledge-side node types include `Condition`, `ConditionPresentation`, `Symptom`, `FunctionalDomain`, `LearningDomain`, `Intervention`, `TherapyApproach`, `SkillDomain`, `TherapyComponent`, `ClinicalConcept`, `KnowledgeRecord`, `SupportApproach` and `MeasureDefinition`.

Relationships are defined through the `RelationshipType` enum and their specifications. The ontology validates permitted source-node, relationship and target-node combinations. It also defines access classifications and minimum access requirements for edges.

The ontology is implemented in `ontology.py`; it is not an Apache AGE schema.

## Trust boundary

This package runs **inside the trusted backend process**. Its safeguards stop accidental misuse, such as constructing a grant by hand, copying or altering a grant, building a prompt context without policy, or mutating a fact after validation.

They are **not** a defence against hostile code running in the same Python process. Such code can always bypass them, for example with `object.__setattr__`, by importing private tokens, or with `ctypes`. Frozen dataclasses and deep-frozen properties guard against ordinary mutation, not against that.

The backend is responsible for:

1. Creating **one** `GraphAuthority` at startup with `GraphAuthority.from_deployment(relationship_verifier=..., role_verifier=...)` and keeping it private to the backend.
2. Supplying verifiers backed by its own authorization data:
   - `relationship_verifier(therapist_id, client_id)` confirms the therapist–client relationship. This must not be inferred merely from the existence of a session.
   - `role_verifier(principal_id, role)` confirms `CLINICIAN`, `SAFETY_REVIEWER` or `KNOWLEDGE_CURATOR`.
   
   The package doesn't authenticate anyone. A verifier error counts as a denial.
3. Passing only authenticated identifiers (`ProfileTherapist.id`), never values taken from request bodies.
4. Reading the graphs it passes to policy (edge endpoints, pattern evidence) from storage, never from request data. Duplicate IDs are rejected, but the package can't prove that a lone node object is the stored one.
5. Supplying a trusted `clock`. Reviews are timestamped by the authority's clock, never by the caller, and future-dated reviews aren't treated as current.
6. Setting `STAAD_GRAPH_ENVIRONMENT` (`production` or `test`) in deployment configuration. If it is unset, the environment is `production`.
7. Sending to a prompt builder only `GraphContext` objects returned by `build_graph_context`.

The package ships **no** test authority and no permissive verifier. Test builders live in `ai/tests/test_staad_graph_support.py`.

## Diagnosis safeguards: what they can and can't do

### Structural controls

- A diagnosis exists only as `HAS_DOCUMENTED_CONDITION`, sourced from the client profile or a direct clinician entry. It can never be AI-derived.
- AI-derived edges can't touch condition-level concepts such as `Condition` and `ConditionPresentation`.
- The ontology restricts permitted relationship and endpoint combinations. These checks are structural safeguards; they do not establish clinical truth.
- Pattern hypotheses are represented separately from documented conditions. They must satisfy the applicable review and evidence eligibility rules before they can be included in an eligible context.

### Important limitations

These controls do not make the graph a diagnostic system, establish a diagnosis, or replace clinician judgement.

The package does not independently verify the clinical accuracy of source records. It relies on trusted backend authorization, source provenance, review processes and correctly supplied graph data.

A permitted graph relationship is not proof of causation. Causal relationship names are checked and disallowed by policy where applicable; association must not be presented as causation.

## Policy and context filtering

`policy.py` centralizes the rules used during ingestion and context construction.

Policy decisions can exclude facts for reasons including:

- Scope mismatch or missing provenance
- Private notes or transcript-derived content
- Unsupported or causal relationships
- Unreviewed, stale, future-dated or rejected reviews
- Unattributed or insufficiently supported patterns
- Ineligible or excluded edge endpoints
- Synthetic data in production
- Real data in a test environment
- Superseded facts
- Sources that are not approved

`build_graph_context` and `build_graph_context_with_audit` apply the policy to graph facts and produce a controlled `GraphContext`. The audit form also returns context-selection audit information.

A `GraphContext` is the controlled output for downstream context use. It is not an authentication mechanism and must not be constructed or supplied by an untrusted caller.

## Storage

The package defines a common `GraphStore` contract and shared `StoreCore` behaviour.

Two implementations are provided:

- `InMemoryGraphStore` for in-memory operation and testing.
- `PostgresGraphStore` for PostgreSQL persistence.

The PostgreSQL implementation uses injected DB-API connection factories through `RoleConnections`. Database access is separated by the configured role connections. The application is responsible for supplying correctly provisioned credentials and connections.

The storage layer supports graph reads, neighbourhood reads, knowledge reads, fact writes, review recording, source-based deletion, client and therapist purging, access logging and deletion auditing.

The codec validates records when decoding them. Stored fingerprints are checked as part of integrity validation.

## Normalization

`normalizer.py` converts the existing synthetic graph-client-memory dataset packages into canonical graph models.

The normalizer reports structured issues and maps source records into nodes, edges, scopes and provenance. Its dataset normalization path is intended for the supplied synthetic test packages; it is not a general production ingestion interface.

Review the normalization issues before using normalized output. Do not treat successful parsing as clinical approval or source authorization.

## PostgreSQL live-test configuration

The live PostgreSQL tests require an explicitly designated disposable validation database. They will not run unless the environment variable `STAAD_GRAPH_TEST_DATABASE_DISPOSABLE` is set to `yes`.

Configure four separate connection URLs, each using a distinct database login:

- `STAAD_GRAPH_TEST_RW_URL`
- `STAAD_GRAPH_TEST_CURATOR_URL`
- `STAAD_GRAPH_TEST_PURGE_URL`
- `STAAD_GRAPH_TEST_ADMIN_URL`

Each URL must use a separate login identity. A single shared connection URL (`STAAD_GRAPH_TEST_DATABASE_URL`) is no longer supported.

**Live test environment:** The test suite requires `STAAD_GRAPH_TEST_DATABASE_DISPOSABLE=yes` to explicitly identify a disposable validation database. Configure four separate connection URLs: `STAAD_GRAPH_TEST_RW_URL`, `STAAD_GRAPH_TEST_CURATOR_URL`, `STAAD_GRAPH_TEST_PURGE_URL` and `STAAD_GRAPH_TEST_ADMIN_URL`. All four URLs must use distinct login users on the same disposable database. Live tests are skipped if the required configuration is missing or invalid. The older single `STAAD_GRAPH_TEST_DATABASE_URL` is refused. Never point these tests at production or a database containing real client data.

See `sql/README.md` for PostgreSQL migration, validation and test setup details.

## Validation status

The component's regression suite was run with:

```powershell
python -m unittest discover -s .\ai\tests -p "test_staad_graph_*.py" -v
```

Recorded result: **518 tests, 517 passed, 1 skipped**.

The PostgreSQL store tests recorded 131 tests, with 130 passed and 1 skipped. SQL static tests recorded 23 passed.

PostgreSQL live validation was performed against the dedicated Neon validation database `staad-graph-validation`, using PostgreSQL 18.7. Migrations `0001`–`0011` were recorded in `graph_meta.schema_version`.

This validation does not establish production readiness, validate the actual STAAD production schema, or constitute production deployment approval.

## Integration status and handoff

This package is a **standalone component handoff**.

It has not been integrated into STAAD's retrieval, context-management, prompt-building or application pipelines. The STAAD full-stack developer must review the interfaces, authorization integration, source registry responsibilities, database provisioning and migration process before integration.

The component has been validated against a dedicated validation database. Production deployment requires separate review and approval, including verification of the production schema, access-control integration, operational configuration, migration procedure and data-handling requirements.

Apache AGE and Neo4j are not implemented storage backends in this package. The current persistent implementation is PostgreSQL through `PostgresGraphStore`.

See `sql/README.md` for SQL-specific setup and migration documentation.
## Supersession policy (N9): pending stakeholder decision

Current behaviour: a fact is hidden as superseded only when a strictly newer fact that is itself eligible for the grant replaces it. If the newer correction is not eligible (for example, restricted, private, rejected, or an unreviewed AI fact in a prompt context), the older fact stays visible.

Risk: a withdrawn or corrected fact may still reach a prompt when its correction cannot be shown.

Options for STAAD approval:

- **A (current)**: Show the older fact; never reveal that an ineligible correction exists.
- **B**: Hide the older fact whenever any valid newer correction exists, even if the correction is ineligible. This is safer against stale content, but the absence can hint that a restricted correction exists, and information is lost.
- **C**: Show the older fact marked "superseded by a record not available in this context". This is transparent, but reveals that such a record exists.
- **D**: Exclude both from AI prompts and surface the conflict only in the clinician view for resolution.

Option A remains implemented pending stakeholder approval. Options B, C and D are alternatives for review, not implemented behaviours.
