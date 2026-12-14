"""Phase 1.3 regression tests for audit findings N1-N9."""

from __future__ import annotations

import copy
import dataclasses
import importlib.util
import inspect
import pickle
import sys
import unittest
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import staad_graph  # noqa: E402
from staad_graph import models, policy  # noqa: E402
from staad_graph.models import (  # noqa: E402
    AssertionValidationError,
    Attribution,
    ContextPurpose,
    Derivation,
    GraphContext,
    GraphFact,
    ReviewStatus,
    SourceRef,
    SourceType,
)
from staad_graph.ontology import AccessClassification, NodeType, RelationshipType  # noqa: E402
from staad_graph.policy import (  # noqa: E402
    MAX_CLOCK_SKEW,
    ExclusionReason,
    GraphAuthority,
    GraphView,
    build_graph_context,
    evaluate_for_context,
    evaluate_ingestion,
    validate_context_contents,
)
from test_staad_graph_support import (  # noqa: E402
    SCOPE,
    T0,
    T1,
    T2,
    TNOW,
    ai_fact,
    authority,
    client_anchor,
    concept,
    edge,
    fixed_clock,
    fixture_ref,
    note_ref,
    observation,
    pattern,
    report_ref,
)

A = AccessClassification
P = ContextPurpose
R = RelationshipType
AUTH = authority()


def grant(purpose=P.AI_PROMPT, auth=AUTH):
    return auth.context_grant(therapist_id="therapist-a", client_id="client-1", purpose=purpose)


def reasons(decision) -> set:
    return set(decision.reasons)


def confirm(fact, graph=(), auth=AUTH):
    return auth.review(fact, reviewer=auth.clinician_reviewer(therapist_id="therapist-a"),
                       decision=ReviewStatus.CONFIRMED, graph=graph)


class N1NoTestAuthorityInPackage(unittest.TestCase):
    def test_testing_module_removed_from_package(self) -> None:
        self.assertIsNone(importlib.util.find_spec("staad_graph.testing"))
        self.assertFalse(hasattr(staad_graph, "testing"))
        for name in staad_graph.__all__:
            self.assertNotIn("test", name.lower())

    def test_production_api_requires_real_verifiers(self) -> None:
        params = inspect.signature(GraphAuthority.from_deployment).parameters
        for name in ("relationship_verifier", "role_verifier"):
            self.assertIs(params[name].default, inspect.Parameter.empty, name)
            self.assertIs(params[name].kind, inspect.Parameter.KEYWORD_ONLY)
        with self.assertRaises(TypeError):
            GraphAuthority.from_deployment({})  # type: ignore[call-arg]
        with self.assertRaises(TypeError):
            GraphAuthority.from_deployment({}, relationship_verifier=True, role_verifier=True)  # type: ignore[arg-type]

    def test_no_package_source_contains_an_allow_all_verifier(self) -> None:
        package = Path(staad_graph.__file__).parent
        for path in package.glob("*.py"):
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("lambda *a: True", text, path.name)
            self.assertNotIn("allowed_pairs is None", text, path.name)

    def test_readme_states_no_test_authority_ships(self) -> None:
        readme = (Path(staad_graph.__file__).parent / "README.md").read_text(encoding="utf-8")
        self.assertIn("ships **no** test authority", readme)


