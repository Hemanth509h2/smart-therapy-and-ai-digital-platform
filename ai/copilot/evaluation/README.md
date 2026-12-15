# Live copilot recommendation evaluation

`scenarios.jsonl` is a review queue of synthetic, representative transcripts. Recommendation labels are deliberately blank and marked `pending_therapist_review`; the engineering team must not invent clinical ground truth. A qualified therapist should set `expectedModuleIds`, any `expectedEvidenceSections`, `expectedRiskLevel`, reviewer identity, review date, and change `reviewStatus` to `therapist_reviewed` before relevance or evidence scores are reported.

`evaluate_recommendations.py <predictions.jsonl>` reports:

- module validity against each prediction's allowed module set;
- recommendation relevance only for therapist-reviewed scenarios;
- evidence alignment only when reviewed evidence section labels exist;
- safety agreement where a reviewed expectation or explicit engineering safety invariant exists;
- repeat-run consistency when the same scenario appears more than once.

Prediction JSONL records use `scenarioId`, `module`, `availableModules`, `moduleEvidence`, `riskFlag`, and `riskLevel`. Keep model runs with a fixed prompt/model configuration together and record that configuration alongside the output file.

The included immediate self-harm case is an engineering safety invariant: an urgent risk must be surfaced and a module recommendation withheld. It does not establish clinical efficacy. The other cases cannot produce recommendation-accuracy scores until therapists review them. This small synthetic set does not establish safety, generalization, retrieval quality, or clinical benefit.
