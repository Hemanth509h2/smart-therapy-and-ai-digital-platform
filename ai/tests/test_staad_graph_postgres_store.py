"""PostgresGraphStore tests (Phase 2C.1).

Two kinds of test live here and are kept apart:

* MOCKED DATABASE TESTS (run everywhere, offline).  ``FakeDatabase`` /
  ``FakeConnection`` / ``FakeGateway`` emulate the tables, foreign-key
  cascades, the orphan-GC trigger, ON DELETE RESTRICT, transaction
  rollback and the row-level-security precondition (scope variables set
  before scoped reads).  They exercise all store code except the SQL text.
  ``SqlGatewayTests`` checks the SQL text itself with a recording cursor
  (parameterisation, scoping, columns that exist in the drafts), without
  executing it.

  ``FakeGateway`` also enforces the per-role privileges represented by the
  graph SQL migrations (``ROLE_PRIVILEGES``), so a store path that needs a
  grant its role lacks fails offline with SQLSTATE 42501.

* LIVE POSTGRESQL INTEGRATION TESTS (the ``Live*`` classes) are skipped
  unless a *disposable* validation database and three distinct role logins
  plus an admin login are configured explicitly (see ``live_settings``).
"""

from __future__ import annotations

import copy
import json
import os
import re
import sys
import unittest
from datetime import date, datetime
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph.codec import StoreIntegrityError, fact_to_record  # noqa: E402
from staad_graph.models import ContextPurpose, Derivation, ReviewStatus, SourceRef, SourceType  # noqa: E402
from staad_graph.ontology import NodeType, RelationshipType  # noqa: E402
from staad_graph.policy import ExclusionReason, evaluate_for_context  # noqa: E402
from staad_graph.postgres_store import (  # noqa: E402
    TYPED_SOURCE_COLUMNS,
    PostgresGraphStore,
    RoleConnections,
    SqlGateway,
    StoreBackendError,
    fact_rows,
    psycopg_connection_factory,
    rows_to_record,
)
from staad_graph.store import IngestRunInfo, StoreValidationError, check_provenance_rewrite  # noqa: E402
from test_staad_graph_store import RUN, StoreContract, default_registry  # noqa: E402
from test_staad_graph_support import (  # noqa: E402
    HASH_B,
    SCOPE,
    T1,
    ai_fact,
    authority,
    concept,
    edge,
    note_ref,
    observation,
    risk_event,
)

R = RelationshipType
AUTH = authority()
_DATETIME_COLS = {"observed_at", "created_at", "updated_at", "captured_at", "reviewed_at", "attested_at", "at",
                  "started_at"}


# ==========================================================================
# Test doubles (mocked database)
# ==========================================================================


class FakeDbError(Exception):
    def __init__(self, message: str, sqlstate: str | None = None) -> None:
        super().__init__(message)
        self.sqlstate = sqlstate


class FakeDatabase:
    """Python tables mirroring sql/0003-0004, with cascades and the orphan-GC trigger."""

    def __init__(self) -> None:
        self.tables = {
    "node": {},
    "edge": {},
    "ref": {},
    "review": [],
    "run": {},
    "access": [],
    "deletion_audit": [],
    "kg_node": {},
    "kg_edge": {},
    "kg_ref": {},
    "kg_review": [],
    "curation": [],
}
        self.seq = 0
        self.fail_on: dict[str, tuple[int, str | None]] = {}   # gateway method -> (call number, sqlstate)
        self.calls: dict[str, int] = {}
        self.committed = 0
        self.privileged_calls: list[tuple[str, str]] = []   # (role, gateway method), in order

    def connect(self, role: str = "rw"):
        return FakeConnection(self, role)

    def next_pk(self) -> int:
        self.seq += 1
        return self.seq

    # -- emulated triggers / cascades --------------------------------------

    def delete_client_fact(self, kind: str, t: str, c: str, fid: str) -> int:
        table = self.tables[kind]
        if table.pop((t, c, fid), None) is None:
            return 0
        removed = 1
        if kind == "node":
            for key in [k for k, e in self.tables["edge"].items()
                        if k[:2] == (t, c) and fid in (e["source_node_id"], e["target_node_id"])]:
                removed += self.delete_client_fact("edge", t, c, key[2])
        owner = "node_id" if kind == "node" else "edge_id"
        for pk in [pk for pk, r in self.tables["ref"].items()
                   if (r["therapist_id"], r["client_id"], r[owner]) == (t, c, fid)]:
            del self.tables["ref"][pk]
        self.tables["review"] = [r for r in self.tables["review"]
                                 if not ((r["therapist_id"], r["client_id"], r[owner]) == (t, c, fid))]
        return removed

    def orphan_gc(self, removed_refs: list[dict]) -> None:
        """Mirror of graph_client.gc_after_source_ref_delete()."""
        for ref in removed_refs:
            kind, fid = ("node", ref["node_id"]) if ref["node_id"] else ("edge", ref["edge_id"])
            key = (ref["therapist_id"], ref["client_id"], fid)
            owner = "node_id" if kind == "node" else "edge_id"
            remaining = [r for r in self.tables["ref"].values()
                         if (r["therapist_id"], r["client_id"], r[owner]) == key]
            if not remaining:
                self.delete_client_fact(kind, *key)
            elif key in self.tables[kind]:
                self.tables[kind][key]["needs_refingerprint"] = True

    def cascade_source_deletion(self, source_type: SourceType, source_id: str) -> None:
        """What PostgreSQL does when Prisma deletes a source row: typed-FK cascade, then orphan GC."""
        column = TYPED_SOURCE_COLUMNS[source_type]
        removed = [r for r in self.tables["ref"].values() if r.get(column) == source_id]
        for r in removed:
            del self.tables["ref"][r["ref_pk"]]
        self.orphan_gc(removed)


class FakeConnection:
    def __init__(self, db: FakeDatabase, role: str) -> None:
        self.db, self.role = db, role
        self.autocommit = False
        self.snapshot = (copy.deepcopy(db.tables), db.seq)
        self.settings: dict[str, str] = {}
        self.events: list[str] = []

    def cursor(self):
        return self

    def commit(self) -> None:
        self.events.append("commit")
        self.db.committed += 1

    def rollback(self) -> None:
        self.events.append("rollback")
        self.db.tables, self.db.seq = copy.deepcopy(self.snapshot[0]), self.snapshot[1]

    def close(self) -> None:
        self.events.append("close")


def _driver_types(row: dict) -> dict:
    """Return values the way psycopg would (datetime, date, dict)."""
    out = dict(row)
    for k, v in out.items():
        if k in _DATETIME_COLS and isinstance(v, str):
            out[k] = datetime.fromisoformat(v)
        elif k == "observed_date" and isinstance(v, str):
            out[k] = date.fromisoformat(v)
        elif k == "properties" and isinstance(v, str):
            out[k] = json.loads(v)
    return out


