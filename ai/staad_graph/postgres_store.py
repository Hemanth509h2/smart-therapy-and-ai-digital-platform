"""PostgreSQL-backed ``GraphStore`` (Phase 2C.1).

Layers
------
* ``StoreCore`` (in ``store``) makes every decision: grants, source
  ownership, never-stored sources, knowledge curation and boundary,
  endpoint validation, closure, deletion planning.  It is shared verbatim
  with ``InMemoryGraphStore``, so both stores satisfy the same contract tests.
* ``_SqlTransaction`` implements ``StoreTransaction``: it maps rows to codec
  records and back, revalidates every row on read, and recomputes
  fingerprints for rows the database flagged ``needs_refingerprint``.
* ``SqlGateway`` holds all SQL text.  Every value is a bound parameter;
  identifiers are fixed.  It targets the drafts in ``sql/``.
* ``PostgresGraphStore`` obtains connections from injected factories (one
  per database role), runs each operation in one transaction, commits on
  success, rolls back on any error and always closes the connection.

No driver is imported here.  Connections only need the DB-API surface
(``cursor()``, ``commit()``, ``rollback()``, ``close()``; cursors with
``execute``, ``fetchall``, ``fetchone``, ``description``, ``rowcount``).
``psycopg_connection_factory`` imports psycopg lazily for real use.

Security model
--------------
Database session variables (``staad.therapist_id`` / ``staad.client_id``
and the purge variables) are set with ``set_config(..., true)`` from the
grant's scope inside each transaction, which also works behind a
transaction-mode pooler.  They drive row-level security, which is defence
in depth: every query also filters on therapist and client explicitly, and
scope always comes from an authority-issued ``AccessGrant``.

Nothing here has been run against a real PostgreSQL server yet; see
``sql/README.md`` and the Phase 2C.1 report for the remaining live checks.
"""

from __future__ import annotations

import json
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Callable, Iterator, Mapping, Protocol, Sequence

from .codec import (
    StoreIntegrityError,
    dumps,
    fact_to_record,
    record_to_fact,
    record_to_review,
    review_to_record,
)
from .models import GraphFact, GraphScope, ReviewRecord, SourceType
from .ontology import NodeType, OntologyError
from .store import (
    AccessLogEntry,
    DeletionAuditEntry,
    IngestRunInfo,
    KnowledgeCuration,
    SourceRegistry,
    StoreCore,
    StoreError,
    StoreValidationError,
    check_provenance_rewrite,
)

# --------------------------------------------------------------------------
# DB-API surface and connection injection
# --------------------------------------------------------------------------


class Cursor(Protocol):
    description: Any
    rowcount: int

    def execute(self, query: str, params: Mapping[str, Any] | None = None) -> Any: ...
    def fetchall(self) -> list[Any]: ...
    def fetchone(self) -> Any: ...


class Connection(Protocol):
    def cursor(self) -> Cursor: ...
    def commit(self) -> None: ...
    def rollback(self) -> None: ...
    def close(self) -> None: ...


ConnectionFactory = Callable[[], Connection]


@dataclass(frozen=True)
class RoleConnections:
    """Connection factories per database role (see ``sql/0007_rls_and_roles.sql``).

    ``rw`` is required.  ``curator`` (shared-knowledge writes) and ``purge``
    (deletion paths) default to ``rw``, which is only appropriate for a
    single-role test database; production should inject separate roles.
    """

    rw: ConnectionFactory
    curator: ConnectionFactory | None = None
    purge: ConnectionFactory | None = None

    def for_role(self, role: str) -> ConnectionFactory:
        if role == "rw":
            return self.rw
        if role == "curator":
            return self.curator or self.rw
        if role == "purge":
            return self.purge or self.rw
        raise ValueError(f"unknown database role {role!r}")


class StoreBackendError(StoreError):
    """A database error that is not a recognised constraint violation."""


#: SQLSTATE classes mapped to store errors.
_INTEGRITY_SQLSTATES = frozenset({"23503", "23505"})          # FK / unique violations
_VALIDATION_SQLSTATES = frozenset({"23502", "23514", "P0001"})  # not-null / check / trigger RAISE


def _map_error(exc: BaseException) -> BaseException:
    """Map *database driver* errors (they carry a SQLSTATE) to store errors; pass everything else through."""
    if not (hasattr(exc, "sqlstate") or hasattr(exc, "pgcode")):
        return exc
    sqlstate = getattr(exc, "sqlstate", None) or getattr(exc, "pgcode", None)
    if sqlstate in _INTEGRITY_SQLSTATES:
        return StoreIntegrityError(f"database refused the change ({sqlstate}): {exc}")
    if sqlstate in _VALIDATION_SQLSTATES:
        return StoreValidationError(f"database refused the change ({sqlstate}): {exc}")
    return StoreBackendError(f"database error{f' ({sqlstate})' if sqlstate else ''}: {exc}")


def psycopg_connection_factory(url: str, **options: Any) -> ConnectionFactory:  # pragma: no cover - needs psycopg
    """Factory for real use (Phase 2C.2+).  Imports psycopg lazily.

    Transactions are explicit (``autocommit=False``) and server-side prepared
    statements are disabled (``prepare_threshold=None``) so the store works
    behind a transaction-mode pooler.  Never point this at production or a
    shared database during development.
    """
    try:
        import psycopg  # noqa: PLC0415 - optional dependency, imported on use
    except ImportError as exc:
        raise ImportError("psycopg is not installed; install the pinned version from requirements.txt") from exc

    def connect() -> Connection:
        return psycopg.connect(url, autocommit=False, prepare_threshold=None, **options)

    return connect


# --------------------------------------------------------------------------
# Row <-> record mapping (pure; mirrors sql/0003 and sql/0004)
# --------------------------------------------------------------------------

