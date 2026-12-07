"""Unit tests for STAAD graph models (standard-library unittest)."""

from __future__ import annotations

import dataclasses
import sys
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph import models  # noqa: E402
from staad_graph.models import (  # noqa: E402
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
    deep_freeze,
    validate_edge_endpoints,
)
from staad_graph.ontology import (  # noqa: E402
    AccessClassification,
    CausalRelationshipError,
    NodeType,
    OntologyError,
    RelationshipType,
)
from test_staad_graph_support import (  # noqa: E402
    HASH_A,
    OTHER_CLIENT,
    OTHER_THERAPIST,
    SCOPE,
    T0,
    T1,
    ai_fact,
    client_anchor,
    concept,
    edge,
    fixture_ref,
    knowledge_ref,
    note_ref,
    observation,
    pattern,
    report_ref,
    risk_event,
    session_anchor,
)


def diagnosis(condition, **overrides):
    values = dict(attribution=Attribution.CLINICIAN_ENTERED,
                  provenance=(SourceRef(source_type=SourceType.CLINICIAN_ENTRY, source_id="ce-1", content_hash=HASH_A),))
    values.update(overrides)
    return edge("dx", RelationshipType.HAS_DOCUMENTED_CONDITION, client_anchor(), condition, **values)

A = AccessClassification


def node(**overrides) -> GraphNode:
    return observation(**overrides).node


def review_record(**overrides) -> ReviewRecord:
    values = dict(decision=ReviewStatus.CONFIRMED, reviewer_id="therapist-a",
                  reviewer_role=ReviewerRole.CLINICIAN, reviewed_at=T1, fact_fingerprint=HASH_A)
    values.update(overrides)
    return ReviewRecord(**values)


class ScopeTests(unittest.TestCase):
    def test_valid_scope_and_equality(self) -> None:
        self.assertEqual(SCOPE, GraphScope("therapist-a", "client-1"))
        self.assertNotEqual(SCOPE, OTHER_CLIENT)
        self.assertNotEqual(SCOPE, OTHER_THERAPIST)

    def test_invalid_ids(self) -> None:
        for bad in ("", " ", "has space", "a/b", None, 7, "x" * 201):
            with self.assertRaises((ValueError, TypeError)):
                GraphScope(therapist_id=bad, client_id="client-1")  # type: ignore[arg-type]

    def test_from_mapping_rejects_firebase_uid_keys(self) -> None:
        for key in ("therapist_uid", "therapistUid", "uid"):
            with self.assertRaises(ScopeError):
                GraphScope.from_mapping({key: "abc", "therapist_id": "t", "client_id": "c"})
        with self.assertRaises(ScopeError):
            GraphScope.from_mapping({"therapist_id": "t"})

    def test_no_model_has_a_uid_field(self) -> None:
        for cls in (GraphScope, SourceRef, GraphNode, GraphEdge, GraphFact, GraphContext, ReviewRecord):
            names = {f.name for f in dataclasses.fields(cls)}
            self.assertFalse({n for n in names if "uid" in n.lower()}, cls)


class SourceRefTests(unittest.TestCase):
    def test_private_flag_only_on_notes(self) -> None:
        self.assertTrue(note_ref(private=True).is_private_note)
        with self.assertRaises(ValueError):
            SourceRef(source_type=SourceType.SESSION_REPORT, source_id="r", is_private=True)

    def test_unknown_note_privacy_fails_closed(self) -> None:
        self.assertTrue(note_ref(private=None).is_private_note)
        self.assertTrue(note_ref(private=None, source_type=SourceType.PROGRESS_NOTE).is_private_note)
        self.assertFalse(note_ref(private=False).is_private_note)

    def test_edited_flag_only_on_session_reports(self) -> None:
        self.assertTrue(report_ref(edited=True).edited_by_clinician)
        with self.assertRaises(ValueError):
            SourceRef(source_type=SourceType.THERAPIST_NOTE, source_id="n", edited_by_clinician=True)

    def test_content_hash_format(self) -> None:
        for bad in ("abc", "A" * 64, "g" * 64):
            with self.assertRaises(ValueError):
                report_ref(content_hash=bad)

    def test_synthetic_only_types(self) -> None:
        for source_type in (SourceType.SYNTHETIC_FIXTURE, SourceType.SYNTHETIC_CLIENT_RECORD):
            with self.assertRaises(ValueError):
                SourceRef(source_type=source_type, source_id="x")

    def test_client_specificity(self) -> None:
        self.assertTrue(note_ref().is_client_specific)
        self.assertFalse(knowledge_ref().is_client_specific)
        self.assertTrue(SourceRef(source_type=SourceType.KNOWLEDGE_DOCUMENT, source_id="k",
                                  session_id="s").is_client_specific)


