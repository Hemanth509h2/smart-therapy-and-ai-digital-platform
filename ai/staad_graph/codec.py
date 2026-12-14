"""Explicit mapping between ``staad_graph`` models and storage records (Phase 2B).

A *record* is a plain, JSON-compatible ``dict`` with a fixed shape and a
format version.  The same shape maps column-for-column onto the SQL drafts
in ``sql/`` (see ``sql/README.md``), so a future ``PostgresGraphStore`` can
reuse this codec unchanged.

Rules:

* Encoding never stores a review inside a fact record.  Reviews are kept as
  a separate, append-only history (``review_to_record``), just like the
  ``graph_client.review`` table.
* Decoding always goes back through the model constructors, so every stored
  record is revalidated (scope, ontology, attribution/derivation versus
  provenance, diagnostic wording, deep immutability).
* Every fact record carries the fingerprint computed at write time.  On
  decode it is recomputed, and any mismatch raises ``StoreIntegrityError``:
  a record that no longer matches what was written is never returned.
* ``GraphContext`` has no codec.  It is a derived, policy-built view and is
  never stored as authoritative data.

Canonical JSON (``dumps``) is deterministic: sorted keys, no whitespace.
"""

from __future__ import annotations

import dataclasses
import json
from datetime import date, datetime
from typing import Any, Mapping

from .models import (
    Attribution,
    Derivation,
    GraphEdge,
    GraphFact,
    GraphNode,
    GraphScope,
    ReviewerRole,
    ReviewRecord,
    ReviewStatus,
    SourceRef,
    SourceType,
    thaw,
)
from .ontology import AccessClassification, NodeType, RelationshipType

RECORD_VERSION = 1


class StoreIntegrityError(Exception):
    """A stored record is malformed, tampered with, or inconsistent with its fingerprint."""


def dumps(record: Mapping[str, Any]) -> str:
    """Canonical JSON: sorted keys, compact separators, UTF-8 safe."""
    return json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def loads(text: str) -> dict[str, Any]:
    value = json.loads(text)
    if not isinstance(value, dict):
        raise StoreIntegrityError("a stored record must be a JSON object")
    return value


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _parse_dt(value: Any, field_name: str) -> datetime | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise StoreIntegrityError(f"{field_name} must be an ISO-8601 string")
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        raise StoreIntegrityError(f"{field_name} is not a valid ISO-8601 datetime") from None


def _parse_date(value: Any) -> date | None:
    if value is None:
        return None
    try:
        return date.fromisoformat(value)
    except (TypeError, ValueError):
        raise StoreIntegrityError("observed_date is not a valid ISO date") from None


# --------------------------------------------------------------------------
# SourceRef
# --------------------------------------------------------------------------


def source_ref_to_record(ref: SourceRef) -> dict[str, Any]:
    return {
        "source_type": ref.source_type.value,
        "source_id": ref.source_id,
        "session_id": ref.session_id,
        "locator": ref.locator,
        "content_hash": ref.content_hash,
        "is_private": ref.is_private,
        "edited_by_clinician": ref.edited_by_clinician,
        "captured_at": _iso(ref.captured_at),
        "synthetic": ref.synthetic,
    }


def record_to_source_ref(record: Mapping[str, Any]) -> SourceRef:
    try:
        return SourceRef(
            source_type=SourceType(record["source_type"]),
            source_id=record["source_id"],
            session_id=record.get("session_id"),
            locator=record.get("locator"),
            content_hash=record.get("content_hash"),
            is_private=record.get("is_private"),
            edited_by_clinician=record.get("edited_by_clinician"),
            captured_at=_parse_dt(record.get("captured_at"), "captured_at"),
            synthetic=bool(record.get("synthetic", False)),
        )
    except KeyError as exc:
        raise StoreIntegrityError(f"source_ref record missing {exc.args[0]!r}") from None


# --------------------------------------------------------------------------
# Facts
# --------------------------------------------------------------------------


def _common(element: GraphNode | GraphEdge) -> dict[str, Any]:
    scope = element.scope
    return {
        "v": RECORD_VERSION,
        "therapist_id": scope.therapist_id if scope else None,
        "client_id": scope.client_id if scope else None,
        "session_id": element.session_id,
        "attribution": element.attribution.value,
        "derivation": element.derivation.value,
        "access": element.access.value,  # type: ignore[union-attr]
        "synthetic": element.synthetic,
        "observed_at": _iso(element.observed_at),
        "observed_date": element.observed_date.isoformat() if element.observed_date else None,
        "created_at": _iso(element.created_at),
        "updated_at": _iso(element.updated_at),
        "properties": thaw(element.properties),
        "provenance": [source_ref_to_record(r) for r in element.provenance],
        "fingerprint": element.fingerprint(),
    }


def fact_to_record(fact: GraphFact) -> dict[str, Any]:
    """Encode a fact (without its review) as a storage record."""
    element = fact.element
    record = _common(element)
    if isinstance(element, GraphNode):
        record.update(kind="node", node_id=element.node_id, node_type=element.node_type.value,
                      label=element.label)
    else:
        record.update(
            kind="edge", edge_id=element.edge_id, relationship=element.relationship.value,
            source_id=element.source_id, source_type=element.source_type.value,
            target_id=element.target_id, target_type=element.target_type.value,
        )
    return record