class N2ContextIntegrity(unittest.TestCase):
    def confirmed_single_evidence_pattern(self):
        p = pattern()
        e1 = observation("obs-1", session="session-1")
        graph = [p, e1, edge("ev-1", R.SUPPORTED_BY_EVIDENCE, p, e1)]
        graph[0] = confirm(p, graph)
        return graph

    def test_purpose_swap_with_replace_refused(self) -> None:
        graph = self.confirmed_single_evidence_pattern()
        view_ctx = build_graph_context(graph, grant=grant(P.CLINICIAN_VIEW))
        self.assertIn("node:pattern-1", {f.fact_id for f in view_ctx.facts})
        with self.assertRaises(PermissionError):
            dataclasses.replace(view_ctx, purpose=P.AI_PROMPT)
        prompt_ctx = build_graph_context(graph, grant=grant(P.AI_PROMPT))
        self.assertNotIn("node:pattern-1", {f.fact_id for f in prompt_ctx.facts})

    def test_environment_and_scope_changes_refused(self) -> None:
        ctx = build_graph_context([observation()], grant=grant())
        self.assertEqual(ctx.environment, "production")
        self.assertFalse(ctx.synthetic)
        for change in ({"environment": "test"}, {"scope": models.GraphScope("therapist-a", "client-2")},
                       {"built_at": TNOW + timedelta(days=1)}, {"policy_version": "other"}):
            with self.assertRaises((PermissionError, models.ScopeError), msg=change):
                dataclasses.replace(ctx, **change)

    def test_re_adding_superseded_or_new_facts_refused(self) -> None:
        old = observation("goal-old", node_type=NodeType.GOAL, label="Old")
        new = observation("goal-new", node_type=NodeType.GOAL, label="New", created_at=T1, updated_at=T1)
        ctx = build_graph_context([old, new, edge("s", R.SUPERSEDES, new, old)], grant=grant())
        self.assertEqual({f.fact_id for f in ctx.facts}, {"node:goal-new"})
        with self.assertRaises(PermissionError):
            dataclasses.replace(ctx, facts=(*ctx.facts, old))

    def test_unchanged_replace_and_shallow_copy_allowed(self) -> None:
        ctx = build_graph_context([observation()], grant=grant())
        self.assertEqual(dataclasses.replace(ctx), ctx)
        self.assertEqual(copy.copy(ctx), ctx)

    def test_deepcopy_and_pickle_refused(self) -> None:
        ctx = build_graph_context([observation()], grant=grant())
        with self.assertRaises(TypeError):
            pickle.dumps(ctx)
        with self.assertRaises(TypeError):
            copy.deepcopy(ctx)

    def sealed(self, facts, purpose=P.AI_PROMPT, environment="production"):
        """Simulate a seal bypass for exactly these fields; only full revalidation stands in the way."""
        facts = tuple(facts)
        binding = models.context_binding(scope=SCOPE, purpose=purpose, environment=environment, facts=facts,
                                         policy_version="x", built_at=TNOW)
        return GraphContext(scope=SCOPE, purpose=purpose, facts=facts, policy_version="x", built_at=TNOW,
                            environment=environment, _seal=models._mint_seal(binding))

    def test_full_revalidation_catches_insufficient_pattern_evidence(self) -> None:
        with self.assertRaises(PermissionError):
            self.sealed(self.confirmed_single_evidence_pattern())

    def test_full_revalidation_catches_superseded_fact(self) -> None:
        old = observation("goal-old", node_type=NodeType.GOAL, label="Old")
        new = observation("goal-new", node_type=NodeType.GOAL, label="New", created_at=T1, updated_at=T1)
        with self.assertRaises(PermissionError):
            self.sealed([old, new, edge("s", R.SUPERSEDES, new, old)])

    def test_environment_rules_enforced(self) -> None:
        synthetic = observation("obs-s", provenance=(fixture_ref(session="session-1"),), synthetic=True,
                                derivation=Derivation.STRUCTURED_IMPORT)
        with self.assertRaises(ValueError):
            self.sealed([synthetic], environment="production")
        with self.assertRaises(ValueError):
            self.sealed([observation()], environment="test")
        with self.assertRaises(ValueError):
            self.sealed([observation()], environment="staging")

    def test_test_environment_context(self) -> None:
        test_auth = authority("test")
        synthetic = observation("obs-s", provenance=(fixture_ref(session="session-1"),), synthetic=True,
                                derivation=Derivation.STRUCTURED_IMPORT, attribution=Attribution.CLIENT_REPORTED)
        ctx = build_graph_context([synthetic], grant=grant(P.CLINICIAN_VIEW, test_auth))
        self.assertEqual((ctx.environment, ctx.synthetic), ("test", True))

    def test_validate_context_contents_reruns_full_selection(self) -> None:
        ctx = build_graph_context([observation(), concept()], grant=grant())
        validate_context_contents(ctx)  # does not raise for a policy-built context