class NodeTests(unittest.TestCase):
    def test_valid_client_fact_and_default_access(self) -> None:
        n = node()
        self.assertIs(n.access, A.STANDARD)
        self.assertIs(n.review_status, ReviewStatus.UNREVIEWED)

    def test_client_fact_requires_scope(self) -> None:
        with self.assertRaises(ScopeError):
            node(scope=None)

    def test_knowledge_rejects_scope_and_session(self) -> None:
        with self.assertRaises(ScopeError):
            concept(scope=SCOPE)
        with self.assertRaises(ScopeError):
            concept(session_id="session-1")

    def test_unknown_type_and_bad_label(self) -> None:
        with self.assertRaises(OntologyError):
            node(node_type="Diagnosis")
        for label in ("", "   ", "x" * 501):
            with self.assertRaises(ValueError):
                node(label=label)

    def test_timestamps(self) -> None:
        with self.assertRaises(ValueError):
            node(created_at=datetime(2026, 1, 1), updated_at=datetime(2026, 1, 1))
        with self.assertRaises(ValueError):
            node(updated_at=T0 - timedelta(seconds=1))

    def test_date_only_observation(self) -> None:
        n = node(observed_date=date(2026, 1, 1))
        self.assertEqual(n.observed_date, date(2026, 1, 1))
        with self.assertRaises(ValueError):
            node(observed_date=date(2026, 1, 1), observed_at=T0)
        with self.assertRaises(TypeError):
            node(observed_date=T0)

    def test_risk_event_is_always_restricted(self) -> None:
        self.assertIs(risk_event().access, A.RESTRICTED)
        with self.assertRaises(ValueError):
            risk_event(access=A.STANDARD)

    def test_anchors(self) -> None:
        self.assertEqual(client_anchor().node.node_id, SCOPE.client_id)
        with self.assertRaises(ScopeError):
            client_anchor(node_id="client-2")
        self.assertEqual(session_anchor("session-9").node.session_id, "session-9")

    def test_synthetic_taint_cannot_be_laundered(self) -> None:
        with self.assertRaises(ValueError):
            node(provenance=(fixture_ref(),), synthetic=False)


class DeepImmutabilityTests(unittest.TestCase):
    def test_nested_properties_are_frozen(self) -> None:
        n = node(properties={"meta": {"tags": ["a", {"k": "v"}]}})
        meta = n.properties["meta"]
        with self.assertRaises(TypeError):
            meta["x"] = 1  # type: ignore[index]
        self.assertIsInstance(meta["tags"], tuple)
        with self.assertRaises(TypeError):
            meta["tags"][1]["k"] = "w"  # type: ignore[index]

    def test_input_mutation_does_not_leak_in(self) -> None:
        source = {"tags": ["a"]}
        n = node(properties=source)
        source["tags"].append("b")
        self.assertEqual(n.properties["tags"], ("a",))

    def test_forbidden_keys_at_any_depth(self) -> None:
        for props in ({"phone": "x"}, {"therapist_uid": "x"}, {"meta": {"email": "x"}},
                      {"items": [{"dateOfBirth": "x"}]}):
            with self.assertRaises(ValueError):
                node(properties=props)

    def test_non_json_values_rejected(self) -> None:
        with self.assertRaises(TypeError):
            deep_freeze({"when": T0})
        with self.assertRaises(TypeError):
            deep_freeze({"s": {1, 2}})


