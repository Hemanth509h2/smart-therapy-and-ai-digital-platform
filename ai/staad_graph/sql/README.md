# Graph storage SQL: migrations and validation

**Validation status: migrations 0001–0011 successfully applied and recorded** on the dedicated Neon validation database `staad-graph-validation`, branch `production`, database `neondb`, using PostgreSQL 18.7.

The migration history confirms that all eleven migrations were recorded in sequence on 5 December 2026. PostgreSQL store tests and the broader graph test suite also completed successfully, with one test skipped.

**Important scope limitation:** This validates the graph SQL and PostgreSQL store against the dedicated validation environment. It does not constitute production deployment approval or validation against STAAD's actual HIPAA database and application schema.

Migration `9001_production_synthetic_guard.sql` is separate and production-only. It was not part of the `0001`–`0011` validation sequence.

These files do not modify the Prisma schemas or migrations.

## Files, in order

| File | Contents |
|---|---|
| `0001_schemas_and_meta.sql` | `graph_meta`, `graph_knowledge` and `graph_client` schemas, the `access_rank()` function, ontology lookup tables |
| `0002_ontology_seed.sql` | **Generated** by `python -m staad_graph.schema_seed`. A unit test requires it to equal the generator output byte for byte. |
| `0003_graph_knowledge.sql` | Shared knowledge: curation records (required), nodes, edges, sources, reviews. No therapist, client or session columns. |
| `0004_graph_client.sql` | Client memory: ingest runs, nodes, edges, sources (typed foreign keys to the HIPAA tables), reviews, access log |
| `0005_triggers.sql` | Source ownership, session scope, edge access floor, access propagation, orphan clean-up, review timing. Every function pins `search_path` (ending in `pg_temp`); orphan clean-up and access propagation are `SECURITY DEFINER`. |
| `0006_indexes.sql` | Indexes for longitudinal reads, plus one per foreign-key column so cascades stay fast |
| `0007_rls_and_roles.sql` | Roles (all `NOLOGIN NOBYPASSRLS`), ownership of every graph object by `graph_owner`, grants, and row-level security (FORCE kept, plus explicit `graph_owner` policies) |
| `0008_functions.sql` | `SECURITY DEFINER` helpers for the few cross-partition checks (knowledge-boundary text overlap, knowledge in use, partitions citing a source or session). They return booleans or partition keys only, never content. |
| `0009_knowledge_boundary_lock.sql` | Serializes client text changes with shared-knowledge boundary checks. |
| `0010_client_text_overlap_minimum.sql` | Enforces minimum normalized text length in client text overlap checks. |
| `0011_deletion_audit.sql` | Adds append-only deletion audit records. |
| `9001_production_synthetic_guard.sql` | **Production only:** `CHECK (NOT synthetic)` on every graph table. This was not included in the Neon validation sequence. |

The Python mapping (`staad_graph/codec.py`, plus the row mapping in
`staad_graph/postgres_store.py`) follows these tables column for column, and a
test checks that every column the store writes exists in these migrations.
`InMemoryGraphStore` enforces the same invariants, so one contract
test suite covers both stores.

## Test-only fixtures (`test_fixtures/`)

These files are **not migrations** and must never run against a STAAD
application or HIPAA database. They exist only for a disposable validation
database (for example the Neon project `staad-graph-validation`).

| File | Run as | Purpose |
|---|---|---|
| `0000_standins.sql` | admin | Minimal stand-ins for the seven Prisma tables (same names, text ids and cascades). Refuses to run if `public."Session"` or `public."ProfileClient"` already exists. |
| `0900_login_roles.template.sql` | admin, via `psql -v` | Creates three login roles (`NOBYPASSRLS`, no passwords in the file), each granted exactly one of `graph_rw`, `graph_curator`, `graph_purge`. Never `graph_owner`. |
| `0901_synthetic_seed.sql` | admin | **Generated** from the test `default_registry()` (`python tests/test_staad_graph_live_fixtures.py --write`); a test requires it to match. Idempotent. |
| `0902_reset_graph_data.sql` | admin | Truncates graph data tables only (never `graph_meta` or `public`). Run before each live test, then re-run `0901`. |
| `0903_role_safety_check.sql` | admin | Read-only; lists violations of the role model. Must return no rows. |

**Original fresh-database validation order:** `0000` → `0001`…`0008` → `0900` → `0903` (expect no rows) → `0901`. The live tests then reset with `0902` + `0901` before each test.

**Current validation record:** migrations `0001`–`0011` are recorded in `graph_meta.schema_version` on the dedicated Neon validation database. The test fixtures are validation-only and must not be run against a STAAD application or HIPAA database.

**Live test environment:** the test suite uses a disposable-database safety setting plus `STAAD_GRAPH_TEST_RW_URL`, `STAAD_GRAPH_TEST_CURATOR_URL`, `STAAD_GRAPH_TEST_PURGE_URL` and `STAAD_GRAPH_TEST_ADMIN_URL`. The four URLs must use four distinct login users on the same database, or live tests are skipped. The older single `STAAD_GRAPH_TEST_DATABASE_URL` is refused.

## Assumptions to verify before Phase 2C