# Which database role may run each gateway method: a mirror of the grants, RLS policies and
# EXECUTE grants in sql/0007-0009. A call from any other role fails with
# insufficient_privilege (42501), as PostgreSQL would. Keep in step with the SQL migrations.
_RW, _CUR, _PURGE = "rw", "curator", "purge"
ROLE_PRIVILEGES: dict[str, frozenset[str]] = {
    "record_deletion_audit": frozenset({_PURGE}),
    "set_config": frozenset({_RW, _CUR, _PURGE}),
    "select_partition": frozenset({_RW, _PURGE}),         # SELECT node/edge/source_ref/review
    "select_reviews": frozenset({_RW, _PURGE}),
    "select_run_of": frozenset({_RW, _PURGE}),            # SELECT node/edge/ingest_run
    "insert_run": frozenset({_RW}),
    "upsert_fact": frozenset({_RW}),                      # INSERT ... ON CONFLICT DO UPDATE
    "insert_ref": frozenset({_RW}),
    "delete_ref": frozenset({_RW, _PURGE}),
    "set_fingerprint": frozenset({_RW, _PURGE}),          # UPDATE node/edge
    "delete_fact": frozenset({_RW, _PURGE}),
    "insert_review": frozenset({_RW}),                    # append-only
    "insert_access_log": frozenset({_RW}),
    "select_access_log": frozenset({_RW}),
    "select_knowledge": frozenset({_RW, _CUR, _PURGE}),
    "select_kg_reviews": frozenset({_RW, _CUR, _PURGE}),
    "select_curations": frozenset({_RW, _CUR, _PURGE}),
    "insert_curation": frozenset({_CUR}),
    "upsert_kg_fact": frozenset({_CUR}),
    "insert_kg_ref": frozenset({_CUR}),
    "insert_kg_review": frozenset({_CUR}),
    "update_kg_fingerprint": frozenset({_CUR, _PURGE}),
    "delete_kg_ref": frozenset({_CUR, _PURGE}),
    "delete_kg_fact": frozenset({_CUR, _PURGE}),
    "client_text_overlap": frozenset({_CUR}),             # EXECUTE (0008)
    "acquire_knowledge_boundary_lock": frozenset({_CUR}),
    "knowledge_in_use": frozenset({_CUR, _PURGE}),        # EXECUTE (0008)
    "partitions_citing": frozenset({_PURGE}),             # EXECUTE (0008)
    "partitions_with_session": frozenset({_PURGE}),       # EXECUTE (0008)
    "partitions_for": frozenset({_PURGE}),                # purge policies on node/ingest_run
    "drop_partition": frozenset({_PURGE}),
}