class KnowledgeIsolationTests(unittest.TestCase):
    def test_knowledge_node_cannot_cite_client_sources(self) -> None:
        for ref in (report_ref(), note_ref(), SourceRef(source_type=SourceType.PROGRESS_METRIC, source_id="m"),
                    SourceRef(source_type=SourceType.SESSION_RECORD, source_id="s"),
                    SourceRef(source_type=SourceType.SYNTHETIC_CLIENT_RECORD, source_id="r", synthetic=True)):
            with self.assertRaises(ScopeError, msg=ref.source_type):
                concept(provenance=(ref,), synthetic=ref.synthetic)

    def test_knowledge_node_cannot_cite_session_bound_document(self) -> None:
        with self.assertRaises(ScopeError):
            concept(provenance=(SourceRef(source_type=SourceType.KNOWLEDGE_DOCUMENT, source_id="k",
                                          session_id="session-1"),))

    def test_knowledge_edge_cannot_cite_client_sources(self) -> None:
        approach = concept("dbt", NodeType.THERAPY_APPROACH)
        domain = concept("sd", NodeType.SKILL_DOMAIN)
        self.assertIsNone(edge("k-1", RelationshipType.HAS_SKILL_DOMAIN, approach, domain).scope)
        with self.assertRaises(ScopeError):
            edge("k-2", RelationshipType.HAS_SKILL_DOMAIN, approach, domain, provenance=(note_ref(),))

    def test_knowledge_allowed_sources(self) -> None:
        concept(provenance=(knowledge_ref(), fixture_ref()), synthetic=True)