class N3DiagnosisLikeContent(unittest.TestCase):
    EVASIVE = ("Possible ADHD", "Likely ADHD", "ADHD-like presentation", "Indicative of ADHD", "Rule out ADHD",
               "Presentation consistent with ADHD", "Probable ADHD", "Meets criteria", "Suspected autism",
               "Suggestive of depression", "Screened positive for anxiety", "Features of OCD")

    def test_evasive_labels_refused_on_ai_facts_and_patterns(self) -> None:
        for label in self.EVASIVE:
            with self.assertRaises(AssertionValidationError, msg=label):
                ai_fact(node_type=NodeType.CLIENT_SYMPTOM, label=label)
            with self.assertRaises(AssertionValidationError, msg=label):
                pattern(label=label)

    def test_property_text_is_inspected(self) -> None:
        for props in ({"summary": "Probable ADHD"}, {"notes": ["ok", "Rule out ADHD"]},
                      {"detail": {"assessment": "Presentation consistent with ADHD"}}):
            with self.assertRaises(AssertionValidationError, msg=props):
                ai_fact(properties=props)
            with self.assertRaises(AssertionValidationError, msg=props):
                pattern(properties=props)

    def test_observational_wording_allowed(self) -> None:
        for label in ("Reports difficulty starting tasks", "Low mood most evenings", "Avoided speaking in group"):
            self.assertEqual(ai_fact(node_type=NodeType.CLIENT_SYMPTOM, label=label).node.label, label)

    def test_documented_over_blocking(self) -> None:
        with self.assertRaises(AssertionValidationError):
            ai_fact(label="Possible sleep disruption")

    def test_non_ai_clinician_facts_not_filtered(self) -> None:
        self.assertEqual(observation(label="Probable ADHD per school report").node.label,
                         "Probable ADHD per school report")

    def test_ai_edges_cannot_reach_condition_level_concepts(self) -> None:
        symptom = ai_fact("ai-s", node_type=NodeType.CLIENT_SYMPTOM, label="Inattention in class")
        clinical = concept("cc", NodeType.CLINICAL_CONCEPT, label="Attention regulation")
        with self.assertRaises(AssertionValidationError):
            edge("m", R.MAY_BE_ASSOCIATED_WITH, symptom, clinical, provenance=(report_ref(),),
                 derivation=Derivation.AI_INFERRED, attribution=Attribution.SYSTEM_GENERATED)
        clinician_link = edge("m2", R.MAY_BE_ASSOCIATED_WITH, observation(), clinical)
        self.assertIs(clinician_link.derivation, Derivation.CLINICIAN_ENTRY)

    def test_ai_edge_to_condition_like_knowledge_label_refused(self) -> None:
        symptom = ai_fact("ai-s", node_type=NodeType.CLIENT_SYMPTOM, label="Inattention in class")
        named = concept("sym-x", NodeType.SYMPTOM, label="Panic disorder symptom cluster")
        link = edge("n", R.HAS_DOCUMENTED_SYMPTOM, client_anchor(), named, provenance=(report_ref(),),
                    derivation=Derivation.AI_EXTRACTED, attribution=Attribution.CLIENT_REPORTED)
        ingest = AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1")
        self.assertIn(ExclusionReason.INVALID_EDGE,
                      reasons(evaluate_ingestion(link, grant=ingest, graph=(client_anchor(), named))))
        self.assertTrue(symptom)


class N4EndpointIdentity(unittest.TestCase):
    def setUp(self) -> None:
        self.real = observation("obs-r", access=A.RESTRICTED)
        self.forged = observation("obs-r")
        self.link = edge("e", R.NOTES_SYMPTOM, self.forged, concept())

    def test_duplicate_ids_rejected_everywhere(self) -> None:
        graph = (self.real, self.forged, concept())
        with self.assertRaises(ValueError):
            evaluate_for_context(self.link, grant=grant(), graph=graph)
        with self.assertRaises(ValueError):
            evaluate_ingestion(self.link, grant=AUTH.ingestion_grant(therapist_id="therapist-a", client_id="client-1"),
                               graph=graph)
        with self.assertRaises(ValueError):
            GraphView(graph)
        with self.assertRaises(ValueError):
            build_graph_context([*graph, self.link], grant=grant())

    def test_endpoints_must_be_eligible_in_single_fact_checks(self) -> None:
        private = observation("obs-p", provenance=(note_ref(private=True),))
        link = edge("e-p", R.NOTES_SYMPTOM, private, concept())
        self.assertIn(ExclusionReason.ENDPOINT_INELIGIBLE,
                      reasons(evaluate_for_context(link, grant=grant(), graph=(private, concept()))))
        unreviewed = ai_fact("ai-e", node_type=NodeType.OBSERVATION)
        link2 = edge("e-u", R.NOTES_SYMPTOM, unreviewed, concept())
        self.assertIn(ExclusionReason.ENDPOINT_INELIGIBLE,
                      reasons(evaluate_for_context(link2, grant=grant(), graph=(unreviewed, concept()))))

    def test_single_fact_and_assembly_agree(self) -> None:
        graph = [client_anchor(), observation("o1"), observation("o-p", provenance=(note_ref(private=True),)),
                 ai_fact("ai-1", node_type=NodeType.OBSERVATION), concept()]
        graph += [edge(f"e-{f.node.node_id}", R.NOTES_SYMPTOM, f, concept()) for f in graph[1:4]]
        view = GraphView(graph)
        individually = {f.fact_id for f in graph if evaluate_for_context(f, grant=grant(), graph=view)}
        assembled = {f.fact_id for f in build_graph_context(view, grant=grant()).facts}
        self.assertEqual(individually, assembled)
        self.assertEqual(assembled, {"node:client-1", "node:o1", "node:sym-avoid", "edge:e-o1"})