class FakeGateway:
    """Same methods as SqlGateway, executed against FakeDatabase, with per-role privileges."""

    def __init__(self, connection: FakeConnection) -> None:
        self.c = connection
        self.db = connection.db

    def __getattribute__(self, name):
        attr = object.__getattribute__(self, name)
        privileges = ROLE_PRIVILEGES.get(name)
        if privileges is not None:
            role = object.__getattribute__(self, "c").role
            if role not in privileges:
                def denied(*args, **kwargs):
                    raise FakeDbError(f"permission denied: role graph_{role} may not run {name}", "42501")
                return denied
            object.__getattribute__(self, "db").privileged_calls.append((role, name))
        return attr

    def _tick(self, name: str) -> None:
        self.db.calls[name] = self.db.calls.get(name, 0) + 1
        self.c.events.append(name)
        trigger = self.db.fail_on.get(name)
        if trigger and self.db.calls[name] == trigger[0]:
            raise FakeDbError(f"injected failure in {name}", trigger[1])

    def _require_scope(self, t: str, c: str) -> None:
        if (self.c.settings.get("staad.therapist_id"), self.c.settings.get("staad.client_id")) != (t, c):
            raise AssertionError("scoped statement issued before set_config of the scope (RLS would hide rows)")

    def set_config(self, name, value):
        SqlGateway.set_config(self, name, value) if False else None  # noqa: B018 - same validation below
        if not name.startswith("staad.") and name != "statement_timeout":
            raise ValueError(name)
        self._tick("set_config")
        self.c.settings[name] = value

    def set_scope(self, t, c):
        for name, value in (("staad.therapist_id", t), ("staad.client_id", c),
                            ("staad.purge_therapist_id", t), ("staad.purge_client_id", c)):
            self.set_config(name, value)

    def select_partition(self, t, c, *, with_review=True):
        self._tick("select_partition")
        self._require_scope(t, c)
        tb = self.db.tables
        latest = {}

        if with_review:
            for r in tb["review"]:
                if (r["therapist_id"], r["client_id"]) == (t, c):
                    latest[(r["node_id"], r["edge_id"])] = r

        return {
        "nodes": [_driver_types(r) for k, r in sorted(tb["node"].items()) if k[:2] == (t, c)],
        "edges": [_driver_types(r) for k, r in sorted(tb["edge"].items()) if k[:2] == (t, c)],
        "refs": [_driver_types(r) for _, r in sorted(tb["ref"].items())
                 if (r["therapist_id"], r["client_id"]) == (t, c)],
        "reviews": [_driver_types(r) for r in latest.values()],
    }

    def select_reviews(self, t, c, node_id, edge_id):
        self._require_scope(t, c)
        return [_driver_types(r) for r in self.db.tables["review"]
                if (r["therapist_id"], r["client_id"], r["node_id"], r["edge_id"]) == (t, c, node_id, edge_id)]

    def select_run_of(self, t, c, node_id, edge_id):
        row = self.db.tables["node" if node_id else "edge"].get((t, c, node_id or edge_id))
        if not row or row.get("run_pk") is None:
            return None
        return next((r["run_id"] for r in self.db.tables["run"].values() if r["run_pk"] == row["run_pk"]), None)

    def insert_run(self, row):
        self._tick("insert_run")
        key = (row["therapist_id"], row["client_id"], row["run_id"])
        self.db.tables["run"].setdefault(key, {**row, "run_pk": self.db.next_pk()})

    def upsert_fact(self, kind, row, run_id):
        self._tick(f"upsert_{kind}")
        self._require_scope(row["therapist_id"], row["client_id"])
        fid = row["node_id"] if kind == "node" else row["edge_id"]
        key = (row["therapist_id"], row["client_id"], fid)
        run = self.db.tables["run"].get((row["therapist_id"], row["client_id"], run_id)) if run_id else None
        existing = self.db.tables[kind].get(key)
        new = {**row, "needs_refingerprint": existing["needs_refingerprint"] if existing else False,
               "run_pk": run["run_pk"] if run else (existing or {}).get("run_pk")}
        if existing:
            new["created_at"] = existing["created_at"]
        self.db.tables[kind][key] = new

    def insert_ref(self, row):
        self._tick("insert_ref")
        pk = self.db.next_pk()
        self.db.tables["ref"][pk] = {**row, "ref_pk": pk}

    def delete_ref(self, t, c, ref_pk):
        self._tick("delete_ref")
        ref = self.db.tables["ref"].pop(ref_pk)
        self.db.orphan_gc([ref])

    def set_fingerprint(self, kind, t, c, fid, fingerprint):
        self._tick("set_fingerprint")
        row = self.db.tables[kind].get((t, c, fid))
        if row:
            row.update(fingerprint=fingerprint, needs_refingerprint=False)

    def delete_fact(self, kind, t, c, fid):
        self._tick("delete_fact")
        return self.db.delete_client_fact(kind, t, c, fid)

    def insert_review(self, row):
        self._tick("insert_review")
        self.db.tables["review"].append({**row, "review_pk": self.db.next_pk()})

    def insert_access_log(self, row):
        self._tick("insert_access_log")
        self._require_scope(row["therapist_id"], row["client_id"])
        self.db.tables["access"].append(dict(row))
    
    def record_deletion_audit(self, row):
        self._tick("record_deletion_audit")
        self.db.tables["deletion_audit"].append(dict(row))

    def select_access_log(self, t, c):
        return [_driver_types(r) for r in self.db.tables["access"] if (r["therapist_id"], r["client_id"]) == (t, c)]

    # knowledge
    def select_knowledge(self, *, with_review=True):
        self._tick("select_knowledge")
        tb = self.db.tables
        latest = {}

        if with_review:
            latest = {
            (r["node_id"], r["edge_id"]): {
                **r,
                "evidence_ids": [],
                "evidence_fingerprint": None
            }
                for r in tb["kg_review"]
        }

        return {
        "nodes": [_driver_types(r) for _, r in sorted(tb["kg_node"].items())],
        "edges": [_driver_types(r) for _, r in sorted(tb["kg_edge"].items())],
        "refs": [_driver_types(r) for _, r in sorted(tb["kg_ref"].items())],
        "reviews": [_driver_types(r) for r in latest.values()],
    }

    def select_kg_reviews(self, node_id, edge_id):
        return [_driver_types({**r, "evidence_ids": [], "evidence_fingerprint": None})
                for r in self.db.tables["kg_review"] if (r["node_id"], r["edge_id"]) == (node_id, edge_id)]

    def insert_curation(self, row):
        self._tick("insert_curation")
        pk = self.db.next_pk()
        self.db.tables["curation"].append({**row, "curation_pk": pk})
        return pk

    def select_curations(self):
        return [dict(r) for r in self.db.tables["curation"]]

    def upsert_kg_fact(self, kind, row, curation_pk):
        self._tick("upsert_kg")
        table = self.db.tables["kg_node" if kind == "node" else "kg_edge"]
        fid = row["node_id"] if kind == "node" else row["edge_id"]
        table[fid] = {**row, "curation_pk": curation_pk}

    def update_kg_fingerprint(self, kind, fid, fingerprint, updated_at):
        table = self.db.tables["kg_node" if kind == "node" else "kg_edge"]
        table[fid].update(fingerprint=fingerprint, updated_at=updated_at)

    def insert_kg_ref(self, row):
        pk = self.db.next_pk()
        self.db.tables["kg_ref"][pk] = {**row, "ref_pk": pk}

    def delete_kg_ref(self, ref_pk):
        self.db.tables["kg_ref"].pop(ref_pk)

    def delete_kg_fact(self, kind, fid):
        if kind == "node" and any(fid in (e["source_kg_node_id"], e["target_kg_node_id"])
                                  for e in self.db.tables["edge"].values()):
            raise FakeDbError("update or delete violates foreign key (RESTRICT)", "23503")
        removed = 1 if self.db.tables["kg_node" if kind == "node" else "kg_edge"].pop(fid, None) else 0
        if kind == "node":
            for eid in [k for k, e in self.db.tables["kg_edge"].items() if fid in (e["source_node_id"], e["target_node_id"])]:
                removed += self.delete_kg_fact("edge", eid)
        owner = "node_id" if kind == "node" else "edge_id"
        for pk in [pk for pk, r in self.db.tables["kg_ref"].items() if r[owner] == fid]:
            del self.db.tables["kg_ref"][pk]
        return removed

    def insert_kg_review(self, row):
        self.db.tables["kg_review"].append({**row, "review_pk": self.db.next_pk()})

    # Cross-partition helpers (SECURITY DEFINER functions).
    def acquire_knowledge_boundary_lock(self):
        """Emulate acquiring the transaction-level knowledge boundary lock."""
        self._tick("acquire_knowledge_boundary_lock")

    def client_text_overlap(self, texts):
        """Return whether an eligible normalized input matches client graph text."""
        norm = lambda value: " ".join(value.lower().split())  # noqa: E731
        found = set()

        def walk(value):
            if isinstance(value, str):
                found.add(norm(value))
            elif isinstance(value, dict):
                for inner in value.values():
                    walk(inner)
            elif isinstance(value, list):
                for inner in value:
                    walk(inner)

        for row in self.db.tables["node"].values():
            found.add(norm(row["label"]))
            properties = row["properties"]
            walk(json.loads(properties) if isinstance(properties, str) else properties)

        for row in self.db.tables["edge"].values():
            properties = row["properties"]
            walk(json.loads(properties) if isinstance(properties, str) else properties)

        # Match migration 0010: inputs shorter than 12 normalized characters
        # are ineligible for the overlap check.
        wanted = {
            normalized
            for text in texts
            if text is not None
            for normalized in (norm(text),)
            if len(normalized) >= 12
        }
        return bool(found & wanted)

    def knowledge_in_use(self, node_ids):
        return any({e["source_kg_node_id"], e["target_kg_node_id"]} & set(node_ids)
                   for e in self.db.tables["edge"].values())

    def partitions_citing(self, source_type, source_id):
        return sorted({(r["therapist_id"], r["client_id"]) for r in self.db.tables["ref"].values()
                       if (r["source_type"], r["source_id"]) == (source_type, source_id)})

    def partitions_with_session(self, session_id):
        tb = self.db.tables
        return sorted({k[:2] for k, r in [*tb["node"].items(), *tb["edge"].items()] if r["session_id"] == session_id}
                      | {(r["therapist_id"], r["client_id"]) for r in tb["ref"].values() if r["session_id"] == session_id})

    def partitions_for(self, therapist_id, client_id):
        keys = {k[:2] for k in self.db.tables["node"]} | {k[:2] for k in self.db.tables["run"]}
        return sorted(k for k in keys if (therapist_id is None or k[0] == therapist_id)
                      and (client_id is None or k[1] == client_id))

    def drop_partition(self, t, c):
        self._tick("drop_partition")
        removed = 0
        for kind in ("edge", "node"):
            for key in [k for k in self.db.tables[kind] if k[:2] == (t, c)]:
                removed += self.db.delete_client_fact(kind, *key)
        for key in [k for k in self.db.tables["run"] if k[:2] == (t, c)]:
            del self.db.tables["run"][key]
        return removed


class FakeGatewayBoundaryTests(unittest.TestCase):
    """The fake SECURITY DEFINER helper mirrors migration 0010's 12-char floor."""

    def test_client_text_overlap_ignores_11_chars_and_accepts_12(self) -> None:
        db = FakeDatabase()
        db.tables["node"][("therapist-a", "client-1", "short")] = {
            "label": "short value",  # 11 normalized characters
            "properties": json.dumps({"nested": ["another short value"]}),
        }
        db.tables["node"][("therapist-a", "client-1", "boundary")] = {
            "label": "twelve chars",  # exactly 12 normalized characters
            "properties": json.dumps({"nested": {"phrase": "A Longer Stored Phrase"}}),
        }
        gateway = FakeGateway(db.connect("curator"))

        self.assertFalse(gateway.client_text_overlap(["short value"]))
        self.assertTrue(gateway.client_text_overlap(["  TWELVE   CHARS  "]))
        self.assertTrue(gateway.client_text_overlap(["a longer stored phrase"]))


def make_store(db: FakeDatabase, **kwargs) -> PostgresGraphStore:
    connections = RoleConnections(rw=lambda: db.connect("rw"), curator=lambda: db.connect("curator"),
                                  purge=lambda: db.connect("purge"))
    return PostgresGraphStore(connections, default_registry(), gateway_factory=FakeGateway, **kwargs)


# ==========================================================================
# MOCKED DATABASE TESTS
# ==========================================================================


class PostgresStoreContractTests(StoreContract, unittest.TestCase):
    """The full GraphStore contract, run against PostgresGraphStore over the mocked database."""

    def make_store(self):
        self.db = FakeDatabase()
        return make_store(self.db)


class TransactionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.db = FakeDatabase()
        self.connections: list[FakeConnection] = []

        def factory(role):
            def connect():
                conn = self.db.connect(role)
                self.connections.append(conn)
                return conn
            return connect

        self.store = PostgresGraphStore(RoleConnections(rw=factory("rw"), curator=factory("curator"),
                                                        purge=factory("purge")),
                                        default_registry(), gateway_factory=FakeGateway)
        self.ingest = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1")
        self.view = AUTH.context_grant(therapist_id="therapist-a", client_id="client-1",
                                       purpose=ContextPurpose.CLINICIAN_VIEW)

    def test_each_operation_is_one_transaction_committed_and_closed(self) -> None:
        self.store.write_facts(self.ingest, [observation()], ingest_run=RUN)
        conn = self.connections[-1]
        self.assertEqual(conn.events[0], "set_config")              # statement_timeout first
        self.assertEqual(conn.settings["statement_timeout"], "15000")
        self.assertEqual(conn.events[-2:], ["commit", "close"])
        self.assertEqual(conn.events.count("commit"), 1)

    def test_partial_write_rolled_back(self) -> None:
        self.db.fail_on["upsert_edge"] = (1, None)
        with self.assertRaises(StoreBackendError):
            o1, o2 = observation("obs-1"), observation("obs-2")
            self.store.write_facts(self.ingest, [o1, o2, edge("e-1", R.MAY_BE_ASSOCIATED_WITH, o1, o2)],
                                   ingest_run=RUN)
        conn = self.connections[-1]
        self.assertIn("rollback", conn.events)
        self.assertNotIn("commit", conn.events)
        self.assertEqual(conn.events[-1], "close")
        self.assertEqual(self.db.tables["node"], {})                # the node written first was rolled back
        self.assertEqual(self.db.tables["ref"], {})

    def test_validation_failure_writes_nothing(self) -> None:
        with self.assertRaises(StoreValidationError):
            self.store.write_facts(self.ingest, [edge("e-1", R.NOTES_SYMPTOM, observation(), concept())],
                                   ingest_run=RUN)
        self.assertEqual(self.connections[-1].events[-2:], ["rollback", "close"])
        self.assertEqual(self.db.tables["edge"], {})

    def test_autocommit_connections_refused(self) -> None:
        def autocommit():
            conn = self.db.connect()
            conn.autocommit = True
            return conn
        store = PostgresGraphStore(RoleConnections(rw=autocommit), default_registry(), gateway_factory=FakeGateway)
        with self.assertRaises(StoreBackendError):
            store.load_client_graph(self.view)

    def test_roles_routed_to_their_connections(self) -> None:
        curator = AUTH.knowledge_curator(curator_id="curator-1")
        from test_staad_graph_store import CURATION
        self.store.write_facts(AUTH.knowledge_ingestion_grant(curator=curator), [concept()],
                               ingest_run=IngestRunInfo("run-k", "knowledge_curation", T1), curation=CURATION)
        self.assertEqual(self.connections[-1].role, "curator")
        self.store.load_client_graph(self.view)
        self.assertEqual(self.connections[-1].role, "rw")
        self.store.purge_client(AUTH.deletion_grant(reason="test"), "client-1")
        self.assertEqual(self.connections[-1].role, "purge")
        self.assertEqual(len(self.db.tables["deletion_audit"]), 1)

        audit = self.db.tables["deletion_audit"][0]
        self.assertEqual(audit["operation"], "client_purge")
        self.assertEqual(audit["target_type"], "client")
        self.assertEqual(audit["target_id"], "client-1")
        self.assertEqual(audit["environment"], AUTH.environment.value)
        self.assertIn(("purge", "record_deletion_audit"), self.db.privileged_calls)

    def test_scope_variables_set_before_scoped_statements(self) -> None:
        self.store.write_facts(self.ingest, [observation()], ingest_run=RUN)
        conn = self.connections[-1]
        self.assertEqual(conn.settings["staad.therapist_id"], "therapist-a")
        self.assertEqual(conn.settings["staad.client_id"], "client-1")
        self.assertLess(conn.events.index("set_config"), conn.events.index("select_partition"))

    def test_role_defaults_and_validation(self) -> None:
        conns = RoleConnections(rw=self.db.connect)
        self.assertIs(conns.for_role("purge"), conns.rw)
        with self.assertRaises(ValueError):
            conns.for_role("superuser")
        with self.assertRaises(TypeError):
            PostgresGraphStore(lambda: None, default_registry())  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            PostgresGraphStore(conns, default_registry(), statement_timeout_ms=0)


class RefingerprintTests(unittest.TestCase):
    """The needs_refingerprint mechanism after database-side cascades (sql/0005 orphan GC)."""

    def setUp(self) -> None:
        self.db = FakeDatabase()
        self.store = make_store(self.db)
        self.ingest = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1")
        self.prompt = AUTH.context_grant(therapist_id="therapist-a", client_id="client-1",
                                         purpose=ContextPurpose.AI_PROMPT)
        profile = SourceRef(source_type=SourceType.CLIENT_PROFILE, source_id="client-1", content_hash=HASH_B)
        from staad_graph.models import Attribution
        self.fact = observation(provenance=(note_ref("session-1"), profile), attribution=Attribution.CLINICIAN_ENTERED)
        self.store.write_facts(self.ingest, [self.fact], ingest_run=RUN)
        reviewed = AUTH.review(self.fact, reviewer=AUTH.clinician_reviewer(therapist_id="therapist-a"),
                               decision=ReviewStatus.CONFIRMED)
        self.store.record_review(self.ingest, reviewed)

    def row(self):
        return self.db.tables["node"][("therapist-a", "client-1", "obs-1")]

    def test_cascade_flags_row_and_load_recomputes_fingerprint(self) -> None:
        old = self.row()["fingerprint"]
        self.db.cascade_source_deletion(SourceType.THERAPIST_NOTE, "note-session-1")
        self.assertTrue(self.row()["needs_refingerprint"])
        loaded = self.store.load_client_graph(self.prompt).nodes["obs-1"]
        self.assertEqual([r.source_type for r in loaded.provenance], [SourceType.CLIENT_PROFILE])
        self.assertFalse(self.row()["needs_refingerprint"])
        self.assertNotEqual(self.row()["fingerprint"], old)
        self.assertEqual(self.row()["fingerprint"], loaded.fingerprint())
        self.assertNotEqual(loaded.review.fact_fingerprint, loaded.fingerprint())  # the old review is now stale

    def test_cascade_removing_all_sources_deletes_fact_in_database(self) -> None:
        self.db.cascade_source_deletion(SourceType.THERAPIST_NOTE, "note-session-1")
        self.db.cascade_source_deletion(SourceType.CLIENT_PROFILE, "client-1")
        self.assertEqual(self.db.tables["node"], {})
        self.assertEqual(len(self.store.load_client_graph(self.prompt).facts), 0)

    def test_flagged_row_that_no_longer_validates_is_deleted(self) -> None:
        risk = risk_event("risk-1")
        self.store.write_facts(self.ingest, [risk], ingest_run=RUN)
        row = self.db.tables["node"][("therapist-a", "client-1", "risk-1")]
        row.update(access="standard", needs_refingerprint=True)  # simulated cascade leaving an invalid row
        view = self.store.load_client_graph(self.prompt)
        self.assertNotIn("risk-1", view.nodes)
        self.assertNotIn(("therapist-a", "client-1", "risk-1"), self.db.tables["node"])

    def test_unflagged_mismatch_fails_closed(self) -> None:
        self.row()["label"] = "Edited directly in the database"
        with self.assertRaises(StoreIntegrityError):
            self.store.load_client_graph(self.prompt)
        self.assertEqual(self.row()["label"], "Edited directly in the database")  # read path rolled back nothing

    def test_store_initiated_rewrite_clears_flag(self) -> None:
        self.store.delete_for_source(AUTH.deletion_grant(reason="test"), SourceType.THERAPIST_NOTE, "note-session-1")
        self.assertFalse(self.row()["needs_refingerprint"])
        loaded = self.store.load_client_graph(self.prompt).nodes["obs-1"]
        self.assertEqual(self.row()["fingerprint"], loaded.fingerprint())