class AssertionTests(unittest.TestCase):
    def test_knowledge_assertion_fixed(self) -> None:
        with self.assertRaises(AssertionValidationError):
            concept(derivation=Derivation.AI_EXTRACTED)
        with self.assertRaises(AssertionValidationError):
            node(attribution=Attribution.KNOWLEDGE_SOURCE)

    def test_record_linkage_only_for_anchors(self) -> None:
        with self.assertRaises(AssertionValidationError):
            node(attribution=Attribution.RECORD_SYSTEM, derivation=Derivation.RECORD_LINKAGE,
                 provenance=(SourceRef(source_type=SourceType.SESSION_RECORD, source_id="s"),))
        with self.assertRaises(AssertionValidationError):
            client_anchor(derivation=Derivation.CLINICIAN_ENTRY, attribution=Attribution.CLINICIAN_ENTERED)

    def test_record_linkage_sources(self) -> None:
        with self.assertRaises(AssertionValidationError):
            client_anchor(provenance=(note_ref(),))

    def test_session_report_facts_must_be_ai_derived(self) -> None:
        for derivation in (Derivation.CLINICIAN_ENTRY, Derivation.STRUCTURED_IMPORT):
            with self.assertRaises(AssertionValidationError):
                ai_fact(derivation=derivation)
        self.assertTrue(ai_fact().node.is_ai_generated)

    def test_edited_session_report_is_still_ai_derived(self) -> None:
        with self.assertRaises(AssertionValidationError):
            ai_fact(provenance=(report_ref(edited=True),), derivation=Derivation.CLINICIAN_ENTRY)
        with self.assertRaises(AssertionValidationError):
            ai_fact(provenance=(report_ref(edited=True),), attribution=Attribution.CLINICIAN_OBSERVED)

    def test_mixed_sources_with_a_report_are_ai_derived(self) -> None:
        with self.assertRaises(AssertionValidationError):
            node(provenance=(note_ref(), report_ref()))

    def test_clinician_entry_requires_clinician_sources(self) -> None:
        with self.assertRaises(AssertionValidationError):
            node(provenance=(SourceRef(source_type=SourceType.MODULE_EVENT, source_id="m"),))
        node(provenance=(SourceRef(source_type=SourceType.CLINICIAN_ENTRY, source_id="ce"),))

    def test_structured_import_requires_structured_sources(self) -> None:
        with self.assertRaises(AssertionValidationError):
            node(derivation=Derivation.STRUCTURED_IMPORT, provenance=(note_ref(),))
        node(derivation=Derivation.STRUCTURED_IMPORT, attribution=Attribution.CLIENT_REPORTED,
             provenance=(SourceRef(source_type=SourceType.MODULE_EVENT, source_id="m"),))

    def test_assertions_validated_on_edges(self) -> None:
        with self.assertRaises(AssertionValidationError):
            edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept(),
                 provenance=(report_ref(),), derivation=Derivation.CLINICIAN_ENTRY)
        with self.assertRaises(AssertionValidationError):
            edge("e-2", RelationshipType.NOTES_SYMPTOM, observation(), concept(),
                 attribution=Attribution.RECORD_SYSTEM, derivation=Derivation.RECORD_LINKAGE)
        with self.assertRaises(AssertionValidationError):
            edge("e-3", RelationshipType.HAS_SESSION, client_anchor(), session_anchor(),
                 attribution=Attribution.CLINICIAN_OBSERVED, derivation=Derivation.CLINICIAN_ENTRY)

    def test_diagnosis_never_ai_derived(self) -> None:
        condition = concept("cond-1", NodeType.CONDITION)
        for derivation in (Derivation.AI_INFERRED, Derivation.AI_EXTRACTED, Derivation.TRANSCRIPT_DERIVED):
            with self.assertRaises(AssertionValidationError):
                diagnosis(condition, derivation=derivation)
        with self.assertRaises(AssertionValidationError):
            diagnosis(condition, attribution=Attribution.CLIENT_REPORTED)
        ok = diagnosis(condition)
        self.assertIs(ok.derivation, Derivation.CLINICIAN_ENTRY)
        profile = SourceRef(source_type=SourceType.CLIENT_PROFILE, source_id="p", content_hash=HASH_A)
        imported = diagnosis(condition, derivation=Derivation.STRUCTURED_IMPORT, provenance=(profile,))
        self.assertIs(imported.derivation, Derivation.STRUCTURED_IMPORT)

    def test_diagnosis_sources_restricted(self) -> None:
        """D9: progress metrics, in-call notes, therapist notes and module events never establish a diagnosis."""
        condition = concept("cond-1", NodeType.CONDITION)
        for source_type in (SourceType.PROGRESS_METRIC, SourceType.IN_CALL_NOTE, SourceType.THERAPIST_NOTE,
                            SourceType.PROGRESS_NOTE, SourceType.MODULE_EVENT):
            ref = SourceRef(source_type=source_type, source_id="s", content_hash=HASH_A,
                            is_private=False if source_type in (SourceType.THERAPIST_NOTE, SourceType.PROGRESS_NOTE) else None)
            for derivation in (Derivation.CLINICIAN_ENTRY, Derivation.STRUCTURED_IMPORT, Derivation.UNKNOWN):
                with self.assertRaises(AssertionValidationError, msg=(source_type, derivation)):
                    diagnosis(condition, derivation=derivation, provenance=(ref,))

    def test_diagnostic_language_blocked_on_ai_facts(self) -> None:
        """D9: AI facts cannot smuggle a diagnosis in through a symptom or pattern label."""
        for label in ("Probable ADHD", "Meets criteria for GAD", "Diagnosed with depression",
                      "Likely has an anxiety disorder", "Suspected autism", "Suffers from panic disorder"):
            with self.assertRaises(AssertionValidationError, msg=label):
                ai_fact(node_type=NodeType.CLIENT_SYMPTOM, label=label)
            with self.assertRaises(AssertionValidationError, msg=label):
                pattern(label=label)
        self.assertEqual(ai_fact(node_type=NodeType.CLIENT_SYMPTOM, label="Low mood most evenings").node.label,
                         "Low mood most evenings")

    def test_diagnostic_language_allowed_where_not_ai_derived(self) -> None:
        clinician = observation(label="Reports a prior ADHD diagnosis from school records")
        self.assertIs(clinician.derivation, Derivation.CLINICIAN_ENTRY)
        self.assertEqual(concept("c", NodeType.CONDITION, label="Social anxiety disorder").node.label,
                         "Social anxiety disorder")


