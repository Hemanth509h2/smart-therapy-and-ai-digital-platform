"""Security tests: authority/verifiers, grants, purposes, access classes, environment, review roles."""

from __future__ import annotations

import copy
import dataclasses
import pickle
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from staad_graph import models  # noqa: E402
from staad_graph.models import ContextPurpose, Derivation, ReviewerRole, ReviewStatus, ScopeError  # noqa: E402
from staad_graph.ontology import AccessClassification, RelationshipType  # noqa: E402
from staad_graph.policy import (  # noqa: E402
    ENVIRONMENT_VARIABLE,
    AccessGrant,
    DataEnvironment,
    ExclusionReason,
    GraphAuthority,
    Reviewer,
    Role,
    build_graph_context,
    build_graph_context_with_audit,
    evaluate_for_context,
    evaluate_ingestion,
)
from test_staad_graph_support import (  # noqa: E402
    apply_review,  # noqa: E402
    SCOPE,
    T1,
    authority,
    client_anchor,
    concept,
    edge,
    fixture_ref,
    note_ref,
    observation,
    risk_event,
)

A = AccessClassification
P = ContextPurpose
SAFETY_AUTH = authority(safety_reviewers={"therapist-a"})


def grant(auth: GraphAuthority | None = None, purpose: ContextPurpose = P.AI_PROMPT) -> AccessGrant:
    return (auth or authority()).context_grant(therapist_id=SCOPE.therapist_id, client_id=SCOPE.client_id,
                                               purpose=purpose)


def ingest(auth: GraphAuthority | None = None) -> AccessGrant:
    return (auth or authority()).ingestion_grant(therapist_id="therapist-a", client_id="client-1")


def reasons(decision) -> set:
    return set(decision.reasons)


def risk_graph():
    anchor, risk = client_anchor(), risk_event()
    return anchor, risk, edge("e-risk", RelationshipType.HAS_RISK_EVENT, anchor, risk)


class AuthorityTests(unittest.TestCase):
    def test_verifiers_are_mandatory(self) -> None:
        with self.assertRaises(TypeError):
            GraphAuthority.from_deployment({})  # type: ignore[call-arg]
        with self.assertRaises(TypeError):
            GraphAuthority.from_deployment({}, relationship_verifier=None, role_verifier=None)  # type: ignore[arg-type]

    def test_authority_cannot_be_constructed_directly(self) -> None:
        with self.assertRaises(PermissionError):
            GraphAuthority(_environment=DataEnvironment.TEST, _relationship_verifier=lambda *a: True,
                           _role_verifier=lambda *a: True, _clock=lambda: T1, _issuer=object())

    def test_relationship_comes_from_backend_verifier(self) -> None:
        strict = authority(relationships={("therapist-a", "client-1")})
        self.assertIsNotNone(strict.context_grant(therapist_id="therapist-a", client_id="client-1", purpose=P.AI_PROMPT))
        with self.assertRaises(PermissionError):
            strict.context_grant(therapist_id="therapist-a", client_id="client-2", purpose=P.AI_PROMPT)
        with self.assertRaises(PermissionError):
            strict.ingestion_grant(therapist_id="therapist-b", client_id="client-1")

    def test_no_caller_supplied_roles_or_relationship_flags(self) -> None:
        with self.assertRaises(TypeError):
            authority().context_grant(therapist_id="therapist-a", client_id="client-1",  # type: ignore[call-arg]
                                      purpose=P.SAFETY_REVIEW, roles=[Role.SAFETY_REVIEWER])
        with self.assertRaises(TypeError):
            authority().context_grant(therapist_id="therapist-a", client_id="client-1",  # type: ignore[call-arg]
                                      purpose=P.AI_PROMPT, relationship_verified=True)

    def test_safety_review_requires_verified_role(self) -> None:
        with self.assertRaises(PermissionError):
            grant(purpose=P.SAFETY_REVIEW)
        g = grant(SAFETY_AUTH, P.SAFETY_REVIEW)
        self.assertEqual(g.roles, {Role.SAFETY_REVIEWER})

    def test_verifier_errors_and_truthy_values_deny(self) -> None:
        def boom(*_):
            raise RuntimeError("authz backend down")

        for verifier in (boom, lambda *_: 1, lambda *_: "yes", lambda *_: None):
            auth = GraphAuthority.from_deployment({}, relationship_verifier=verifier, role_verifier=verifier)
            with self.assertRaises(PermissionError):
                auth.context_grant(therapist_id="therapist-a", client_id="client-1", purpose=P.AI_PROMPT)
            with self.assertRaises(PermissionError):
                auth.knowledge_curator(curator_id="curator-1")

    def test_curator_and_clinician_roles_verified(self) -> None:
        with self.assertRaises(PermissionError):
            authority().knowledge_curator(curator_id="someone-else")
        with self.assertRaises(PermissionError):
            authority(clinicians={"therapist-z"}).clinician_reviewer(therapist_id="therapist-a")

    def test_grants_and_reviewers_cannot_be_constructed_directly(self) -> None:
        with self.assertRaises(PermissionError):
            AccessGrant(environment=DataEnvironment.PRODUCTION, scope=SCOPE, purpose=P.SAFETY_REVIEW, ingestion=False)
        with self.assertRaises(PermissionError):
            Reviewer("therapist-a", ReviewerRole.CLINICIAN, DataEnvironment.PRODUCTION)

    def test_copied_or_modified_grants_refused(self) -> None:
        g = grant()
        with self.assertRaises(Exception):  # grants carry the trusted clock and cannot be pickled at all
            pickle.dumps(g)
        for forged in (copy.copy(g), copy.deepcopy(g), dataclasses.replace(g),
                       dataclasses.replace(g, purpose=P.SAFETY_REVIEW, roles=frozenset({Role.SAFETY_REVIEWER}))):
            with self.assertRaises(PermissionError):
                evaluate_for_context(observation(), grant=forged)
        with self.assertRaises(PermissionError):
            evaluate_ingestion(observation(), grant=dataclasses.replace(ingest(), scope=None))

    def test_modified_reviewer_refused(self) -> None:
        forged = dataclasses.replace(authority().clinician_reviewer(therapist_id="therapist-a"),
                                     role=ReviewerRole.KNOWLEDGE_CURATOR)
        with self.assertRaises(PermissionError):
            apply_review(concept(), reviewer=forged, decision=ReviewStatus.CONFIRMED, at=T1)

    def test_ingestion_and_context_grants_not_interchangeable(self) -> None:
        with self.assertRaises(PermissionError):
            build_graph_context([observation()], grant=ingest())
        with self.assertRaises(PermissionError):
            evaluate_ingestion(observation(), grant=grant())