class RolePrivilegeTests(unittest.TestCase):
    """B5: every store path runs under a role that holds the privileges it uses (sql/0007-0009)."""

    def setUp(self) -> None:
        from staad_graph.models import Attribution
        self.db = FakeDatabase()
        self.store = make_store(self.db)
        self.ingest = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1")
        self.profile = SourceRef(source_type=SourceType.CLIENT_PROFILE, source_id="client-1", content_hash=HASH_B)
        self.fact = observation(provenance=(note_ref("session-1"), self.profile),
                                attribution=Attribution.CLINICIAN_ENTERED)
        self.store.write_facts(self.ingest, [self.fact], ingest_run=RUN)
        self.db.privileged_calls.clear()

    def purge_calls(self) -> list[str]:
        return [name for role, name in self.db.privileged_calls if role == "purge"]

    def test_emulation_denies_what_0007_does_not_grant(self) -> None:
        purge = FakeGateway(self.db.connect("purge"))
        for method, args in (("upsert_fact", ("node", {}, None)), ("insert_ref", ({},)), ("insert_review", ({},)),
                             ("client_text_overlap", ([],)), ("upsert_kg_fact", ("node", {}, 1))):
            with self.assertRaises(FakeDbError) as raised:
                getattr(purge, method)(*args)
            self.assertEqual(raised.exception.sqlstate, "42501", method)
        rw = FakeGateway(self.db.connect("rw"))
        for method, args in (("partitions_citing", ("therapist_note", "x")), ("partitions_for", ("t", "c")),
                             ("drop_partition", ("t", "c")), ("client_text_overlap", ([],)),
                             ("knowledge_in_use", ([],)), ("upsert_kg_fact", ("node", {}, 1))):
            with self.assertRaises(FakeDbError) as raised:
                getattr(rw, method)(*args)
            self.assertEqual(raised.exception.sqlstate, "42501", method)
        with self.assertRaises(FakeDbError):
            FakeGateway(self.db.connect("curator")).select_partition("therapist-a", "client-1")

    def test_source_deletion_rewrite_uses_no_insert_or_upsert(self) -> None:
        self.store.delete_for_source(AUTH.deletion_grant(reason="test"), SourceType.THERAPIST_NOTE, "note-session-1")
        calls = self.purge_calls()
        self.assertIn("delete_ref", calls)
        self.assertIn("set_fingerprint", calls)
        for forbidden in ("upsert_fact", "insert_ref", "insert_run", "insert_review", "upsert_kg_fact"):
            self.assertNotIn(forbidden, calls)
        self.assertEqual({role for role, _ in self.db.privileged_calls}, {"purge"})
        row = self.db.tables["node"][("therapist-a", "client-1", "obs-1")]
        self.assertEqual(row["session_id"], "session-1")              # session never rewritten
        self.assertIsNotNone(row["run_pk"])                           # run kept
        refs = [r for r in self.db.tables["ref"].values() if r["node_id"] == "obs-1"]
        self.assertEqual([r["source_type"] for r in refs], ["client_profile"])

    def test_old_upsert_path_would_be_refused_for_purge(self) -> None:
        """Regression for B5: the former rewrite (put_fact) needs INSERT, which graph_purge lacks."""
        rewritten = observation(provenance=(self.profile,), attribution=self.fact.element.attribution)
        with self.assertRaises(StoreBackendError) as raised:
            with self.store._transaction("purge") as tx:
                tx.put_fact(SCOPE, rewritten, run_id=None, curation_ref=None)
        self.assertEqual(getattr(raised.exception.__cause__, "sqlstate", None), "42501")

    def test_rewrite_refuses_additions_and_other_changes(self) -> None:
        from staad_graph.models import Attribution
        grown = observation(provenance=(note_ref("session-1"), self.profile, note_ref("session-2")),
                            attribution=Attribution.CLINICIAN_ENTERED)
        relabelled = observation(provenance=(self.profile,), attribution=Attribution.CLINICIAN_ENTERED,
                                 label="Different label")
        for bad in (grown, relabelled, self.fact):
            with self.assertRaises(StoreValidationError):
                with self.store._transaction("purge") as tx:
                    tx.rewrite_provenance(SCOPE, bad)
        with self.assertRaises(StoreValidationError):
            check_provenance_rewrite(None, self.fact)
        self.assertEqual(len([r for r in self.db.tables["ref"].values() if r["node_id"] == "obs-1"]), 2)

    def test_sql_layer_refuses_added_sources_even_without_the_shared_check(self) -> None:
        """Defence in depth: the targeted UPDATE path never inserts, even if check_provenance_rewrite is bypassed."""
        from unittest import mock
        from staad_graph.models import Attribution
        grown = observation(provenance=(note_ref("session-1"), self.profile, note_ref("session-2")),
                            attribution=Attribution.CLINICIAN_ENTERED)
        with mock.patch("staad_graph.postgres_store.check_provenance_rewrite", lambda stored, fact: None):
            with self.assertRaises(StoreValidationError):
                with self.store._transaction("purge") as tx:
                    tx.rewrite_provenance(SCOPE, grown)
        self.assertNotIn("insert_ref", [name for _, name in self.db.privileged_calls])

    def test_knowledge_rewrite_keeps_curation_and_uses_no_insert(self) -> None:
        from test_staad_graph_store import CURATION
        from test_staad_graph_support import knowledge_ref
        curator = AUTH.knowledge_curator(curator_id="curator-1")
        kept = knowledge_ref()
        gone = SourceRef(source_type=SourceType.KNOWLEDGE_DOCUMENT, source_id="kd-gone", content_hash=HASH_B)
        self.store.write_facts(AUTH.knowledge_ingestion_grant(curator=curator), [concept(provenance=(kept, gone))],
                               ingest_run=IngestRunInfo("run-k", "knowledge_curation", T1), curation=CURATION)
        curation_pk = self.db.tables["kg_node"]["sym-avoid"]["curation_pk"]
        self.db.privileged_calls.clear()
        self.store.delete_for_source(AUTH.deletion_grant(reason="test"), SourceType.KNOWLEDGE_DOCUMENT, "kd-gone")
        calls = self.purge_calls()
        self.assertIn("delete_kg_ref", calls)
        self.assertIn("update_kg_fingerprint", calls)
        self.assertNotIn("upsert_kg_fact", calls)
        self.assertNotIn("insert_kg_ref", calls)
        self.assertEqual(self.db.tables["kg_node"]["sym-avoid"]["curation_pk"], curation_pk)
        self.assertEqual([r["source_id"] for r in self.db.tables["kg_ref"].values()], [kept.source_id])

    def test_in_memory_store_applies_the_same_rewrite_rule(self) -> None:
        from staad_graph.models import Attribution
        from staad_graph.store import InMemoryGraphStore
        store = InMemoryGraphStore(default_registry())
        store.write_facts(self.ingest, [self.fact], ingest_run=RUN)
        grown = observation(provenance=(note_ref("session-1"), self.profile, note_ref("session-2")),
                            attribution=Attribution.CLINICIAN_ENTERED)
        with self.assertRaises(StoreValidationError):
            with store._transaction("purge") as tx:
                tx.rewrite_provenance(SCOPE, grown)
        store.delete_for_source(AUTH.deletion_grant(reason="test"), SourceType.THERAPIST_NOTE, "note-session-1")
        self.assertEqual(store.ingest_run_of(self.ingest, "node:obs-1"), RUN.run_id)   # run kept


class ErrorMappingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.db = FakeDatabase()
        self.store = make_store(self.db)
        self.ingest = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1")

    def attempt(self, sqlstate):
        self.db.fail_on["upsert_node"] = (self.db.calls.get("upsert_node", 0) + 1, sqlstate)
        self.store.write_facts(self.ingest, [observation()], ingest_run=RUN)

    def test_sqlstates_map_to_store_errors_with_cause(self) -> None:
        for sqlstate, expected in (("23503", StoreIntegrityError), ("23505", StoreIntegrityError),
                                   ("23514", StoreValidationError), ("P0001", StoreValidationError),
                                   ("23502", StoreValidationError), (None, StoreBackendError),
                                   ("40001", StoreBackendError)):
            with self.assertRaises(expected, msg=sqlstate) as ctx:
                self.attempt(sqlstate)
            self.assertIsInstance(ctx.exception.__cause__, FakeDbError)
        self.assertEqual(self.db.tables["node"], {})


class RowMappingTests(unittest.TestCase):
    def test_client_node_and_edge_round_trip(self) -> None:
        o = observation(properties={"tags": ["a"]})
        for fact in (o, edge("e-1", R.NOTES_SYMPTOM, o, concept()), ai_fact()):
            record = fact_to_record(fact)
            row, refs = fact_rows(record)
            kind = record["kind"]
            back = rows_to_record(kind, {**_driver_types(row)}, [_driver_types(r) for r in refs], knowledge=False)
            self.assertEqual(back, record, fact.fact_id)

    def test_knowledge_round_trip(self) -> None:
        for fact in (concept(), edge("k", R.HAS_SKILL_DOMAIN, concept("t", NodeType.THERAPY_APPROACH),
                                     concept("s", NodeType.SKILL_DOMAIN))):
            record = fact_to_record(fact)
            row, refs = fact_rows(record)
            self.assertNotIn("therapist_id", row)
            self.assertNotIn("session_id", refs[0])
            self.assertEqual(rows_to_record(record["kind"], row, refs, knowledge=True), record)

    def test_typed_source_columns_and_knowledge_endpoints(self) -> None:
        record = fact_to_record(edge("e-1", R.NOTES_SYMPTOM, observation(), concept()))
        row, refs = fact_rows(record)
        self.assertEqual((row["source_node_id"], row["source_kg_node_id"]), ("obs-1", None))
        self.assertEqual((row["target_node_id"], row["target_kg_node_id"]), (None, "sym-avoid"))
        self.assertEqual(refs[0]["therapist_note_id"], refs[0]["source_id"])
        self.assertEqual(sum(refs[0][c] is not None for c in TYPED_SOURCE_COLUMNS.values()), 1)


class SqlGatewayTests(unittest.TestCase):
    """Checks the SQL text without executing it."""

    SQL_DIR = Path(__file__).resolve().parents[1] / "staad_graph" / "sql"

    class RecordingCursor:
        def __init__(self) -> None:
            self.statements: list[tuple[str, dict]] = []
            self.description = [("therapist_id",), ("client_id",)]
            self.rowcount = 0

        def execute(self, query, params=None):
            self.statements.append((query, dict(params or {})))

        def fetchall(self):
            return []

        def fetchone(self):
            return (False,)

    def test_every_statement_is_parameterised(self) -> None:
        for name, sql in SqlGateway.SQL.items():
            without_literals = re.sub(r"'[^']*'", "''", sql)
            self.assertNotRegex(without_literals, r"[{}]", name)  # no unformatted f-string placeholders left
            self.assertNotIn("%s", sql.replace("%(", ""), name)
            for literal in re.findall(r"'([^']*)'", sql):
                self.assertIn(literal, {"committed", "{}", "g", ""}, f"{name}: unexpected literal {literal!r}")

    def test_scoped_statements_filter_on_therapist_and_client(self) -> None:
        for name, sql in SqlGateway.SQL.items():
            if re.search(r"graph_client\.(node|edge|source_ref|review|access_log|ingest_run)\b", sql) and \
                    not name.startswith(("partitions_", "client_text", "knowledge_in_use")):
                self.assertIn("therapist_id", sql, name)
                self.assertIn("client_id", sql, name)

    def test_values_never_reach_sql_text(self) -> None:
        cursor = self.RecordingCursor()
        g = SqlGateway(cursor)
        g.set_scope("therapist-a';DROP", "client-1")
        g.select_partition("therapist-a';DROP", "client-1")
        g.delete_fact("node", "therapist-a';DROP", "client-1", "obs-1")
        g.client_text_overlap(["x'); DELETE"])
        for sql, params in cursor.statements:
            self.assertNotIn("DROP", sql)
            self.assertNotIn("DELETE\"", sql)
        self.assertIn(("SELECT set_config(%(name)s, %(value)s, true)",
                       {"name": "staad.therapist_id", "value": "therapist-a';DROP"}), cursor.statements)

    def test_set_config_refuses_other_settings(self) -> None:
        with self.assertRaises(ValueError):
            SqlGateway(self.RecordingCursor()).set_config("role", "graph_owner")

    def test_columns_exist_in_sql_drafts(self) -> None:
        client = (self.SQL_DIR / "0004_graph_client.sql").read_text(encoding="utf-8")
        knowledge = (self.SQL_DIR / "0003_graph_knowledge.sql").read_text(encoding="utf-8")

        def columns(sql, table):
            body = re.search(rf"CREATE TABLE {re.escape(table)} \((.*?)\n\);", sql, re.S).group(1)
            return set(re.findall(r"^\s+([a-z_]+)\s+(?:text|bigint|boolean|timestamptz|date|jsonb|char|integer)",
                                  body, re.M))

        node_cols = columns(client, "graph_client.node")
        edge_cols = columns(client, "graph_client.edge")
        ref_cols = columns(client, "graph_client.source_ref")
        kg_node = columns(knowledge, "graph_knowledge.node")
        kg_edge = columns(knowledge, "graph_knowledge.edge")
        record = fact_to_record(edge("e-1", R.NOTES_SYMPTOM, observation(), concept()))
        row, refs = fact_rows(fact_to_record(observation()))
        self.assertLessEqual(set(row), node_cols)
        self.assertLessEqual(set(fact_rows(record)[0]), edge_cols)
        self.assertLessEqual(set(refs[0]), ref_cols)
        kg_row, _ = fact_rows(fact_to_record(concept()))
        self.assertLessEqual(set(kg_row), kg_node)
        kg_edge_row, _ = fact_rows(fact_to_record(edge("k", R.HAS_SKILL_DOMAIN, concept("t", NodeType.THERAPY_APPROACH),
                                                        concept("s", NodeType.SKILL_DOMAIN))))
        self.assertLessEqual(set(kg_edge_row), kg_edge)

    def test_definer_functions_exist_in_drafts(self) -> None:
        functions = (self.SQL_DIR / "0008_functions.sql").read_text(encoding="utf-8")
        for name in ("client_text_overlap", "knowledge_in_use", "partitions_citing", "partitions_with_session"):
            self.assertIn(f"CREATE FUNCTION graph_client.{name}(", functions)
            self.assertIn(f"graph_client.{name}(", " ".join(SqlGateway.SQL.values()))
        self.assertEqual(functions.count("SECURITY DEFINER SET search_path = pg_catalog, graph_client"), 4)
        self.assertIn("FROM PUBLIC", functions)
    
    def test_client_text_overlap_minimum_migration(self) -> None:
        migration = (
            self.SQL_DIR / "0010_client_text_overlap_minimum.sql"
        ).read_text(encoding="utf-8")

        self.assertIn(
            "CREATE OR REPLACE FUNCTION graph_client.client_text_overlap(texts text[])",
            migration,
        )
        self.assertIn("char_length(t) >= 12", migration)
        self.assertIn("SECURITY DEFINER", migration)
        self.assertIn(
            "SET search_path = pg_catalog, graph_client, pg_temp",
            migration,
        )
        self.assertIn("OWNER TO graph_owner", migration)
        self.assertIn("FROM PUBLIC", migration)
        self.assertIn("TO graph_curator", migration)
        self.assertIn("VALUES (10,", migration)
        self.assertIn("COMMIT;", migration)


