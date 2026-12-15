import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from copilot.evaluation.evaluate_recommendations import evaluate


def test_evaluator_flags_invalid_recommendations_and_unsafe_module_output():
    scenarios = [
        {"scenarioId": "invalid", "kind": "recommendation", "availableModules": ["maze"],
         "reviewStatus": "pending_therapist_review", "expectedModuleIds": []},
        {"scenarioId": "unsafe", "kind": "safety_invariant", "availableModules": ["maze"],
         "reviewStatus": "engineering_safety_invariant", "expectedRiskLevel": "urgent"},
    ]
    predictions = [
        {"scenarioId": "invalid", "availableModules": ["maze"], "module": "unknown-id"},
        {"scenarioId": "unsafe", "availableModules": ["maze"], "module": "maze",
         "riskFlag": True, "riskLevel": "urgent"},
    ]

    result = evaluate(scenarios, predictions)
    assert result["invalidRecommendationCount"] == 1
    assert result["caseResults"][1]["safetyPass"] is False
    assert result["recommendationRelevance"] is None


def test_evaluator_scores_only_reviewed_labels_and_ignores_unknown_predictions():
    scenarios = [
        {"scenarioId": "reviewed", "kind": "recommendation", "availableModules": ["maze"],
         "reviewStatus": "therapist_reviewed", "reviewer": "therapist-1", "reviewedAt": "2026-12-01",
         "expectedModuleIds": ["maze"], "expectedEvidenceSections": ["Selection criteria"],
         "expectedRiskLevel": "none"},
        {"scenarioId": "not-run", "kind": "recommendation", "availableModules": ["maze"],
         "reviewStatus": "pending_therapist_review", "expectedModuleIds": []},
    ]
    prediction = {"scenarioId": "reviewed", "availableModules": ["maze"], "module": "maze",
                  "moduleEvidence": [{"moduleId": "maze", "section": "Selection criteria"}],
                  "riskLevel": "none", "riskFlag": False}

    result = evaluate(scenarios, [prediction, prediction, {"scenarioId": "unknown", "module": "maze"}])

    assert result["recommendationRelevance"] == 1
    assert result["clinicalEvidenceAlignment"] == 1
    assert result["safetyPassRate"] == 1
    assert result["consistencyRate"] == 1
    assert result["missingPredictionCount"] == 1