class N5ReviewerBinding(unittest.TestCase):
    def test_reviewer_from_another_authority_refused(self) -> None:
        other = authority()
        with self.assertRaises(PermissionError):
            AUTH.review(ai_fact(), reviewer=other.clinician_reviewer(therapist_id="therapist-a"),
                        decision=ReviewStatus.CONFIRMED)
        with self.assertRaises(PermissionError):
            AUTH.knowledge_ingestion_grant(curator=other.knowledge_curator(curator_id="curator-1"))

    def test_test_reviewer_cannot_review_production_facts(self) -> None:
        test_auth = authority("test")
        with self.assertRaises(PermissionError):
            test_auth.review(ai_fact(), reviewer=test_auth.clinician_reviewer(therapist_id="therapist-a"),
                             decision=ReviewStatus.CONFIRMED)

    def test_production_reviewer_cannot_review_synthetic_facts(self) -> None:
        synthetic = observation(provenance=(fixture_ref(session="session-1"),), synthetic=True,
                                derivation=Derivation.STRUCTURED_IMPORT)
        with self.assertRaises(PermissionError):
            AUTH.review(synthetic, reviewer=AUTH.clinician_reviewer(therapist_id="therapist-a"),
                        decision=ReviewStatus.REJECTED)
        test_auth = authority("test")
        rejected = test_auth.review(synthetic, reviewer=test_auth.clinician_reviewer(therapist_id="therapist-a"),
                                    decision=ReviewStatus.REJECTED)
        self.assertIs(rejected.review_status, ReviewStatus.REJECTED)

    def test_no_module_level_review_function(self) -> None:
        self.assertFalse(hasattr(policy, "apply_review"))


class N6TrustedClock(unittest.TestCase):
    def test_review_time_comes_from_authority_clock(self) -> None:
        reviewed = confirm(ai_fact(), auth=authority(clock=fixed_clock(T2)))
        self.assertEqual(reviewed.review.reviewed_at, T2)
        self.assertNotIn("at", inspect.signature(GraphAuthority.review).parameters)

    def test_clock_must_be_timezone_aware(self) -> None:
        from datetime import datetime
        with self.assertRaises(ValueError):
            authority(clock=lambda: datetime(2026, 1, 1))

    def test_future_dated_review_not_current(self) -> None:
        future = confirm(ai_fact(), auth=authority(clock=fixed_clock(TNOW + timedelta(days=30))))
        self.assertIn(ExclusionReason.REVIEW_FUTURE_DATED, reasons(evaluate_for_context(future, grant=grant())))
        within_skew = confirm(ai_fact(), auth=authority(clock=fixed_clock(TNOW + MAX_CLOCK_SKEW)))
        self.assertTrue(evaluate_for_context(within_skew, grant=grant()))

    def test_future_dated_pattern_review(self) -> None:
        p = pattern()
        e1, e2 = observation("obs-1", session="session-1"), observation("obs-2", session="session-2")
        graph = [p, e1, e2, edge("ev-1", R.SUPPORTED_BY_EVIDENCE, p, e1), edge("ev-2", R.SUPPORTED_BY_EVIDENCE, p, e2)]
        graph[0] = confirm(p, graph, auth=authority(clock=fixed_clock(TNOW + timedelta(days=1))))
        self.assertIn(ExclusionReason.REVIEW_FUTURE_DATED, reasons(evaluate_for_context(graph[0], grant=grant(), graph=graph)))

    def test_build_uses_trusted_clock(self) -> None:
        ctx = build_graph_context([observation()], grant=grant(auth=authority(clock=fixed_clock(T1))))
        self.assertEqual(ctx.built_at, T1)
        self.assertNotIn("now", inspect.signature(build_graph_context).parameters)

    def test_review_cannot_precede_creation_even_with_trusted_clock(self) -> None:
        with self.assertRaises(ValueError):
            confirm(ai_fact(created_at=T1, updated_at=T1), auth=authority(clock=fixed_clock(T0)))


