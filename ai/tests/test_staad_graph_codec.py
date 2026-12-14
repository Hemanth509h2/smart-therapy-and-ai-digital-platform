"""Model <-> storage record mapping tests (Phase 2B)."""

from __future__ import annotations

import dataclasses
import json
import sys
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph.codec import (  # noqa: E402
    RECORD_VERSION,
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
from staad_graph.models import AssertionValidationError, Derivation, GraphFact, ReviewStatus  # noqa: E402
from staad_graph.normalizer import normalize_all  # noqa: E402
from staad_graph.ontology import AccessClassification, NodeType, RelationshipType  # noqa: E402
from test_staad_graph_support import (  # noqa: E402
    ai_fact,
    authority,
    client_anchor,
    concept,
    edge,
    fixture_ref,
    observation,
    pattern,
    report_ref,
    risk_event,
    session_anchor,
)

R = RelationshipType


def round_trip(fact: GraphFact, review=None) -> GraphFact:
    return record_to_fact(loads(dumps(fact_to_record(fact))), review)


class RoundTripTests(unittest.TestCase):
    def test_nodes_edges_and_knowledge(self) -> None:
        o = observation(properties={"tags": ["a", {"k": 1}], "score": 2.5, "flag": True, "none": None})
        facts = [o, ai_fact(), client_anchor(), session_anchor(), concept(), risk_event(), pattern(),
                 edge("e-1", R.NOTES_SYMPTOM, o, concept()),
                 edge("e-2", R.HAS_SKILL_DOMAIN, concept("dbt", NodeType.THERAPY_APPROACH),
                      concept("sd", NodeType.SKILL_DOMAIN))]
        for fact in facts:
            self.assertEqual(round_trip(fact), fact, fact.fact_id)

    def test_date_only_and_timestamps(self) -> None:
        fact = observation(observed_date=date(2026, 1, 1))
        back = round_trip(fact)
        self.assertEqual(back.element.observed_date, date(2026, 1, 1))
        self.assertIsNone(back.element.observed_at)
        self.assertEqual(back.element.created_at.tzinfo is not None, True)

    def test_review_round_trip_and_attachment(self) -> None:
        auth = authority()
        reviewed = auth.review(ai_fact(), reviewer=auth.clinician_reviewer(therapist_id="therapist-a"),
                               decision=ReviewStatus.CONFIRMED)
        review = record_to_review(loads(dumps(review_to_record(reviewed.review))))
        self.assertEqual(review, reviewed.review)
        self.assertEqual(round_trip(reviewed, review), reviewed)  # review stored separately, then re-attached

    def test_fact_records_never_embed_reviews(self) -> None:
        auth = authority()
        reviewed = auth.review(ai_fact(), reviewer=auth.clinician_reviewer(therapist_id="therapist-a"),
                               decision=ReviewStatus.CONFIRMED)
        self.assertNotIn("review", fact_to_record(reviewed))

    def test_all_synthetic_dataset_facts_round_trip(self) -> None:
        count = 0
        for pkg in normalize_all().values():
            for fact in pkg.facts:
                self.assertEqual(round_trip(fact), fact, fact.fact_id)
                count += 1
        self.assertGreater(count, 100)

    def test_canonical_json_is_deterministic(self) -> None:
        a = dumps(fact_to_record(observation(properties={"b": 1, "a": 2})))
        b = dumps(fact_to_record(observation(properties={"a": 2, "b": 1})))
        self.assertEqual(a, b)
        self.assertNotIn(" ", a.split('"label"')[0])

    def test_record_shape_matches_sql_columns(self) -> None:
        record = fact_to_record(observation())
        for column in ("therapist_id", "client_id", "node_id", "node_type", "session_id", "label", "attribution",
                       "derivation", "access", "synthetic", "observed_at", "observed_date", "properties",
                       "fingerprint", "created_at", "updated_at"):
            self.assertIn(column, record)
        self.assertEqual(record["v"], RECORD_VERSION)
        edge_record = fact_to_record(edge("e-1", R.NOTES_SYMPTOM, observation(), concept()))
        for column in ("edge_id", "relationship", "source_id", "source_type", "target_id", "target_type"):
            self.assertIn(column, edge_record)
        self.assertEqual(fact_key(edge_record), "edge:e-1")
        self.assertEqual(fact_key(observation()), "node:obs-1")


class IntegrityTests(unittest.TestCase):
    def test_tampered_record_rejected(self) -> None:
        for field, value in (("label", "Edited in storage"), ("access", "sensitive"),
                             ("properties", {"injected": "x"})):
            record = fact_to_record(observation())
            record[field] = value
            with self.assertRaises(StoreIntegrityError, msg=field):
                record_to_fact(record)

    def test_tampered_provenance_hash_rejected(self) -> None:
        record = fact_to_record(ai_fact())
        record["provenance"][0]["content_hash"] = "f" * 64
        with self.assertRaises(StoreIntegrityError):
            record_to_fact(record)

    def test_records_that_violate_model_rules_are_refused(self) -> None:
        record = fact_to_record(risk_event())
        record["access"] = "standard"
        with self.assertRaises(ValueError):
            record_to_fact(record)
        record = fact_to_record(ai_fact())
        record["label"] = "Probable ADHD"
        with self.assertRaises(AssertionValidationError):
            record_to_fact(record)
        record = fact_to_record(ai_fact())
        record["derivation"] = Derivation.CLINICIAN_ENTRY.value  # report source must stay AI-derived
        with self.assertRaises(AssertionValidationError):
            record_to_fact(record)

    def test_malformed_records(self) -> None:
        record = fact_to_record(observation())
        for broken in ({**record, "v": 99}, {k: v for k, v in record.items() if k != "label"},
                       {**record, "kind": "hyperedge"}, {**record, "created_at": "yesterday"}):
            with self.assertRaises((StoreIntegrityError, KeyError, ValueError)):
                record_to_fact(broken)
        with self.assertRaises(StoreIntegrityError):
            loads("[1, 2]")
        with self.assertRaises(StoreIntegrityError):
            record_to_review({"v": 1})

    def test_review_reattached_only_if_valid_for_stored_fact(self) -> None:
        auth = authority()
        reviewed = auth.review(ai_fact(), reviewer=auth.clinician_reviewer(therapist_id="therapist-a"),
                               decision=ReviewStatus.CONFIRMED)
        foreign = dataclasses.replace(reviewed.review, reviewer_id="therapist-b")
        with self.assertRaises(Exception):
            round_trip(ai_fact(), foreign)

    def test_text_values_cover_label_and_properties(self) -> None:
        values = text_values(observation(label="Label text", properties={"a": ["x", {"b": "y"}], "n": 3}))
        self.assertEqual(sorted(values), ["Label text", "x", "y"])
        self.assertEqual(json.loads(dumps({"k": "é"})), {"k": "é"})

    def test_synthetic_and_access_preserved(self) -> None:
        synthetic = observation(provenance=(fixture_ref(),), synthetic=True, derivation=Derivation.STRUCTURED_IMPORT)
        self.assertTrue(round_trip(synthetic).synthetic)
        self.assertIs(round_trip(observation(access=AccessClassification.SENSITIVE)).access,
                      AccessClassification.SENSITIVE)
        self.assertEqual(round_trip(ai_fact(provenance=(report_ref(edited=True),))).provenance[0].edited_by_clinician,
                         True)


if __name__ == "__main__":
    unittest.main()