def record_to_fact(
    record: Mapping[str, Any],
    review: ReviewRecord | None = None,
    *,
    verify_fingerprint: bool = True,
) -> GraphFact:
    """Decode a record into a validated fact, attaching ``review`` if given.

    Raises ``StoreIntegrityError`` for malformed records or fingerprint
    mismatches, and lets model validation errors propagate (a record that no
    longer satisfies the model rules must never be returned silently).

    ``verify_fingerprint=False`` is only for rows the database flagged
    ``needs_refingerprint`` after a cascade legitimately changed their
    provenance; the caller must store the recomputed fingerprint.  Model
    validation still runs in full.
    """
    if record.get("v") != RECORD_VERSION:
        raise StoreIntegrityError(f"unsupported record version {record.get('v')!r}")
    try:
        therapist_id, client_id = record["therapist_id"], record["client_id"]
        scope = GraphScope(therapist_id, client_id) if therapist_id is not None or client_id is not None else None
        common = dict(
            scope=scope,
            session_id=record["session_id"],
            provenance=tuple(record_to_source_ref(r) for r in record["provenance"]),
            attribution=Attribution(record["attribution"]),
            derivation=Derivation(record["derivation"]),
            access=AccessClassification(record["access"]),
            synthetic=bool(record["synthetic"]),
            observed_at=_parse_dt(record["observed_at"], "observed_at"),
            observed_date=_parse_date(record["observed_date"]),
            created_at=_parse_dt(record["created_at"], "created_at"),
            updated_at=_parse_dt(record["updated_at"], "updated_at"),
            properties=record["properties"],
        )
        kind = record["kind"]
        if kind == "node":
            node_type = NodeType(record["node_type"])
            if node_type is NodeType.SESSION:
                common["session_id"] = None  # recomputed by the model from node_id
            element: GraphNode | GraphEdge = GraphNode(
                node_id=record["node_id"], node_type=node_type, label=record["label"], **common)
        elif kind == "edge":
            element = GraphEdge(
                edge_id=record["edge_id"], relationship=RelationshipType(record["relationship"]),
                source_id=record["source_id"], source_type=NodeType(record["source_type"]),
                target_id=record["target_id"], target_type=NodeType(record["target_type"]), **common)
        else:
            raise StoreIntegrityError(f"unknown record kind {kind!r}")
        expected = record["fingerprint"]
    except KeyError as exc:
        raise StoreIntegrityError(f"record missing {exc.args[0]!r}") from None

    if verify_fingerprint and element.fingerprint() != expected:
        raise StoreIntegrityError(f"fingerprint mismatch for stored {kind} — record altered after write")
    if review is not None:
        element = dataclasses.replace(element, review=review)
    return GraphFact(element)


def fact_key(record_or_fact: Mapping[str, Any] | GraphFact) -> str:
    """Stable fact id (``node:<id>`` / ``edge:<id>``) for a record or a fact."""
    if isinstance(record_or_fact, GraphFact):
        return record_or_fact.fact_id
    kind = record_or_fact["kind"]
    return f"{kind}:{record_or_fact['node_id' if kind == 'node' else 'edge_id']}"


# --------------------------------------------------------------------------
# Reviews
# --------------------------------------------------------------------------


def review_to_record(review: ReviewRecord) -> dict[str, Any]:
    return {
        "v": RECORD_VERSION,
        "decision": review.decision.value,
        "reviewer_id": review.reviewer_id,
        "reviewer_role": review.reviewer_role.value,
        "reviewed_at": _iso(review.reviewed_at),
        "fact_fingerprint": review.fact_fingerprint,
        "evidence_ids": list(review.evidence_ids),
        "evidence_fingerprint": review.evidence_fingerprint,
    }


def record_to_review(record: Mapping[str, Any]) -> ReviewRecord:
    if record.get("v") != RECORD_VERSION:
        raise StoreIntegrityError(f"unsupported review record version {record.get('v')!r}")
    try:
        return ReviewRecord(
            decision=ReviewStatus(record["decision"]),
            reviewer_id=record["reviewer_id"],
            reviewer_role=ReviewerRole(record["reviewer_role"]),
            reviewed_at=_parse_dt(record["reviewed_at"], "reviewed_at"),
            fact_fingerprint=record["fact_fingerprint"],
            evidence_ids=tuple(record["evidence_ids"]),
            evidence_fingerprint=record["evidence_fingerprint"],
        )
    except KeyError as exc:
        raise StoreIntegrityError(f"review record missing {exc.args[0]!r}") from None


def text_values(fact: GraphFact) -> list[str]:
    """Free-text values of a fact (label and property strings), for boundary checks."""
    values: list[str] = []
    element = fact.element
    if isinstance(element, GraphNode):
        values.append(element.label)

    def walk(value: Any) -> None:
        if isinstance(value, str):
            values.append(value)
        elif isinstance(value, Mapping):
            for inner in value.values():
                walk(inner)
        elif isinstance(value, (list, tuple)):
            for inner in value:
                walk(inner)

    walk(thaw(element.properties))
    return values


__all__ = [
    "RECORD_VERSION", "StoreIntegrityError", "dumps", "fact_key", "fact_to_record", "loads",
    "record_to_fact", "record_to_review", "record_to_source_ref", "review_to_record",
    "source_ref_to_record", "text_values",
]