class HashRequirementTests(unittest.TestCase):
    """D1: hashes on AI-written sources and on every fact that needs review."""

    def test_ai_written_sources_require_hash(self) -> None:
        for source_type in (SourceType.SESSION_REPORT, SourceType.AI_INSIGHT):
            with self.assertRaises(ValueError):
                SourceRef(source_type=source_type, source_id="r")

    def test_facts_needing_review_require_hashed_sources(self) -> None:
        unhashed_note = note_ref(content_hash=None)
        with self.assertRaises(AssertionValidationError):
            ai_fact(provenance=(unhashed_note,))
        with self.assertRaises(AssertionValidationError):
            pattern(provenance=(unhashed_note,))
        with self.assertRaises(AssertionValidationError):
            edge("e-ai", RelationshipType.NOTES_SYMPTOM, observation(), concept(),
                 provenance=(unhashed_note,), derivation=Derivation.AI_EXTRACTED)

    def test_clinician_entries_may_omit_hash(self) -> None:
        self.assertIsNone(observation(provenance=(note_ref(content_hash=None),)).provenance[0].content_hash)


class ModuleEventAttributionTests(unittest.TestCase):
    """D6: who a structured source may attribute a statement to."""

    def module_event(self) -> SourceRef:
        return SourceRef(source_type=SourceType.MODULE_EVENT, source_id="m1", session_id="session-1")

    def test_module_event_cannot_become_clinician_statement(self) -> None:
        for attribution in (Attribution.CLINICIAN_OBSERVED, Attribution.CLINICIAN_ENTERED,
                            Attribution.INFORMANT_REPORTED, Attribution.SYSTEM_GENERATED):
            with self.assertRaises(AssertionValidationError, msg=attribution):
                node(provenance=(self.module_event(),), derivation=Derivation.STRUCTURED_IMPORT,
                     attribution=attribution)

    def test_module_event_mixed_with_note_still_refused(self) -> None:
        with self.assertRaises(AssertionValidationError):
            node(provenance=(note_ref(), self.module_event()), derivation=Derivation.CLINICIAN_ENTRY)

    def test_module_event_client_reported_allowed(self) -> None:
        f = node(provenance=(self.module_event(),), derivation=Derivation.STRUCTURED_IMPORT,
                 attribution=Attribution.CLIENT_REPORTED)
        self.assertIs(f.attribution, Attribution.CLIENT_REPORTED)

    def test_other_structured_sources(self) -> None:
        metric = SourceRef(source_type=SourceType.PROGRESS_METRIC, source_id="pm")
        self.assertIs(node(provenance=(metric,), derivation=Derivation.STRUCTURED_IMPORT,
                           attribution=Attribution.CLINICIAN_ENTERED).attribution, Attribution.CLINICIAN_ENTERED)
        profile = SourceRef(source_type=SourceType.CLIENT_PROFILE, source_id="p")
        with self.assertRaises(AssertionValidationError):
            node(provenance=(profile,), derivation=Derivation.STRUCTURED_IMPORT, attribution=Attribution.CLIENT_REPORTED)


class ReviewRecordTests(unittest.TestCase):
    def test_record_validation(self) -> None:
        with self.assertRaises(ValueError):
            review_record(decision=ReviewStatus.UNREVIEWED)
        with self.assertRaises(ValueError):
            review_record(fact_fingerprint="nope")
        with self.assertRaises(ValueError):
            review_record(evidence_ids=("b", "a"), evidence_fingerprint=HASH_A)
        with self.assertRaises(ValueError):
            review_record(evidence_ids=("a",))
        self.assertEqual(review_record(evidence_ids=("a", "b"), evidence_fingerprint=HASH_A).evidence_ids, ("a", "b"))

    def test_client_fact_reviewer_must_be_owning_clinician(self) -> None:
        self.assertIs(node(review=review_record()).review_status, ReviewStatus.CONFIRMED)
        with self.assertRaises(ScopeError):
            node(review=review_record(reviewer_id="therapist-b"))
        with self.assertRaises(PermissionError):
            node(review=review_record(reviewer_role=ReviewerRole.KNOWLEDGE_CURATOR))

    def test_review_cannot_precede_fact_creation(self) -> None:
        """D8."""
        with self.assertRaises(ValueError):
            node(review=review_record(reviewed_at=T0 - timedelta(seconds=1)))
        self.assertEqual(node(review=review_record(reviewed_at=T0)).review.reviewed_at, T0)

    def test_knowledge_fact_reviewer_must_be_curator(self) -> None:
        with self.assertRaises(PermissionError):
            concept(review=review_record())
        concept(review=review_record(reviewer_role=ReviewerRole.KNOWLEDGE_CURATOR, reviewer_id="curator-1"))