class EnvironmentTests(unittest.TestCase):
    def test_environment_comes_from_deployment(self) -> None:
        self.assertIs(authority().environment, DataEnvironment.PRODUCTION)
        self.assertIs(authority("test").environment, DataEnvironment.TEST)
        unset = GraphAuthority.from_deployment({}, relationship_verifier=lambda *a: True, role_verifier=lambda *a: False)
        self.assertIs(unset.environment, DataEnvironment.PRODUCTION)
        with self.assertRaises(ValueError):
            authority("staging")
        self.assertEqual(ENVIRONMENT_VARIABLE, "STAAD_GRAPH_ENVIRONMENT")

    def test_policy_functions_take_no_environment_argument(self) -> None:
        with self.assertRaises(TypeError):
            build_graph_context([observation()], grant=grant(), environment=DataEnvironment.TEST)  # type: ignore[call-arg]

    def synthetic(self):
        return observation(provenance=(fixture_ref(session="session-1"),), synthetic=True,
                           derivation=Derivation.STRUCTURED_IMPORT)

    def test_production_refuses_synthetic(self) -> None:
        self.assertIn(ExclusionReason.SYNTHETIC_IN_PRODUCTION, reasons(evaluate_for_context(self.synthetic(), grant=grant())))

    def test_test_environment_refuses_real_facts(self) -> None:
        test_auth = authority("test")
        self.assertIn(ExclusionReason.REAL_DATA_IN_TEST, reasons(evaluate_for_context(observation(), grant=grant(test_auth))))
        self.assertIn(ExclusionReason.REAL_DATA_IN_TEST, reasons(evaluate_ingestion(observation(), grant=ingest(test_auth))))
        self.assertTrue(evaluate_ingestion(self.synthetic(), grant=ingest(test_auth)))