class N7SinglePassAssembly(unittest.TestCase):
    def graph(self, n: int):
        facts = [client_anchor(), concept()]
        for i in range(n):
            o = observation(f"o{i}", session=f"s{i % 20}")
            facts += [o, edge(f"e{i}", R.NOTES_SYMPTOM, o, concept())]
        return facts

    def test_index_built_a_constant_number_of_times(self) -> None:
        counts = []
        original = policy.GraphView

        class Counting(original):  # type: ignore[misc, valid-type]
            created = 0

            def __init__(self, facts):
                Counting.created += 1
                super().__init__(facts)

        policy.GraphView = Counting
        try:
            for n in (10, 200):
                Counting.created = 0
                build_graph_context(self.graph(n), grant=grant())
                counts.append(Counting.created)
        finally:
            policy.GraphView = original
        self.assertEqual(counts[0], counts[1])
        self.assertLessEqual(counts[0], 2)  # one for assembly, one for the context's own revalidation

    def test_fingerprint_cache_never_hides_a_change(self) -> None:
        reviewed = confirm(ai_fact())
        self.assertEqual(reviewed.fingerprint(), reviewed.fingerprint())
        changed = GraphFact(dataclasses.replace(reviewed.element, label="Reports something else"))
        self.assertNotEqual(changed.fingerprint(), reviewed.fingerprint())
        self.assertIn(ExclusionReason.REVIEW_STALE, reasons(evaluate_for_context(changed, grant=grant())))
        rehashed = GraphFact(dataclasses.replace(reviewed.element, provenance=(report_ref(content_hash="e" * 64),)))
        self.assertIn(ExclusionReason.REVIEW_STALE, reasons(evaluate_for_context(rehashed, grant=grant())))

    def test_optimised_assembly_still_enforces_endpoint_access_and_provenance(self) -> None:
        restricted = observation("o-r", access=A.RESTRICTED)
        no_prov_edge = edge("e-np", R.NOTES_SYMPTOM, observation("o0"), concept(), provenance=())
        facts = [*self.graph(50), restricted, edge("e-r", R.NOTES_SYMPTOM, restricted, concept()), no_prov_edge]
        facts = [f for f in facts if f.fact_id != "edge:e0"]
        ids = {f.fact_id for f in build_graph_context(facts, grant=grant()).facts}
        self.assertNotIn("node:o-r", ids)
        self.assertNotIn("edge:e-r", ids)
        self.assertNotIn("edge:e-np", ids)
        self.assertIn("edge:e1", ids)


class N8Serialization(unittest.TestCase):
    def test_models_and_contexts_are_not_picklable(self) -> None:
        with self.assertRaises(TypeError):
            pickle.dumps(observation())
        with self.assertRaises(TypeError):
            pickle.dumps(build_graph_context([observation()], grant=grant()))

    def test_safe_approach_documented(self) -> None:
        self.assertIn("not picklable", GraphContext.__doc__)
        self.assertIn("build_graph_context", GraphContext.__doc__)


class N9SupersessionPolicyDocumented(unittest.TestCase):
    def test_current_behaviour_pinned(self) -> None:
        old = observation("goal-old", node_type=NodeType.GOAL, label="Old")
        restricted_new = observation("goal-new", node_type=NodeType.GOAL, label="New", created_at=T1, updated_at=T1,
                                     access=A.RESTRICTED)
        link = edge("s", R.SUPERSEDES, restricted_new, old, access=A.RESTRICTED)
        ids = {f.fact_id for f in build_graph_context([old, restricted_new, link], grant=grant()).facts}
        self.assertEqual(ids, {"node:goal-old"})  # option A (current), pending stakeholder approval

    def test_options_documented(self) -> None:
        readme = (Path(staad_graph.__file__).parent / "README.md").read_text(encoding="utf-8")
        for option in ("**A (current)**", "**B**", "**C**", "**D**"):
            self.assertIn(option, readme)
        self.assertIn("Supersession policy (N9)", policy.__doc__)


if __name__ == "__main__":
    unittest.main()