class FingerprintTests(unittest.TestCase):
    def test_stable_and_excludes_review_and_timestamps(self) -> None:
        a = node()
        b = dataclasses.replace(a, review=review_record(), updated_at=T1)
        self.assertEqual(a.fingerprint(), b.fingerprint())

    def test_changes_with_content_and_source_hash(self) -> None:
        base = ai_fact().node
        self.assertNotEqual(base.fingerprint(), dataclasses.replace(base, label="Changed").fingerprint())
        rehashed = dataclasses.replace(base, provenance=(report_ref(content_hash="b" * 64),))
        self.assertNotEqual(base.fingerprint(), rehashed.fingerprint())
        self.assertNotEqual(base.fingerprint(),
                            dataclasses.replace(base, properties={"x": 1}).fingerprint())


class EdgeTests(unittest.TestCase):
    def test_valid_edge(self) -> None:
        e = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept())
        validate_edge_endpoints(e.edge, observation().node, concept().node)

    def test_unsupported_and_causal(self) -> None:
        with self.assertRaises(OntologyError):
            edge("e-1", RelationshipType.HAS_GOAL, observation(), concept())
        with self.assertRaises(CausalRelationshipError):
            edge("e-1", "CAUSES", observation(), concept())

    def test_risk_edge_inherits_restriction(self) -> None:
        link = edge("e-risk", RelationshipType.HAS_RISK_EVENT, client_anchor(), risk_event())
        self.assertIs(link.access, A.RESTRICTED)
        with self.assertRaises(ValueError):
            edge("e-risk", RelationshipType.HAS_RISK_EVENT, client_anchor(), risk_event(), access=A.STANDARD)

    def test_edge_less_restricted_than_endpoint_rejected(self) -> None:
        raised = observation(access=A.RESTRICTED)
        link = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept())
        with self.assertRaises(ValueError):
            validate_edge_endpoints(link.edge, raised.node, concept().node)

    def test_cross_scope_and_type_mismatch(self) -> None:
        link = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept())
        for other in (OTHER_CLIENT, OTHER_THERAPIST):
            with self.assertRaises(ScopeError):
                validate_edge_endpoints(link.edge, observation(scope=other).node, concept().node)
        with self.assertRaises(OntologyError):
            validate_edge_endpoints(link.edge, ai_fact("obs-1").node, concept().node)

    def test_synthetic_mixing_rejected(self) -> None:
        link = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept())
        synthetic = observation(provenance=(fixture_ref(),), synthetic=True,
                                derivation=Derivation.STRUCTURED_IMPORT)
        with self.assertRaises(ValueError):
            validate_edge_endpoints(link.edge, synthetic.node, concept().node)