TYPED_SOURCE_COLUMNS: Mapping[SourceType, str] = {
    SourceType.SESSION_REPORT: "session_report_id",
    SourceType.THERAPIST_NOTE: "therapist_note_id",
    SourceType.PROGRESS_NOTE: "progress_note_id",
    SourceType.PROGRESS_METRIC: "progress_metric_id",
    SourceType.PROGRESS_REPORT: "progress_report_id",
    SourceType.SESSION_RECORD: "session_record_id",
    SourceType.CLIENT_PROFILE: "client_profile_id",
}
_REF_FIELDS = ("source_type", "source_id", "session_id", "locator", "content_hash", "is_private",
               "edited_by_clinician", "captured_at", "synthetic")
_KG_REF_FIELDS = ("source_type", "source_id", "locator", "content_hash", "captured_at", "synthetic")
_COMMON = ("attribution", "derivation", "access", "synthetic", "observed_at", "observed_date",
           "properties", "fingerprint", "created_at", "updated_at")


def _iso(value: Any) -> Any:
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return value


def _json(value: Any) -> Any:
    return json.loads(value) if isinstance(value, (str, bytes)) else value


def fact_rows(record: Mapping[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Map a codec record to (fact row, source_ref rows) for the client or knowledge tables."""
    knowledge = record["therapist_id"] is None
    row: dict[str, Any] = {k: record[k] for k in _COMMON}
    row["properties"] = dumps(record["properties"])
    if record["kind"] == "node":
        row.update(node_id=record["node_id"], node_type=record["node_type"], label=record["label"])
        if not knowledge:
            row["category"] = NodeType(record["node_type"]).category.value
    else:
        row.update(edge_id=record["edge_id"], relationship=record["relationship"],
                   source_type=record["source_type"], target_type=record["target_type"])
        if knowledge:
            row.update(source_node_id=record["source_id"], target_node_id=record["target_id"])
        else:
            for end in ("source", "target"):
                client_end = NodeType(record[f"{end}_type"]).is_client_scoped
                row[f"{end}_node_id"] = record[f"{end}_id"] if client_end else None
                row[f"{end}_kg_node_id"] = None if client_end else record[f"{end}_id"]
    if not knowledge:
        row.update(therapist_id=record["therapist_id"], client_id=record["client_id"],
                   session_id=record["session_id"])
    refs = []
    for ref in record["provenance"]:
        if knowledge:
            ref_row = {k: ref[k] for k in _KG_REF_FIELDS}
        else:
            ref_row = {k: ref[k] for k in _REF_FIELDS}
            ref_row.update({column: None for column in TYPED_SOURCE_COLUMNS.values()})
            typed = TYPED_SOURCE_COLUMNS.get(SourceType(ref["source_type"]))
            if typed is not None:
                ref_row[typed] = ref["source_id"]
        refs.append(ref_row)
    return row, refs


def rows_to_record(kind: str, row: Mapping[str, Any], refs: Sequence[Mapping[str, Any]],
                   *, knowledge: bool) -> dict[str, Any]:
    """Inverse of ``fact_rows``; accepts values as a driver returns them (datetime, dict, ...)."""
    record: dict[str, Any] = {k: _iso(row.get(k)) for k in _COMMON}
    record["properties"] = _json(row["properties"])
    record["synthetic"] = bool(row["synthetic"])
    record["v"] = 1
    record["kind"] = kind
    if knowledge:
        record.update(therapist_id=None, client_id=None, session_id=None)
    else:
        record.update(therapist_id=row["therapist_id"], client_id=row["client_id"], session_id=row["session_id"])
    if kind == "node":
        record.update(node_id=row["node_id"], node_type=row["node_type"], label=row["label"])
    else:
        record.update(
            edge_id=row["edge_id"], relationship=row["relationship"],
            source_type=row["source_type"], target_type=row["target_type"],
            source_id=row.get("source_node_id") or row.get("source_kg_node_id"),
            target_id=row.get("target_node_id") or row.get("target_kg_node_id"),
        )
    fields = _KG_REF_FIELDS if knowledge else _REF_FIELDS
    record["provenance"] = []
    for ref in refs:
        item = {k: _iso(ref.get(k)) for k in fields}
        item["synthetic"] = bool(ref.get("synthetic"))
        if knowledge:
            item.update(session_id=None, is_private=None, edited_by_clinician=None)
        record["provenance"].append(item)
    return record


def review_row(review: ReviewRecord) -> dict[str, Any]:
    return review_to_record(review)


def row_to_review(row: Mapping[str, Any]) -> ReviewRecord:
    record = {k: _iso(row.get(k)) for k in ("decision", "reviewer_id", "reviewer_role", "reviewed_at",
                                             "fact_fingerprint", "evidence_fingerprint")}
    record.update(v=1, evidence_ids=list(row.get("evidence_ids") or ()))
    return record_to_review(record)


def _ref_identity(ref: Mapping[str, Any], fields: Sequence[str]) -> tuple:
    return tuple(_iso(ref.get(k)) for k in fields)


# --------------------------------------------------------------------------
# SQL gateway (all SQL text lives here)
# --------------------------------------------------------------------------

_SCOPE = "therapist_id = %(therapist_id)s AND client_id = %(client_id)s"
_NODE_COLS = ("therapist_id, client_id, node_id, node_type, category, session_id, label, attribution, derivation, "
              "access, synthetic, observed_at, observed_date, properties, fingerprint, created_at, updated_at")
_EDGE_COLS = ("therapist_id, client_id, edge_id, relationship, source_type, target_type, source_node_id, "
              "source_kg_node_id, target_node_id, target_kg_node_id, session_id, attribution, derivation, access, "
              "synthetic, observed_at, observed_date, properties, fingerprint, created_at, updated_at")
_KG_NODE_COLS = ("node_id, node_type, label, attribution, derivation, access, synthetic, observed_at, observed_date, "
                 "properties, fingerprint, created_at, updated_at")
_KG_EDGE_COLS = ("edge_id, relationship, source_type, target_type, source_node_id, target_node_id, attribution, "
                 "derivation, access, synthetic, observed_at, observed_date, properties, fingerprint, created_at, "
                 "updated_at")
_REF_COLS = ("therapist_id, client_id, node_id, edge_id, source_type, source_id, session_id, locator, content_hash, "
             "is_private, edited_by_clinician, captured_at, synthetic, session_report_id, therapist_note_id, "
             "progress_note_id, progress_metric_id, progress_report_id, session_record_id, client_profile_id")
_KG_REF_COLS = "node_id, edge_id, source_type, source_id, locator, content_hash, captured_at, synthetic"
_REVIEW_COLS = ("decision, reviewer_id, reviewer_role, reviewed_at, fact_fingerprint, evidence_ids, "
                "evidence_fingerprint")


def _placeholders(columns: str, casts: Mapping[str, str] | None = None) -> str:
    casts = casts or {}
    return ", ".join(f"%({c})s{casts.get(c, '')}" for c in (c.strip() for c in columns.split(",")))


def _updates(columns: str, skip: Sequence[str]) -> str:
    return ", ".join(f"{c} = EXCLUDED.{c}" for c in (c.strip() for c in columns.split(",")) if c not in skip)


_CASTS = {"properties": "::jsonb", "observed_at": "::timestamptz", "observed_date": "::date",
          "created_at": "::timestamptz", "updated_at": "::timestamptz", "captured_at": "::timestamptz",
          "reviewed_at": "::timestamptz", "started_at": "::timestamptz", "attested_at": "::timestamptz",
          "at": "::timestamptz", "evidence_ids": "::text[]"}
_RUN_PK = ("(SELECT run_pk FROM graph_client.ingest_run WHERE therapist_id = %(therapist_id)s "
           "AND client_id = %(client_id)s AND run_id = %(run_id)s)")


class SqlGateway:
    """Every SQL statement the store issues.  One instance per transaction cursor."""

    SQL = {
        "set_config": "SELECT set_config(%(name)s, %(value)s, true)",
        "select_nodes": f"SELECT {_NODE_COLS}, needs_refingerprint FROM graph_client.node WHERE {_SCOPE} ORDER BY node_id",
        "select_edges": f"SELECT {_EDGE_COLS}, needs_refingerprint FROM graph_client.edge WHERE {_SCOPE} ORDER BY edge_id",
        "select_refs": f"SELECT ref_pk, {_REF_COLS} FROM graph_client.source_ref WHERE {_SCOPE} ORDER BY ref_pk",
        "select_latest_reviews": (
            f"SELECT DISTINCT ON (node_id, edge_id) node_id, edge_id, {_REVIEW_COLS} FROM graph_client.review "
            f"WHERE {_SCOPE} ORDER BY node_id, edge_id, reviewed_at DESC, review_pk DESC"),
        "select_reviews": (f"SELECT {_REVIEW_COLS} FROM graph_client.review WHERE {_SCOPE} "
                           "AND node_id IS NOT DISTINCT FROM %(node_id)s AND edge_id IS NOT DISTINCT FROM %(edge_id)s "
                           "ORDER BY reviewed_at, review_pk"),
        "select_run_of": (
            "SELECT r.run_id FROM graph_client.ingest_run r WHERE r.therapist_id = %(therapist_id)s "
            "AND r.client_id = %(client_id)s AND r.run_pk = (SELECT coalesce(n.run_pk, e.run_pk) "
            "FROM (SELECT 1) one "
            "LEFT JOIN graph_client.node n ON n.therapist_id = %(therapist_id)s AND n.client_id = %(client_id)s "
            "AND n.node_id = %(node_id)s "
            "LEFT JOIN graph_client.edge e ON e.therapist_id = %(therapist_id)s AND e.client_id = %(client_id)s "
            "AND e.edge_id = %(edge_id)s)"),
        "insert_run": (
            "INSERT INTO graph_client.ingest_run (run_id, therapist_id, client_id, kind, extractor_version, model_id, "
            "started_at, status) VALUES (%(run_id)s, %(therapist_id)s, %(client_id)s, %(kind)s, %(extractor_version)s, "
            "%(model_id)s, %(started_at)s::timestamptz, 'committed') "
            "ON CONFLICT (therapist_id, client_id, run_id) DO NOTHING"),
        "upsert_node": (
            f"INSERT INTO graph_client.node ({_NODE_COLS}, run_pk) VALUES ({_placeholders(_NODE_COLS, _CASTS)}, {_RUN_PK}) "
            f"ON CONFLICT (therapist_id, client_id, node_id) DO UPDATE SET "
            f"{_updates(_NODE_COLS, ('therapist_id', 'client_id', 'node_id', 'node_type', 'category', 'created_at'))}, "
            "run_pk = coalesce(EXCLUDED.run_pk, graph_client.node.run_pk)"),
        "upsert_edge": (
            f"INSERT INTO graph_client.edge ({_EDGE_COLS}, run_pk) VALUES ({_placeholders(_EDGE_COLS, _CASTS)}, {_RUN_PK}) "
            f"ON CONFLICT (therapist_id, client_id, edge_id) DO UPDATE SET "
            f"{_updates(_EDGE_COLS, ('therapist_id', 'client_id', 'edge_id', 'relationship', 'created_at'))}, "
            "run_pk = coalesce(EXCLUDED.run_pk, graph_client.edge.run_pk)"),
        "insert_ref": f"INSERT INTO graph_client.source_ref ({_REF_COLS}) VALUES ({_placeholders(_REF_COLS, _CASTS)})",
        "delete_ref": f"DELETE FROM graph_client.source_ref WHERE {_SCOPE} AND ref_pk = %(ref_pk)s",
        "set_node_fingerprint": (f"UPDATE graph_client.node SET fingerprint = %(fingerprint)s, needs_refingerprint = false "
                                 f"WHERE {_SCOPE} AND node_id = %(fact_id)s"),
        "set_edge_fingerprint": (f"UPDATE graph_client.edge SET fingerprint = %(fingerprint)s, needs_refingerprint = false "
                                 f"WHERE {_SCOPE} AND edge_id = %(fact_id)s"),
        "delete_node": f"DELETE FROM graph_client.node WHERE {_SCOPE} AND node_id = %(fact_id)s",
        "delete_edge": f"DELETE FROM graph_client.edge WHERE {_SCOPE} AND edge_id = %(fact_id)s",
        "insert_review": (
            f"INSERT INTO graph_client.review (therapist_id, client_id, node_id, edge_id, {_REVIEW_COLS}) "
            f"VALUES (%(therapist_id)s, %(client_id)s, %(node_id)s, %(edge_id)s, {_placeholders(_REVIEW_COLS, _CASTS)})"),
        "insert_access_log": (
            "INSERT INTO graph_client.access_log (therapist_id, client_id, purpose, environment, policy_version, "
            "facts_included, facts_withheld, at) VALUES (%(therapist_id)s, %(client_id)s, %(purpose)s, %(environment)s, "
            "%(policy_version)s, %(facts_included)s, %(facts_withheld)s, %(at)s::timestamptz)"),
        "record_deletion_audit": (
            "SELECT graph_client.record_deletion_audit("
            "%(operation)s::text, "
            "%(target_type)s::text, "
            "%(target_id)s::text, "
            "%(reason)s::text, "
            "%(environment)s::text, "
            "%(at)s::timestamptz)"),
        "select_access_log": ("SELECT therapist_id, client_id, purpose, environment, policy_version, facts_included, "
                              f"facts_withheld, at FROM graph_client.access_log WHERE {_SCOPE} ORDER BY log_pk"),
        "select_kg_nodes": f"SELECT {_KG_NODE_COLS} FROM graph_knowledge.node ORDER BY node_id",
        "select_kg_edges": f"SELECT {_KG_EDGE_COLS} FROM graph_knowledge.edge ORDER BY edge_id",
        "select_kg_refs": f"SELECT ref_pk, {_KG_REF_COLS} FROM graph_knowledge.source_ref ORDER BY ref_pk",
        "select_kg_latest_reviews": (
            "SELECT DISTINCT ON (node_id, edge_id) node_id, edge_id, decision, reviewer_id, reviewer_role, reviewed_at, "
            "fact_fingerprint, '{}'::text[] AS evidence_ids, NULL::char(64) AS evidence_fingerprint "
            "FROM graph_knowledge.review ORDER BY node_id, edge_id, reviewed_at DESC, review_pk DESC"),
        "select_kg_reviews": (
            "SELECT decision, reviewer_id, reviewer_role, reviewed_at, fact_fingerprint, '{}'::text[] AS evidence_ids, "
            "NULL::char(64) AS evidence_fingerprint FROM graph_knowledge.review "
            "WHERE node_id IS NOT DISTINCT FROM %(node_id)s AND edge_id IS NOT DISTINCT FROM %(edge_id)s "
            "ORDER BY reviewed_at, review_pk"),
        "insert_curation": (
            "INSERT INTO graph_knowledge.curation (run_id, curator_id, deidentified, method, attested_at) "
            "VALUES (%(run_id)s, %(curator_id)s, %(deidentified)s, %(method)s, %(attested_at)s::timestamptz) "
            "RETURNING curation_pk"),
        "select_curations": ("SELECT run_id, curator_id, method, attested_at FROM graph_knowledge.curation "
                             "ORDER BY curation_pk"),
        "upsert_kg_node": (
            f"INSERT INTO graph_knowledge.node ({_KG_NODE_COLS}, curation_pk) "
            f"VALUES ({_placeholders(_KG_NODE_COLS, _CASTS)}, %(curation_pk)s) "
            f"ON CONFLICT (node_id) DO UPDATE SET "
            f"{_updates(_KG_NODE_COLS, ('node_id', 'node_type', 'created_at'))}, curation_pk = EXCLUDED.curation_pk"),
        "upsert_kg_edge": (
            f"INSERT INTO graph_knowledge.edge ({_KG_EDGE_COLS}, curation_pk) "
            f"VALUES ({_placeholders(_KG_EDGE_COLS, _CASTS)}, %(curation_pk)s) "
            f"ON CONFLICT (edge_id) DO UPDATE SET "
            f"{_updates(_KG_EDGE_COLS, ('edge_id', 'relationship', 'created_at'))}, curation_pk = EXCLUDED.curation_pk"),
        "update_kg_node_fingerprint": ("UPDATE graph_knowledge.node SET fingerprint = %(fingerprint)s, "
                                       "updated_at = %(updated_at)s::timestamptz WHERE node_id = %(fact_id)s"),
        "update_kg_edge_fingerprint": ("UPDATE graph_knowledge.edge SET fingerprint = %(fingerprint)s, "
                                       "updated_at = %(updated_at)s::timestamptz WHERE edge_id = %(fact_id)s"),
        "insert_kg_ref": f"INSERT INTO graph_knowledge.source_ref ({_KG_REF_COLS}) VALUES ({_placeholders(_KG_REF_COLS, _CASTS)})",
        "delete_kg_ref": "DELETE FROM graph_knowledge.source_ref WHERE ref_pk = %(ref_pk)s",
        "delete_kg_node": "DELETE FROM graph_knowledge.node WHERE node_id = %(fact_id)s",
        "delete_kg_edge": "DELETE FROM graph_knowledge.edge WHERE edge_id = %(fact_id)s",
        "insert_kg_review": (
            "INSERT INTO graph_knowledge.review (node_id, edge_id, decision, reviewer_id, reviewer_role, reviewed_at, "
            "fact_fingerprint) VALUES (%(node_id)s, %(edge_id)s, %(decision)s, %(reviewer_id)s, %(reviewer_role)s, "
            "%(reviewed_at)s::timestamptz, %(fact_fingerprint)s)"),
        "acquire_knowledge_boundary_lock": "SELECT graph_client.acquire_knowledge_boundary_lock()",
        "client_text_overlap": "SELECT graph_client.client_text_overlap(%(texts)s::text[])",
        "knowledge_in_use": "SELECT graph_client.knowledge_in_use(%(node_ids)s::text[])",
        "partitions_citing": ("SELECT therapist_id, client_id FROM graph_client.partitions_citing("
                              "%(source_type)s, %(source_id)s) ORDER BY therapist_id, client_id"),
        "partitions_with_session": ("SELECT therapist_id, client_id FROM graph_client.partitions_with_session("
                                    "%(session_id)s) ORDER BY therapist_id, client_id"),
        "partitions_for": (
            "SELECT therapist_id, client_id FROM graph_client.node "
            "WHERE (%(therapist_id)s::text IS NULL OR therapist_id = %(therapist_id)s::text) "
            "AND (%(client_id)s::text IS NULL OR client_id = %(client_id)s::text) "
            "UNION SELECT therapist_id, client_id FROM graph_client.ingest_run "
            "WHERE (%(therapist_id)s::text IS NULL OR therapist_id = %(therapist_id)s::text) "
            "AND (%(client_id)s::text IS NULL OR client_id = %(client_id)s::text) ORDER BY 1, 2"),
        "drop_edges": f"DELETE FROM graph_client.edge WHERE {_SCOPE}",
        "drop_nodes": f"DELETE FROM graph_client.node WHERE {_SCOPE}",
        "drop_runs": f"DELETE FROM graph_client.ingest_run WHERE {_SCOPE}",
    }

    def __init__(self, cursor: Cursor) -> None:
        self._cursor = cursor

    def _run(self, name: str, params: Mapping[str, Any] | None = None) -> None:
        self._cursor.execute(self.SQL[name], dict(params or {}))

    def _rows(self) -> list[dict[str, Any]]:
        rows = self._cursor.fetchall()
        if rows and isinstance(rows[0], Mapping):
            return [dict(r) for r in rows]
        names = [d[0] for d in (self._cursor.description or ())]
        return [dict(zip(names, r)) for r in rows]

    def _scalar(self) -> Any:
        row = self._cursor.fetchone()
        if row is None:
            return None
        return next(iter(row.values())) if isinstance(row, Mapping) else row[0]

    # -- session variables --------------------------------------------------

    def set_config(self, name: str, value: str) -> None:
        if not name.startswith("staad.") and name != "statement_timeout":
            raise ValueError(f"refusing to set {name!r}")
        self._run("set_config", {"name": name, "value": value})

    def set_scope(self, therapist_id: str, client_id: str) -> None:
        for name, value in (("staad.therapist_id", therapist_id), ("staad.client_id", client_id),
                            ("staad.purge_therapist_id", therapist_id), ("staad.purge_client_id", client_id)):
            self.set_config(name, value)

    # -- client partitions --------------------------------------------------

    def select_partition(
        self,
        therapist_id: str,
        client_id: str,
        *,
        with_review: bool = True,
    ) -> dict[str, list[dict[str, Any]]]:

        scope = {
            "therapist_id": therapist_id,
            "client_id": client_id,
        }

        statements = [
            ("nodes", "select_nodes"),
            ("edges", "select_edges"),
            ("refs", "select_refs"),
        ]

        if with_review:
            statements.append(("reviews", "select_latest_reviews"))

        out = {"reviews": []}

        for key, statement in statements:
            self._run(statement, scope)
            out[key] = self._rows()

        return out

    def select_reviews(self, therapist_id: str, client_id: str, node_id: str | None, edge_id: str | None) -> list[dict]:
        self._run("select_reviews", {"therapist_id": therapist_id, "client_id": client_id,
                                     "node_id": node_id, "edge_id": edge_id})
        return self._rows()

    def select_run_of(self, therapist_id: str, client_id: str, node_id: str | None, edge_id: str | None) -> str | None:
        self._run("select_run_of", {"therapist_id": therapist_id, "client_id": client_id,
                                    "node_id": node_id, "edge_id": edge_id})
        return self._scalar()

    def insert_run(self, row: Mapping[str, Any]) -> None:
        self._run("insert_run", row)

    def upsert_fact(self, kind: str, row: Mapping[str, Any], run_id: str | None) -> None:
        self._run("upsert_node" if kind == "node" else "upsert_edge", {**row, "run_id": run_id})

    def insert_ref(self, row: Mapping[str, Any]) -> None:
        self._run("insert_ref", row)

    def delete_ref(self, therapist_id: str, client_id: str, ref_pk: Any) -> None:
        self._run("delete_ref", {"therapist_id": therapist_id, "client_id": client_id, "ref_pk": ref_pk})

    def set_fingerprint(self, kind: str, therapist_id: str, client_id: str, fact_id: str, fingerprint: str) -> None:
        self._run("set_node_fingerprint" if kind == "node" else "set_edge_fingerprint",
                  {"therapist_id": therapist_id, "client_id": client_id, "fact_id": fact_id,
                   "fingerprint": fingerprint})

    def delete_fact(self, kind: str, therapist_id: str, client_id: str, fact_id: str) -> int:
        self._run("delete_node" if kind == "node" else "delete_edge",
                  {"therapist_id": therapist_id, "client_id": client_id, "fact_id": fact_id})
        return max(self._cursor.rowcount, 0)

    def insert_review(self, row: Mapping[str, Any]) -> None:
        self._run("insert_review", row)

    def insert_access_log(self, row: Mapping[str, Any]) -> None:
        self._run("insert_access_log", row)
    
    def record_deletion_audit(self, row: Mapping[str, Any]) -> None:
        self._run("record_deletion_audit", row)

    def select_access_log(self, therapist_id: str, client_id: str) -> list[dict[str, Any]]:
        self._run("select_access_log", {"therapist_id": therapist_id, "client_id": client_id})
        return self._rows()

    # -- knowledge ------------------------------------------------------------

    def select_knowledge(
        self,
        *,
        with_review: bool = True,
    ) -> dict[str, list[dict[str, Any]]]:
        statements = [
            ("nodes", "select_kg_nodes"),
            ("edges", "select_kg_edges"),
            ("refs", "select_kg_refs"),
        ]

        if with_review:
            statements.append(("reviews", "select_kg_latest_reviews"))

        out = {"reviews": []}

        for key, statement in statements:
            self._run(statement)
            out[key] = self._rows()

        return out

    def select_kg_reviews(self, node_id: str | None, edge_id: str | None) -> list[dict[str, Any]]:
        self._run("select_kg_reviews", {"node_id": node_id, "edge_id": edge_id})
        return self._rows()

    def insert_curation(self, row: Mapping[str, Any]) -> Any:
        self._run("insert_curation", row)
        return self._scalar()

    def select_curations(self) -> list[dict[str, Any]]:
        self._run("select_curations")
        return self._rows()

    def upsert_kg_fact(self, kind: str, row: Mapping[str, Any], curation_pk: Any) -> None:
        self._run("upsert_kg_node" if kind == "node" else "upsert_kg_edge", {**row, "curation_pk": curation_pk})

    def update_kg_fingerprint(self, kind: str, fact_id: str, fingerprint: str, updated_at: str) -> None:
        self._run("update_kg_node_fingerprint" if kind == "node" else "update_kg_edge_fingerprint",
                  {"fact_id": fact_id, "fingerprint": fingerprint, "updated_at": updated_at})

    def insert_kg_ref(self, row: Mapping[str, Any]) -> None:
        self._run("insert_kg_ref", row)

    def delete_kg_ref(self, ref_pk: Any) -> None:
        self._run("delete_kg_ref", {"ref_pk": ref_pk})

    def delete_kg_fact(self, kind: str, fact_id: str) -> int:
        self._run("delete_kg_node" if kind == "node" else "delete_kg_edge", {"fact_id": fact_id})
        return max(self._cursor.rowcount, 0)

    def insert_kg_review(self, row: Mapping[str, Any]) -> None:
        self._run("insert_kg_review", row)

    # -- cross-partition helpers (SECURITY DEFINER functions in sql/0008) -----------

    def acquire_knowledge_boundary_lock(self) -> None:
        self._run("acquire_knowledge_boundary_lock")

    def client_text_overlap(self, texts: Sequence[str]) -> bool:
        self._run("client_text_overlap", {"texts": list(texts)})
        return bool(self._scalar())

    def knowledge_in_use(self, node_ids: Sequence[str]) -> bool:
        self._run("knowledge_in_use", {"node_ids": list(node_ids)})
        return bool(self._scalar())

    def partitions_citing(self, source_type: str, source_id: str) -> list[tuple[str, str]]:
        self._run("partitions_citing", {"source_type": source_type, "source_id": source_id})
        return [(r["therapist_id"], r["client_id"]) for r in self._rows()]

    def partitions_with_session(self, session_id: str) -> list[tuple[str, str]]:
        self._run("partitions_with_session", {"session_id": session_id})
        return [(r["therapist_id"], r["client_id"]) for r in self._rows()]

    def partitions_for(self, therapist_id: str | None, client_id: str | None) -> list[tuple[str, str]]:
        if therapist_id is not None:
            self.set_config("staad.purge_therapist_id", therapist_id)
        if client_id is not None:
            self.set_config("staad.purge_client_id", client_id)
        self._run("partitions_for", {"therapist_id": therapist_id, "client_id": client_id})
        return [(r["therapist_id"], r["client_id"]) for r in self._rows()]

    def drop_partition(self, therapist_id: str, client_id: str) -> int:
        scope = {"therapist_id": therapist_id, "client_id": client_id}
        self._run("drop_edges", scope)
        removed = max(self._cursor.rowcount, 0)
        self._run("drop_nodes", scope)
        removed += max(self._cursor.rowcount, 0)
        self._run("drop_runs", scope)
        return removed


GatewayFactory = Callable[[Cursor], Any]


# --------------------------------------------------------------------------
# StoreTransaction over the gateway
# --------------------------------------------------------------------------


def _split(key: str) -> tuple[str, str]:
    kind, _, fact_id = key.partition(":")
    if kind not in ("node", "edge") or not fact_id:
        raise StoreValidationError(f"malformed fact id {key!r}")
    return kind, fact_id


class _SqlTransaction:
    """Implements ``StoreTransaction`` with a gateway inside one database transaction."""

    def __init__(self, gateway: Any) -> None:
        self.g = gateway
        self._scoped: tuple[str, str] | None = None

    def _scope(self, scope: GraphScope) -> tuple[str, str]:
        key = (scope.therapist_id, scope.client_id)
        if self._scoped != key:
            self.g.set_scope(*key)
            self._scoped = key
        return key

    # -- decoding -------------------------------------------------------------

    def _decode_rows(self, rows: Mapping[str, list[dict[str, Any]]], *, knowledge: bool,
                     scope: tuple[str, str] | None, with_review: bool = True
                     ) -> tuple[dict[str, GraphFact], dict[str, GraphFact]]:
        refs: dict[str, list[dict[str, Any]]] = {}
        for ref in rows["refs"]:
            owner = f"node:{ref['node_id']}" if ref.get("node_id") else f"edge:{ref['edge_id']}"
            refs.setdefault(owner, []).append(ref)
        reviews = {}
        for review in rows["reviews"]:
            owner = f"node:{review['node_id']}" if review.get("node_id") else f"edge:{review['edge_id']}"
            reviews[owner] = row_to_review(review)
        out: tuple[dict[str, GraphFact], dict[str, GraphFact]] = ({}, {})
        for kind, bucket in (("node", 0), ("edge", 1)):
            for row in rows["nodes" if kind == "node" else "edges"]:
                key = f"{kind}:{row['node_id' if kind == 'node' else 'edge_id']}"
                record = rows_to_record(kind, row, refs.get(key, ()), knowledge=knowledge)
                review = reviews.get(key) if with_review else None
                if row.get("needs_refingerprint"):
                    fact = self._refingerprint(kind, key, record, review, scope)
                    if fact is None:
                        continue
                else:
                    fact = record_to_fact(record, review)
                out[bucket][key] = fact
        # Deleting a node deletes its edges (FK cascade); drop decoded edges whose node vanished above.
        live = {k[5:] for k in out[0]}
        for key, edge in list(out[1].items()):
            e = edge.edge
            if any(t.is_client_scoped and i not in live
                   for i, t in ((e.source_id, e.source_type), (e.target_id, e.target_type))):
                del out[1][key]
        return out

    def _refingerprint(self, kind: str, key: str, record: dict[str, Any], review: ReviewRecord | None,
                       scope: tuple[str, str] | None) -> GraphFact | None:
        """A database cascade removed some of this row's sources: recompute and store its fingerprint.

        If what remains no longer validates (or has no provenance), the fact is
        deleted, exactly as ``StoreCore`` does for store-initiated removals.
        The fingerprint changes, so any earlier review becomes stale.
        """
        fact_id = _split(key)[1]
        try:
            if not record["provenance"]:
                raise StoreValidationError("no provenance left")
            fact = record_to_fact(record, review, verify_fingerprint=False)
        except (StoreError, ValueError, TypeError, OntologyError, PermissionError):
            self.g.delete_fact(kind, scope[0], scope[1], fact_id)  # type: ignore[index]
            return None
        self.g.set_fingerprint(kind, scope[0], scope[1], fact_id, fact.fingerprint())  # type: ignore[index]
        return fact

    # -- StoreTransaction ---------------------------------------------------------

    def partition(self, scope, *, with_review: bool = True):
        key = self._scope(scope)
        rows = self.g.select_partition(*key, with_review=with_review)

        return self._decode_rows(
        rows,
        knowledge=False,
        scope=key,
        with_review=with_review,
    )

    def knowledge(self, *, with_review: bool = True):
        rows = self.g.select_knowledge(with_review=with_review)

        return self._decode_rows(
            rows,
            knowledge=True,
            scope=None,
            with_review=with_review,
        )

    def stored_fact(self, scope, key):
        if scope is None:
            rows = self.g.select_knowledge(with_review=False)
            nodes, edges = self._decode_rows(rows, knowledge=True, scope=None, with_review=False)
        else:
            k = self._scope(scope)
            nodes, edges = self._decode_rows(self.g.select_partition(*k, with_review=False), knowledge=False, scope=k, with_review=False)
        return (nodes if key.startswith("node:") else edges).get(key)

    def acquire_knowledge_boundary_lock(self):
        self.g.acquire_knowledge_boundary_lock()
    
    def client_text_overlap(self, texts):
        return self.g.client_text_overlap(sorted(texts))

    def knowledge_in_use(self, node_ids):
        return self.g.knowledge_in_use(sorted(node_ids))

    def record_run(self, scope, run: IngestRunInfo):
        t, c = self._scope(scope)
        self.g.insert_run({"run_id": run.run_id, "therapist_id": t, "client_id": c, "kind": run.kind,
                           "extractor_version": run.extractor_version, "model_id": run.model_id,
                           "started_at": run.started_at.isoformat()})

    def record_curation(self, run: IngestRunInfo, curation: KnowledgeCuration, fact_ids):
        return self.g.insert_curation({"run_id": run.run_id, "curator_id": curation.curator_id,
                                       "deidentified": curation.deidentified, "method": curation.method,
                                       "attested_at": curation.attested_at.isoformat()})

    def put_fact(self, scope, fact, *, run_id, curation_ref):
        """Upsert the row, then sync source refs (insert new before deleting old, so the
        orphan-GC trigger never sees an empty set), then store the final fingerprint."""
        record = fact_to_record(fact)
        row, refs = fact_rows(record)
        kind, fact_id = _split(fact.fact_id)
        if scope is None:
            self._put_knowledge(kind, fact_id, row, refs, curation_ref)
            return
        t, c = self._scope(scope)
        self.g.upsert_fact(kind, row, run_id)
        existing = [r for r in self.g.select_partition(t, c)["refs"]
                    if r.get("node_id" if kind == "node" else "edge_id") == fact_id]
        have = {_ref_identity(r, _REF_FIELDS): r for r in existing}
        want = {_ref_identity(r, _REF_FIELDS) for r in refs}
        for ref in refs:
            if _ref_identity(ref, _REF_FIELDS) not in have:
                self.g.insert_ref({**ref, "therapist_id": t, "client_id": c,
                                   "node_id": fact_id if kind == "node" else None,
                                   "edge_id": fact_id if kind == "edge" else None})
        for identity, ref in have.items():
            if identity not in want:
                self.g.delete_ref(t, c, ref["ref_pk"])
        self.g.set_fingerprint(kind, t, c, fact_id, record["fingerprint"])

    def _put_knowledge(self, kind, fact_id, row, refs, curation_ref):
        if curation_ref is None:  # source deletion uses rewrite_provenance; every knowledge write is curated
            raise StoreValidationError("knowledge writes need a curation record")
        self.g.upsert_kg_fact(kind, row, curation_ref)
        existing = [r for r in self.g.select_knowledge()["refs"]
                    if r.get("node_id" if kind == "node" else "edge_id") == fact_id]
        have = {_ref_identity(r, _KG_REF_FIELDS): r for r in existing}
        want = {_ref_identity(r, _KG_REF_FIELDS) for r in refs}
        for ref in refs:
            if _ref_identity(ref, _KG_REF_FIELDS) not in have:
                self.g.insert_kg_ref({**ref, "node_id": fact_id if kind == "node" else None,
                                      "edge_id": fact_id if kind == "edge" else None})
        for identity, ref in have.items():
            if identity not in want:
                self.g.delete_kg_ref(ref["ref_pk"])

    def rewrite_provenance(self, scope, fact):
        """Targeted rewrite for source deletion (graph_purge): delete the removed source refs,
        then store the new fingerprint.  No INSERT and no upsert, so session_id, run and
        curation are never written and the purge role needs no INSERT privilege (B5)."""
        check_provenance_rewrite(self.stored_fact(scope, fact.fact_id), fact)
        record = fact_to_record(fact)
        row, refs = fact_rows(record)
        kind, fact_id = _split(fact.fact_id)
        owner_col = "node_id" if kind == "node" else "edge_id"
        if scope is None:
            fields = _KG_REF_FIELDS
            existing = [r for r in self.g.select_knowledge()["refs"] if r.get(owner_col) == fact_id]
        else:
            fields = _REF_FIELDS
            t, c = self._scope(scope)
            existing = [
    r for r in self.g.select_partition(t, c, with_review=False)["refs"]
    if r.get(owner_col) == fact_id
]
        have = {_ref_identity(r, fields): r for r in existing}
        want = {_ref_identity(r, fields) for r in refs}
        if want - set(have):
            raise StoreValidationError(f"{fact.fact_id}: a provenance rewrite may not add source rows")
        for identity, ref in have.items():
            if identity not in want:
                if scope is None:
                    self.g.delete_kg_ref(ref["ref_pk"])
                else:
                    self.g.delete_ref(t, c, ref["ref_pk"])
        if scope is None:
            self.g.update_kg_fingerprint(kind, fact_id, row["fingerprint"], row["updated_at"])
        else:
            self.g.set_fingerprint(kind, t, c, fact_id, record["fingerprint"])

    def delete_fact(self, scope, key):
        kind, fact_id = _split(key)
        if scope is None:
            self.g.delete_kg_fact(kind, fact_id)
        else:
            t, c = self._scope(scope)
            self.g.delete_fact(kind, t, c, fact_id)

    def append_review(self, scope, key, review):
        kind, fact_id = _split(key)
        row = {**review_row(review), "node_id": fact_id if kind == "node" else None,
               "edge_id": fact_id if kind == "edge" else None}
        if scope is None:
            self.g.insert_kg_review(row)
        else:
            t, c = self._scope(scope)
            self.g.insert_review({**row, "therapist_id": t, "client_id": c})

    def partitions_citing(self, source_type, source_id):
        return [GraphScope(t, c) for t, c in self.g.partitions_citing(SourceType(source_type).value, source_id)]

    def partitions_with_session(self, session_id):
        return [GraphScope(t, c) for t, c in self.g.partitions_with_session(session_id)]

    def partitions_for(self, *, client_id=None, therapist_id=None):
        found = [GraphScope(t, c) for t, c in self.g.partitions_for(therapist_id, client_id)]
        self._scoped = None  # the gateway changed the purge variables; re-set scope before the next access
        return found

    def drop_partition(self, scope):
        t, c = self._scope(scope)
        return self.g.drop_partition(t, c)

    def log_access(self, entry: AccessLogEntry):
        self._scope(GraphScope(entry.therapist_id, entry.client_id))
        self.g.insert_access_log({**entry.__dict__, "at": entry.at.isoformat()})

    def record_deletion_audit(self, entry: DeletionAuditEntry) -> None:
        self.g.record_deletion_audit({
        "operation": entry.operation,
        "target_type": entry.target_type,
        "target_id": entry.target_id,
        "reason": entry.reason,
        "environment": entry.environment,
        "at": entry.at.isoformat(),
    })

    def access_entries(self, scope):
        t, c = self._scope(scope)
        out = []
        for r in self.g.select_access_log(t, c):
            at = r["at"] if isinstance(r["at"], datetime) else datetime.fromisoformat(r["at"])
            out.append(AccessLogEntry(**{**r, "at": at}))
        return out

    def review_history(self, scope, key):
        kind, fact_id = _split(key)
        ids = (fact_id if kind == "node" else None, fact_id if kind == "edge" else None)
        if scope is None:
            return [row_to_review(r) for r in self.g.select_kg_reviews(*ids)]
        t, c = self._scope(scope)
        return [row_to_review(r) for r in self.g.select_reviews(t, c, *ids)]

    def run_of(self, scope, key):
        if scope is None:
            return None
        kind, fact_id = _split(key)
        t, c = self._scope(scope)
        return self.g.select_run_of(t, c, fact_id if kind == "node" else None, fact_id if kind == "edge" else None)

    def curations(self):
        return [{**r, "attested_at": _iso(r["attested_at"])} for r in self.g.select_curations()]


# --------------------------------------------------------------------------
# The store
# --------------------------------------------------------------------------


class PostgresGraphStore(StoreCore):
    """``GraphStore`` on PostgreSQL (schema: ``sql/0001``-``0008``).

    ``connections`` supplies one connection factory per database role.
    ``gateway_factory`` builds the SQL gateway for a cursor; tests inject a
    fake gateway to exercise everything except the SQL text offline.
    """

    def __init__(
        self,
        connections: RoleConnections,
        registry: SourceRegistry,
        *,
        statement_timeout_ms: int = 15000,
        gateway_factory: GatewayFactory = SqlGateway,
    ) -> None:
        super().__init__(registry)
        if not isinstance(connections, RoleConnections):
            raise TypeError("connections must be a RoleConnections")
        if not isinstance(statement_timeout_ms, int) or statement_timeout_ms <= 0:
            raise ValueError("statement_timeout_ms must be a positive integer")
        self._connections = connections
        self._timeout = statement_timeout_ms
        self._gateway_factory = gateway_factory

    @contextmanager
    def _transaction(self, role: str) -> Iterator[_SqlTransaction]:
        connection = self._connections.for_role(role)()
        try:
            if getattr(connection, "autocommit", False):
                raise StoreBackendError("connections must not be in autocommit mode; transactions would be lost")
            gateway = self._gateway_factory(connection.cursor())
            gateway.set_config("statement_timeout", str(self._timeout))
            yield _SqlTransaction(gateway)
            connection.commit()
        except BaseException as exc:
            try:
                connection.rollback()
            except Exception:  # noqa: BLE001 - the original error matters more
                pass
            mapped = _map_error(exc)
            if mapped is exc:
                raise
            raise mapped from exc
        finally:
            try:
                connection.close()
            except Exception:  # noqa: BLE001
                pass


__all__ = [
    "Connection", "ConnectionFactory", "Cursor", "PostgresGraphStore", "RoleConnections", "SqlGateway",
    "StoreBackendError", "TYPED_SOURCE_COLUMNS", "fact_rows", "psycopg_connection_factory", "row_to_review",
    "rows_to_record",
]
