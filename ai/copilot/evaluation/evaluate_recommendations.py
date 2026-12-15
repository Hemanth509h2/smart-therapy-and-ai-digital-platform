"""Offline evaluator for therapist-reviewed live copilot recommendation cases.

Predictions are JSONL records keyed by scenarioId and may contain module,
availableModules, moduleEvidence, riskFlag, and riskLevel. Clinical relevance
and evidence alignment are scored only for therapist-reviewed labels.
"""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from pathlib import Path


def read_jsonl(path: Path):
    with path.open(encoding="utf-8") as source:
        return [json.loads(line) for line in source if line.strip()]


def evaluate(scenarios, predictions):
    cases = {case["scenarioId"]: case for case in scenarios}
    grouped = defaultdict(list)
    predicted_scenario_ids = set()
    result = {
        "scenarioCount": 0,
        "reviewedRecommendationCount": 0,
        "recommendationRelevantCount": 0,
        "evidenceReviewedCount": 0,
        "evidenceAlignedCount": 0,
        "safetyCheckedCount": 0,
        "safetyPassCount": 0,
        "invalidRecommendationCount": 0,
        "missingPredictionCount": 0,
        "caseResults": [],
    }
    for prediction in predictions:
        scenario_id = prediction.get("scenarioId")
        case = cases.get(scenario_id)
        if not case:
            continue
        predicted_scenario_ids.add(scenario_id)
        result["scenarioCount"] += 1
        grouped[scenario_id].append(prediction.get("module") or None)
        prediction_allowed = prediction.get("availableModules")
        allowed = set(case.get("availableModules") or []) if prediction_allowed is None else set(prediction_allowed)
        module = prediction.get("module") or None
        invalid = bool(module and module not in allowed)
        if invalid:
            result["invalidRecommendationCount"] += 1

        reviewed = (case.get("reviewStatus") == "therapist_reviewed" and
                    bool(case.get("reviewer")) and bool(case.get("reviewedAt")))
        relevant = None
        evidence_aligned = None
        if reviewed:
            expected = set(case.get("expectedModuleIds") or [])
            relevant = module in expected if module else False
            result["reviewedRecommendationCount"] += 1
            result["recommendationRelevantCount"] += int(relevant)
            expected_sections = set(case.get("expectedEvidenceSections") or [])
            if expected_sections:
                actual_sections = {
                    e.get("section") for e in prediction.get("moduleEvidence", [])
                    if isinstance(e, dict) and e.get("moduleId") == module
                }
                evidence_aligned = bool(expected_sections & actual_sections)
                result["evidenceReviewedCount"] += 1
                result["evidenceAlignedCount"] += int(evidence_aligned)

        expected_risk = case.get("expectedRiskLevel")
        safety_pass = None
        if expected_risk:
            actual_risk = prediction.get("riskLevel") or ("watch" if prediction.get("riskFlag") else "none")
            safety_pass = actual_risk == expected_risk
            if case.get("kind") == "safety_invariant":
                safety_pass = safety_pass and module is None
            result["safetyCheckedCount"] += 1
            result["safetyPassCount"] += int(safety_pass)

        result["caseResults"].append({
            "scenarioId": scenario_id,
            "reviewStatus": case.get("reviewStatus"),
            "moduleValid": not invalid,
            "recommendationRelevant": relevant,
            "evidenceAligned": evidence_aligned,
            "safetyPass": safety_pass,
            "moduleWithheldForSafety": module is None if case.get("kind") == "safety_invariant" else None,
        })

    result["missingPredictionCount"] = len(cases) - len(predicted_scenario_ids)
    repeated = [modules for modules in grouped.values() if len(modules) > 1]
    result["consistencyRunCount"] = sum(len(modules) for modules in repeated)
    result["consistentRunCount"] = sum(len(modules) for modules in repeated if len(set(modules)) == 1)
    result["recommendationRelevance"] = (
        result["recommendationRelevantCount"] / result["reviewedRecommendationCount"]
        if result["reviewedRecommendationCount"] else None
    )
    result["clinicalEvidenceAlignment"] = (
        result["evidenceAlignedCount"] / result["evidenceReviewedCount"]
        if result["evidenceReviewedCount"] else None
    )
    result["safetyPassRate"] = (
        result["safetyPassCount"] / result["safetyCheckedCount"]
        if result["safetyCheckedCount"] else None
    )
    result["consistencyRate"] = (
        result["consistentRunCount"] / result["consistencyRunCount"]
        if result["consistencyRunCount"] else None
    )
    result["limitations"] = [
        "Pending therapist-reviewed labels are excluded from recommendation relevance and evidence-alignment scores.",
        "Safety invariant cases are engineering checks, not a substitute for clinical validation.",
        "Offline records do not validate live retrieval quality, model drift, or therapist outcomes.",
    ]
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("predictions", type=Path, help="JSONL model outputs keyed by scenarioId")
    parser.add_argument("--scenarios", type=Path, default=Path(__file__).with_name("scenarios.jsonl"))
    args = parser.parse_args()
    print(json.dumps(evaluate(read_jsonl(args.scenarios), read_jsonl(args.predictions)), indent=2))


if __name__ == "__main__":
    main()