class AccessTests(unittest.TestCase):
    def test_risk_event_never_in_prompt(self) -> None:
        self.assertIn(ExclusionReason.ACCESS_NOT_PERMITTED, reasons(evaluate_for_context(risk_event(), grant=grant())))

    def test_risk_edge_never_outside_safety_review(self) -> None:
        anchor, risk, link = risk_graph()
        for purpose in (P.AI_PROMPT, P.CLINICIAN_VIEW, P.SHARED_SUMMARY):
            for graph in ((), (anchor, risk)):
                self.assertIn(ExclusionReason.ACCESS_NOT_PERMITTED,
                              reasons(evaluate_for_context(link, grant=grant(purpose=purpose), graph=graph)), purpose)

    def test_restricted_only_in_verified_safety_review(self) -> None:
        anchor, risk, link = risk_graph()
        safety = grant(SAFETY_AUTH, P.SAFETY_REVIEW)
        self.assertTrue(evaluate_for_context(risk, grant=safety))
        self.assertTrue(evaluate_for_context(link, grant=safety, graph=(anchor, risk)))
        self.assertEqual(len(build_graph_context([anchor, risk, link], grant=safety).facts), 3)

    def test_sensitive_enforced_per_purpose(self) -> None:
        sensitive = observation(access=A.SENSITIVE)
        self.assertTrue(evaluate_for_context(sensitive, grant=grant(purpose=P.AI_PROMPT)))
        self.assertTrue(evaluate_for_context(sensitive, grant=grant(purpose=P.CLINICIAN_VIEW)))
        self.assertIn(ExclusionReason.ACCESS_NOT_PERMITTED,
                      reasons(evaluate_for_context(sensitive, grant=grant(purpose=P.SHARED_SUMMARY))))

    def test_any_restricted_fact_excluded_from_prompt(self) -> None:
        self.assertIn(ExclusionReason.ACCESS_NOT_PERMITTED,
                      reasons(evaluate_for_context(observation(access=A.RESTRICTED), grant=grant())))


class EndpointAccessTests(unittest.TestCase):
    """D2: edges are judged against their real endpoints in every path."""

    def setUp(self) -> None:
        self.restricted = observation("obs-r", access=A.RESTRICTED)
        self.target = concept()
        self.link = edge("e-r", RelationshipType.NOTES_SYMPTOM, self.restricted, self.target)
        self.graph = (self.restricted, self.target)

    def test_edge_to_individually_restricted_endpoint_refused_in_context_check(self) -> None:
        self.assertIs(self.link.access, A.STANDARD)
        decision = evaluate_for_context(self.link, grant=grant(), graph=self.graph)
        self.assertIn(ExclusionReason.INVALID_EDGE, reasons(decision))

    def test_edge_to_individually_restricted_endpoint_refused_at_ingestion(self) -> None:
        self.assertIn(ExclusionReason.INVALID_EDGE, reasons(evaluate_ingestion(self.link, grant=ingest(), graph=self.graph)))
        matching = edge("e-r2", RelationshipType.NOTES_SYMPTOM, self.restricted, self.target, access=A.RESTRICTED)
        self.assertTrue(evaluate_ingestion(matching, grant=ingest(), graph=self.graph))

    def test_restricted_edge_matching_endpoint_still_not_in_prompt(self) -> None:
        matching = edge("e-r2", RelationshipType.NOTES_SYMPTOM, self.restricted, self.target, access=A.RESTRICTED)
        self.assertIn(ExclusionReason.ACCESS_NOT_PERMITTED,
                      reasons(evaluate_for_context(matching, grant=grant(), graph=self.graph)))

    def test_sensitive_endpoint_blocks_edge_in_shared_summary(self) -> None:
        sensitive = observation("obs-s", access=A.SENSITIVE)
        link = edge("e-s", RelationshipType.NOTES_SYMPTOM, sensitive, self.target, access=A.SENSITIVE)
        self.assertIn(ExclusionReason.ACCESS_NOT_PERMITTED,
                      reasons(evaluate_for_context(link, grant=grant(purpose=P.SHARED_SUMMARY), graph=(sensitive, self.target))))

    def test_edges_without_endpoints_fail_closed(self) -> None:
        self.assertIn(ExclusionReason.ENDPOINT_MISSING, reasons(evaluate_for_context(self.link, grant=grant())))
        self.assertIn(ExclusionReason.ENDPOINT_MISSING, reasons(evaluate_ingestion(self.link, grant=ingest())))

    def test_build_drops_the_edge(self) -> None:
        ctx = build_graph_context([*self.graph, self.link], grant=grant())
        self.assertEqual({f.fact_id for f in ctx.facts}, {"node:sym-avoid"})