1. **Target database:** the HIPAA database (`DATABASE_URL_2`), PostgreSQL 14+.
   The foreign keys point at `public."ProfileClient"`, `"Session"`,
   `"SessionReport"`, `"TherapistNote"`, `"ProgressNote"`, `"ProgressMetric"`
   and `"ProgressReport"`, all with Prisma `String` (text) IDs.
2. **App and HIPAA databases may not really be separate.** The
   `20261014000000_admin_portal` migration says it was applied to "the shared
   Neon database", while `backend/scripts/maintenance/*.sql` describe a
   "database split". This must be confirmed (along with the BAA scope) before
   anything is applied.
3. **`therapist_id` is `ProfileTherapist.id`**, which lives in the app
   database, so no foreign key is possible. Therapist deletion must call
   `GraphStore.purge_therapist`.
4. **Privileges:** `CREATE SCHEMA`, `CREATE ROLE`, PL/pgSQL triggers and
   row-level security must all be allowed by the Neon plan and role.
5. **Pooling:** the Neon pooler (PgBouncer) is probably in transaction mode,
   since `ai/rag.py` strips `pgbouncer`. Row-level-security variables must be
   set with `SET LOCAL` inside each transaction, and psycopg prepared
   statements disabled (`prepare_threshold=None`), unless a direct connection
   is used.
6. **Backups:** deleted rows remain recoverable through Neon's
   point-in-time-recovery window, which is outside this design.

## Security notes

- **Row-level security is defence in depth, not authentication.**
  `staad.therapist_id` and `staad.client_id` are set by the AI service from an
  `AccessGrant`, which `GraphAuthority` issues only after the backend's
  verifiers confirm the relationship. Never set them from request data.
- **A foreign key proves only that a row exists.** The
  `source_ref_ownership` and `*_session_scope` triggers check that a cited
  record belongs to the same therapist, client and session.
  - `module_event` and `clinician_entry` sources have no HIPAA table, so the
    trigger **rejects** them until Phase 2C adds a registry table or decides
    otherwise. The in-memory store checks them against its `SourceRegistry`.
- **Never stored** (enforced by `CHECK` constraints):
  - transcripts and live AI insights;
  - private or unknown-privacy therapist and progress notes;
  - **in-call notes**, until their privacy and consent policy is approved;
  - transcript-derived facts;
  - AI-derived diagnoses.
- **Shared knowledge** has no client columns *and* every row must reference a
  `graph_knowledge.curation` attestation. The absence of client IDs alone
  doesn't prove the absence of PHI.
- **Reviews and the access log are append-only for every application role.**
- **Ownership and RLS (0007):**
  - Every graph role is `NOLOGIN NOBYPASSRLS`; no graph role bypasses
    row-level security, `graph_owner` included.
  - `graph_owner` owns every graph schema, table and function. The
    migration role is made a member (`GRANT graph_owner TO CURRENT_USER`,
    which PostgreSQL 16 requires before `OWNER TO`). **That membership is
    for the migration/admin role only.** Members of `graph_owner` match the
    `owner_all` policies and see every partition, so an application login
    must never be granted `graph_owner`.
  - `FORCE ROW LEVEL SECURITY` stays on. `graph_owner` reaches rows only
    through explicit `owner_all` policies, which the `SECURITY DEFINER`
    functions and foreign-key cascades need.
  - Source deletion under `graph_purge` uses targeted `UPDATE`/`DELETE`
    only (no `INSERT`, no upsert); `session_id`, run and curation are never
    rewritten.

## Migration-management conflict (prerequisite, not resolved here)

The repository has three conflicting instructions:

| Source | Instruction |
|---|---|
| `backend/.env.example` | "`npx prisma db push`" for both databases |
| `20261014000000_admin_portal/migration.sql` | "do not use `prisma db push` on that database"; it would drop feedback-board tables |
| `backend/scripts/maintenance/*.sql` | Apply with `npx prisma db execute --file …` |

There is also no initial migration, so neither database can be rebuilt from
`prisma/migrations`.

**Proposed handling:**
- Apply these files by hand with `prisma db execute --schema prisma/schema.prisma --file …` or `psql`, in filename order.
- Each file records itself in `graph_meta.schema_version`.
- Never manage these files with `prisma db push` or `prisma migrate`.

Prisma ignores non-`public` schemas, so `db push` won't drop the graph
tables. However, the graph's foreign keys into `public` tables **will block**
any Prisma change that drops or recreates those tables or their `id` columns.
STAAD must adopt one authoritative migration process before Phase 2C/2D
deployment.

## Rollback

```sql
DROP SCHEMA graph_client, graph_knowledge, graph_meta CASCADE;
-- then, if the roles were created (drop test login roles from 0900 first):
REVOKE graph_owner FROM CURRENT_USER;
DROP ROLE graph_rw, graph_ro, graph_curator, graph_purge, graph_owner;
```

This removes the graph's foreign keys into `public` and touches nothing else.
## Production integration status

The SQL files in this package are **drafts only** for STAAD production integration. Their execution and migration behaviour have been validated against a dedicated disposable Neon validation database, not against the STAAD production database.

Before production use, the STAAD team must review the actual production schema, Prisma migration ownership, database roles, RLS integration, and migration ordering. Do not apply these files to a shared Neon database or run `prisma db push` as a substitute for reviewing and applying the graph migrations.