class FactAndContextTests(unittest.TestCase):
    """GraphContext invariants.  ``ctx`` uses the private seal deliberately, to prove
    the content re-validation holds even if the factory were bypassed (D4)."""

    def ctx(self, facts, purpose=ContextPurpose.AI_PROMPT, synthetic=False) -> GraphContext:
        """Simulate a seal bypass: mint a seal matching these exact fields, then let the
        context's own full policy revalidation decide (N2 defence in depth)."""
        environment = "test" if synthetic else "production"
        facts = tuple(facts)
        binding = models.context_binding(scope=SCOPE, purpose=purpose, environment=environment,
                                         facts=facts, policy_version="t", built_at=T0)
        return GraphContext(scope=SCOPE, purpose=purpose, facts=facts, policy_version="t", built_at=T0,
                            environment=environment, _seal=models._mint_seal(binding))

    def test_direct_construction_refused(self) -> None:
        with self.assertRaises(PermissionError):
            GraphContext(scope=SCOPE, purpose=ContextPurpose.AI_PROMPT, facts=(), policy_version="t", built_at=T0,
                         environment="production")
        with self.assertRaises(PermissionError):
            GraphContext(SCOPE, ContextPurpose.AI_PROMPT, (), "t", T0, "production", object())
        with self.assertRaises(PermissionError):  # a registered seal for different contents
            seal = models._mint_seal("0" * 64)
            GraphContext(SCOPE, ContextPurpose.AI_PROMPT, (), "t", T0, "production", seal)

    def test_revalidation_blocks_private_and_unreviewed_even_with_seal(self) -> None:
        with self.assertRaises(PermissionError):
            self.ctx([observation(provenance=(note_ref(private=True),))])
        with self.assertRaises(PermissionError):
            self.ctx([ai_fact()])
        with self.assertRaises(PermissionError):
            self.ctx([pattern()])
        with self.assertRaises(PermissionError):
            self.ctx([ai_fact(derivation=Derivation.TRANSCRIPT_DERIVED)])
        with self.assertRaises(PermissionError):
            self.ctx([observation(provenance=())])
        self.assertEqual(len(self.ctx([ai_fact()], purpose=ContextPurpose.CLINICIAN_VIEW).facts), 1)

    def test_revalidation_blocks_edges_without_endpoints(self) -> None:
        link = edge("e-1", RelationshipType.NOTES_SYMPTOM, observation(), concept())
        with self.assertRaises(PermissionError):
            self.ctx([observation(), link])
        self.assertEqual(len(self.ctx([observation(), concept(), link]).facts), 3)

    def test_fact_delegation(self) -> None:
        f = observation(provenance=(note_ref("session-2"),))
        self.assertEqual(f.session_id, "session-1")  # own session only, never from provenance
        self.assertFalse(f.needs_review)
        self.assertTrue(ai_fact().needs_review)
        self.assertTrue(risk_event().touches_risk_event)
        with self.assertRaises(TypeError):
            GraphFact("not a node")  # type: ignore[arg-type]

    def test_context_has_no_counts(self) -> None:
        names = {f.name for f in dataclasses.fields(GraphContext)}
        self.assertFalse({n for n in names if "count" in n or "exclud" in n})

    def test_prompt_context_rejects_restricted_and_risk(self) -> None:
        with self.assertRaises(PermissionError):
            self.ctx([risk_event()])
        with self.assertRaises(PermissionError):
            self.ctx([observation(access=A.RESTRICTED)])
        self.ctx([risk_event()], purpose=ContextPurpose.SAFETY_REVIEW)

    def test_shared_summary_rejects_sensitive(self) -> None:
        with self.assertRaises(PermissionError):
            self.ctx([observation(access=A.SENSITIVE)], purpose=ContextPurpose.SHARED_SUMMARY)

    def test_context_scope_and_duplicates(self) -> None:
        for scope in (OTHER_CLIENT, OTHER_THERAPIST):
            with self.assertRaises(ScopeError):
                self.ctx([observation(scope=scope)])
        with self.assertRaises(ValueError):
            self.ctx([observation(), observation()])

    def test_context_cannot_mix_synthetic(self) -> None:
        synthetic = observation(provenance=(fixture_ref(),), synthetic=True, derivation=Derivation.STRUCTURED_IMPORT)
        with self.assertRaises(ValueError):
            self.ctx([synthetic])
        with self.assertRaises(ValueError):
            self.ctx([synthetic, observation("obs-2")], synthetic=True)

    def test_module_has_no_database_imports(self) -> None:
        source = Path(models.__file__).read_text(encoding="utf-8")
        for name in ("psycopg", "prisma", "neo4j", "sqlalchemy", "asyncpg"):
            self.assertNotIn(f"import {name}", source)


if __name__ == "__main__":
    unittest.main()