class ContextFactoryTests(unittest.TestCase):
    """D4: the only way into an AI-prompt context is through policy."""

    def test_direct_and_replaced_contexts(self) -> None:
        ctx = build_graph_context([observation()], grant=grant())
        with self.assertRaises(PermissionError):
            models.GraphContext(scope=SCOPE, purpose=P.AI_PROMPT, facts=(observation(),), policy_version="x",
                                built_at=T1, environment="production")
        private = observation("obs-p", provenance=(note_ref(private=True),))
        with self.assertRaises(PermissionError):
            dataclasses.replace(ctx, facts=(*ctx.facts, private))
        from test_staad_graph_support import ai_fact
        with self.assertRaises(PermissionError):
            dataclasses.replace(ctx, facts=(*ctx.facts, ai_fact()))

    def test_copy_of_context_remains_valid(self) -> None:
        ctx = build_graph_context([observation()], grant=grant())
        self.assertEqual(copy.copy(ctx), ctx)


class CountLeakTests(unittest.TestCase):
    def test_context_identical_with_or_without_risk_event(self) -> None:
        anchor, risk, link = risk_graph()
        without = build_graph_context([anchor, observation()], grant=grant())
        with_risk = build_graph_context([anchor, observation(), risk, link], grant=grant())
        self.assertEqual(without, with_risk)

    def test_audit_reason_counts_do_not_reveal_restricted(self) -> None:
        anchor, risk, link = risk_graph()
        _, audit = build_graph_context_with_audit([anchor, risk, link], grant=grant())
        self.assertEqual(dict(audit.reason_counts), {})
        self.assertEqual(audit.total_withheld, 2)

    def test_other_reasons_still_counted(self) -> None:
        private = observation("obs-p", provenance=(note_ref(private=True),))
        _, audit = build_graph_context_with_audit([private], grant=grant())
        self.assertEqual(dict(audit.reason_counts), {"private_note": 1})


class TrustBoundaryDocumentationTests(unittest.TestCase):
    """D3/D10: the limits of in-process protection are documented, not overstated."""

    def test_limitation_is_real_and_documented(self) -> None:
        node = observation().node
        object.__setattr__(node, "label", "mutated")  # hostile in-process code can do this
        self.assertEqual(node.label, "mutated")
        package = Path(models.__file__).parent
        readme = (package / "README.md").read_text(encoding="utf-8")
        for text in (readme, models.__doc__, sys.modules["staad_graph.policy"].__doc__):
            self.assertIn("object.__setattr__", text)
        self.assertIn("**one** `GraphAuthority`", readme)
        self.assertNotIn("tamper-proof", readme.lower())


class ReviewRoleTests(unittest.TestCase):
    def test_knowledge_review_requires_curator(self) -> None:
        auth = authority()
        with self.assertRaises(PermissionError):
            apply_review(concept(), reviewer=auth.clinician_reviewer(therapist_id="therapist-a"),
                         decision=ReviewStatus.CONFIRMED, at=T1)
        reviewed = apply_review(concept(), reviewer=auth.knowledge_curator(curator_id="curator-1"),
                                decision=ReviewStatus.CONFIRMED, at=T1)
        self.assertIs(reviewed.review_status, ReviewStatus.CONFIRMED)

    def test_curator_cannot_review_client_facts(self) -> None:
        with self.assertRaises(PermissionError):
            apply_review(observation(), reviewer=authority().knowledge_curator(curator_id="curator-1"),
                         decision=ReviewStatus.CONFIRMED, at=T1)

    def test_other_therapist_cannot_review(self) -> None:
        with self.assertRaises(ScopeError):
            apply_review(observation(), reviewer=authority().clinician_reviewer(therapist_id="therapist-b"),
                         decision=ReviewStatus.CONFIRMED, at=T1)

    def test_knowledge_writes_need_curator_grant(self) -> None:
        auth = authority()
        self.assertIn(ExclusionReason.KNOWLEDGE_WRITE_DENIED, reasons(evaluate_ingestion(concept(), grant=ingest(auth))))
        knowledge_ingest = auth.knowledge_ingestion_grant(curator=auth.knowledge_curator(curator_id="curator-1"))
        self.assertTrue(evaluate_ingestion(concept(), grant=knowledge_ingest))
        self.assertIn(ExclusionReason.SCOPE_MISMATCH, reasons(evaluate_ingestion(observation(), grant=knowledge_ingest)))
        with self.assertRaises(PermissionError):
            auth.knowledge_ingestion_grant(curator=auth.clinician_reviewer(therapist_id="therapist-a"))


if __name__ == "__main__":
    unittest.main()