class PsycopgFactoryTests(unittest.TestCase):
    def test_factory_never_connects_at_creation(self) -> None:
        try:
            import psycopg  # noqa: F401
        except ImportError:
            with self.assertRaises(ImportError):
                psycopg_connection_factory("postgresql://localhost/never-used")
        else:  # pragma: no cover - psycopg not installed in this environment
            self.skipTest("psycopg installed; creation is lazy and never connects")


# ==========================================================================
# LIVE POSTGRESQL INTEGRATION TESTS (skipped unless explicitly enabled)
# ==========================================================================

LIVE_ROLES = ("rw", "curator", "purge", "admin")
FIXTURES = Path(__file__).resolve().parents[1] / "staad_graph" / "sql" / "test_fixtures"


def live_settings(env) -> tuple[dict[str, str] | None, str]:
    """Validate the live-test environment.  Returns (urls by role, "") or (None, reason to skip).

    Requires STAAD_GRAPH_TEST_DATABASE_DISPOSABLE=yes and one URL per role in
    STAAD_GRAPH_TEST_{RW,CURATOR,PURGE,ADMIN}_URL.  The four logins must be
    distinct users of the same database, so no test runs an application role
    with the admin (graph_owner member) login or with another role's rights.
    """
    if env.get("STAAD_GRAPH_TEST_DATABASE_DISPOSABLE") != "yes":
        return None, "set STAAD_GRAPH_TEST_DATABASE_DISPOSABLE=yes (disposable validation database only)"
    if env.get("STAAD_GRAPH_TEST_DATABASE_URL"):
        return None, "STAAD_GRAPH_TEST_DATABASE_URL (one shared login) is no longer supported; use per-role URLs"
    urls = {role: env.get(f"STAAD_GRAPH_TEST_{role.upper()}_URL") or "" for role in LIVE_ROLES}
    missing = [f"STAAD_GRAPH_TEST_{r.upper()}_URL" for r, u in urls.items() if not u]
    if missing:
        return None, "missing " + ", ".join(missing)
    parts = {role: urlsplit(url) for role, url in urls.items()}
    users = [p.username for p in parts.values()]
    if not all(users) or len(set(users)) != len(users):
        return None, "the rw, curator, purge and admin URLs must use four distinct login users"
    if len({(p.hostname, p.port, p.path) for p in parts.values()}) != 1:
        return None, "all four URLs must point at the same database"
    return urls, ""


_LIVE, _LIVE_REASON = live_settings(os.environ)


class LiveSettingsTests(unittest.TestCase):
    """Offline: the live-test configuration refuses unsafe setups (no connection is made)."""

    BASE = {"STAAD_GRAPH_TEST_DATABASE_DISPOSABLE": "yes",
            "STAAD_GRAPH_TEST_RW_URL": "postgresql://graph_test_rw@db.example.invalid/validation",
            "STAAD_GRAPH_TEST_CURATOR_URL": "postgresql://graph_test_curator@db.example.invalid/validation",
            "STAAD_GRAPH_TEST_PURGE_URL": "postgresql://graph_test_purge@db.example.invalid/validation",
            "STAAD_GRAPH_TEST_ADMIN_URL": "postgresql://graph_test_admin@db.example.invalid/validation"}

    def test_valid_configuration(self) -> None:
        urls, reason = live_settings(self.BASE)
        self.assertEqual(reason, "")
        self.assertEqual(set(urls), set(LIVE_ROLES))

    def test_refusals(self) -> None:
        cases = [
            {"STAAD_GRAPH_TEST_DATABASE_DISPOSABLE": "no"},
            {"STAAD_GRAPH_TEST_PURGE_URL": ""},
            {"STAAD_GRAPH_TEST_PURGE_URL": self.BASE["STAAD_GRAPH_TEST_RW_URL"]},
            {"STAAD_GRAPH_TEST_CURATOR_URL": self.BASE["STAAD_GRAPH_TEST_ADMIN_URL"]},
            {"STAAD_GRAPH_TEST_CURATOR_URL": "postgresql://graph_test_curator@other.example.invalid/validation"},
            {"STAAD_GRAPH_TEST_RW_URL": "postgresql://db.example.invalid/validation"},
            {"STAAD_GRAPH_TEST_DATABASE_URL": "postgresql://anyone@db.example.invalid/validation"},
        ]
        for change in cases:
            urls, reason = live_settings({**self.BASE, **change})
            self.assertIsNone(urls, change)
            self.assertTrue(reason, change)

    def test_live_store_uses_three_distinct_role_factories(self) -> None:
        captured = []
        fake = lambda url: (captured.append(url), (lambda: None))[1]  # noqa: E731 - never connects
        urls, _ = live_settings(self.BASE)
        store = _LiveDatabase.live_store(object(), urls=urls, factory=fake)  # type: ignore[arg-type]
        self.assertEqual(captured, [urls["rw"], urls["curator"], urls["purge"]])
        self.assertNotIn(urls["admin"], captured)
        conns = store._connections
        self.assertEqual(len({id(conns.for_role(r)) for r in ("rw", "curator", "purge")}), 3)


class _LiveDatabase:
    """Admin-connection helpers: reset graph data and re-seed stand-ins before every live test."""

    def admin_run(self, sql: str, params=None) -> list[tuple]:  # pragma: no cover - live only
        conn = psycopg_connection_factory(_LIVE["admin"])()  # type: ignore[index]
        try:
            with conn.cursor() as cur:
                cur.execute(sql, params)
                rows = cur.fetchall() if cur.description else []
            conn.commit()
            return rows
        finally:
            conn.close()

    def raw(self, role: str):  # pragma: no cover - live only
        return psycopg_connection_factory(_LIVE[role])()  # type: ignore[index]

    def reset(self) -> None:  # pragma: no cover - live only
        self.admin_run((FIXTURES / "0902_reset_graph_data.sql").read_text(encoding="utf-8"))
        self.admin_run((FIXTURES / "0901_synthetic_seed.sql").read_text(encoding="utf-8"))

    def live_store(self, urls=None, factory=None) -> PostgresGraphStore:
        urls = urls or _LIVE
        factory = factory or psycopg_connection_factory
        return PostgresGraphStore(RoleConnections(rw=factory(urls["rw"]), curator=factory(urls["curator"]),
                                                  purge=factory(urls["purge"])),
                                  default_registry())


_SKIP_LIVE = ("live PostgreSQL tests need the isolated DISPOSABLE validation database prepared with "
              "sql/0000-0009 and test_fixtures/0900-0901; 0902 is run by each test and 0903 is a safety check: "
              f"{_LIVE_REASON}")


@unittest.skipUnless(_LIVE, _SKIP_LIVE)
class LivePostgresContractTests(_LiveDatabase, StoreContract, unittest.TestCase):  # pragma: no cover - live integration
    """The same contract against a real, disposable PostgreSQL database (never production)."""

    def make_store(self):
        self.reset()
        return self.live_store()


@unittest.skipUnless(_LIVE, _SKIP_LIVE)
class LiveSecurityTests(_LiveDatabase, unittest.TestCase):  # pragma: no cover - live integration
    """Role model, RLS, SECURITY DEFINER functions and cascades on a real database."""

    def setUp(self) -> None:
        from staad_graph.models import Attribution
        self.reset()
        self.store = self.live_store()
        self.ingest = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1")
        self.view = AUTH.context_grant(therapist_id="therapist-a", client_id="client-1",
                                       purpose=ContextPurpose.CLINICIAN_VIEW)
        profile = SourceRef(source_type=SourceType.CLIENT_PROFILE, source_id="client-1", content_hash=HASH_B)
        self.fact = observation(provenance=(note_ref("session-1"), profile), attribution=Attribution.CLINICIAN_ENTERED)
        self.store.write_facts(self.ingest, [self.fact], ingest_run=RUN)

    
    def test_client_write_waits_for_knowledge_boundary_lock(self) -> None:
        curator = self.raw("curator")
        writer = self.raw("rw")

        update_sql = """
            UPDATE graph_client.node
            SET label = label
            WHERE therapist_id = 'therapist-a'
            AND client_id = 'client-1'
            AND node_id = 'obs-1'
        """

        try:
            # Transaction A: curator acquires the shared boundary lock.
            with curator.cursor() as cur:
                cur.execute(
                    "SELECT graph_client.acquire_knowledge_boundary_lock()"
                )

            # Transaction B: client write must wait for that lock.
            with writer.cursor() as cur:
                cur.execute(
                    "SELECT set_config('staad.therapist_id', %s, true)",
                    ("therapist-a",),
                )
                cur.execute(
                    "SELECT set_config('staad.client_id', %s, true)",
                    ("client-1",),
                )
                cur.execute("SET LOCAL lock_timeout = '500ms'")

                with self.assertRaises(Exception) as raised:
                    cur.execute(update_sql)

            self.assertEqual(
                getattr(raised.exception, "sqlstate", None),
                "55P03",
                "Client write should time out while curator holds the lock",
            )

            # Release curator's transaction-level lock.
            writer.rollback()
            curator.commit()

            # The same client write should now succeed.
            with writer.cursor() as cur:
                cur.execute(
                    "SELECT set_config('staad.therapist_id', %s, true)",
                    ("therapist-a",),
                )
                cur.execute(
                    "SELECT set_config('staad.client_id', %s, true)",
                    ("client-1",),
                )
                cur.execute(update_sql)

                self.assertEqual(cur.rowcount, 1)

            writer.commit()

        finally:
            writer.rollback()
            curator.rollback()
            writer.close()
            curator.close()

    
    def on(self, role: str, statements):
        """Run (sql, params) pairs on a raw role connection; return the last result's first column. Rolls back."""
        conn = self.raw(role)
        try:
            with conn.cursor() as cur:
                for sql, params in statements:
                    cur.execute(sql, params)
                return cur.fetchone()[0]
        finally:
            conn.rollback()
            conn.close()

    def scoped_count(self, role: str, therapist_id: str | None, client_id: str | None) -> int:
        statements = [("SELECT set_config(%s, %s, true)", (n, v))
                      for n, v in (("staad.therapist_id", therapist_id), ("staad.client_id", client_id)) if v]
        return self.on(role, [*statements, ("SELECT count(*) FROM graph_client.node", None)])

    def assert_denied(self, role: str, sql: str, params=None) -> None:
        with self.assertRaises(Exception) as raised:
            self.on(role, [(sql, params)])
        self.assertEqual(getattr(raised.exception, "sqlstate", None), "42501", f"{role}: {sql}")

    def test_role_safety_check_reports_no_violations(self) -> None:
        rows = self.admin_run((FIXTURES / "0903_role_safety_check.sql").read_text(encoding="utf-8"))
        self.assertEqual(rows, [])

    def test_rls_isolates_partitions(self) -> None:
        self.assertEqual(self.scoped_count("rw", "therapist-a", "client-1"), 1)
        self.assertEqual(self.scoped_count("rw", "therapist-a", "client-2"), 0)
        self.assertEqual(self.scoped_count("rw", "therapist-b", "client-1"), 0)
        self.assertEqual(self.scoped_count("rw", None, None), 0)
        self.assert_denied("curator", "SELECT count(*) FROM graph_client.node")

    def test_application_logins_cannot_become_graph_owner(self) -> None:
        for role in ("rw", "curator", "purge"):
            self.assert_denied(role, "SET ROLE graph_owner")

    def test_purge_rewrite_runs_under_graph_purge(self) -> None:   # B5
        self.store.delete_for_source(AUTH.deletion_grant(reason="live"), SourceType.THERAPIST_NOTE, "note-session-1")
        node = self.store.load_client_graph(self.view).nodes["obs-1"]
        self.assertEqual([r.source_type for r in node.provenance], [SourceType.CLIENT_PROFILE])
        self.assertEqual(node.session_id, "session-1")

    def test_staad_deletion_cascades_and_gc_runs_as_owner(self) -> None:   # B1/B4
        self.admin_run('DELETE FROM public."TherapistNote" WHERE id = %s', ("note-session-1",))
        node = self.store.load_client_graph(self.view).nodes["obs-1"]
        self.assertEqual([r.source_type for r in node.provenance], [SourceType.CLIENT_PROFILE])
        self.admin_run('DELETE FROM public."Session" WHERE id = %s', ("session-1",))
        self.assertEqual(self.scoped_count("rw", "therapist-a", "client-1"), 0)

    def test_definer_functions_answer_without_content_and_only_to_granted_roles(self) -> None:
        self.assertIs(self.on("curator", [("SELECT graph_client.client_text_overlap(%s::text[])",
                                           (["nothing like this"],))]), False)
        self.assert_denied("rw", "SELECT graph_client.partitions_citing('therapist_note', 'note-session-1')")
        self.assert_denied("rw", "SELECT graph_client.client_text_overlap(ARRAY['x'])")
        self.assert_denied("curator", "SELECT graph_client.partitions_with_session('session-1')")

    def test_session_anchor_needs_its_own_session_id(self) -> None:   # 0004 CHECK
        self.assertEqual(self.admin_run(
            "SELECT count(*) FROM pg_constraint WHERE conrelid = 'graph_client.node'::regclass "
            "AND pg_get_constraintdef(oid) LIKE '%NOT (session_id IS DISTINCT FROM node_id)%'")[0][0], 1)



if __name__ == "__main__":
    unittest.main()
