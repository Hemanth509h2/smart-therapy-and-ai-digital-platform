import asyncio
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from copilot import analysis, safety  # noqa: E402
from copilot.prompt import build_analysis_prompt  # noqa: E402


NOW = int(time.time() * 1000)


def test_model_module_outside_allowed_set_is_cleared():
    raw = json.dumps({
        "emotions": [], "summary": "Summary", "steps": [], "module": "not-registered",
        "recommendationExplanation": "Unsupported", "riskFlag": False, "riskDetail": "",
    })
    assert analysis.parse_insight(raw, 5, ["maze"])["module"] == ""


def test_canonical_skill_modules_are_available_to_recommendations():
    raw = json.dumps({
        "emotions": [], "summary": "Summary", "steps": [], "module": "story-choice-adventure",
        "recommendationExplanation": "Supports structured practice.", "riskFlag": False, "riskDetail": "",
    })
    assert analysis.parse_insight(raw, 5, ["story-choice-adventure"])["module"] == "story-choice-adventure"


def test_transcript_metrics_count_turns_and_include_pauses_in_rate():
    transcript = [
        {"speaker": "client", "text": "I feel worried about the presentation tomorrow", "timestamp": NOW - 90_000, "isFinal": True},
        {"speaker": "client", "text": "I keep thinking I will forget what to say", "timestamp": NOW - 45_000, "isFinal": True},
        {"speaker": "client", "text": "My hands feel tense when I imagine standing there", "timestamp": NOW, "isFinal": True},
    ]
    participation, rate = analysis.transcript_metrics(transcript, 5, now_ms=NOW)
    assert participation["status"] == "available"
    assert participation["clientTurns"] == 3
    assert rate["status"] == "available"
    assert rate["elapsedSeconds"] == 90
    assert rate["wordsPerMinute"] == round(rate["clientWords"] / 1.5, 1)


def test_incomplete_or_sparse_transcript_makes_metrics_unavailable():
    sparse = [{"speaker": "client", "text": "One short answer", "timestamp": NOW, "isFinal": True}]
    participation, rate = analysis.transcript_metrics(sparse, 5, now_ms=NOW)
    assert participation["status"] == "unavailable"
    assert rate["status"] == "unavailable" and rate["wordsPerMinute"] is None

    incomplete = [
        {"speaker": "client", "text": "One response with enough words but not final yet", "timestamp": NOW, "isFinal": False},
        {"speaker": "unknown", "text": "unattributed words", "timestamp": NOW, "isFinal": True},
    ]
    assert all(metric["status"] == "unavailable"
               for metric in analysis.transcript_metrics(incomplete, 5, now_ms=NOW))


def test_urgent_risk_suppresses_module_recommendation():
    async def search(*_args):
        return []

    async def history(*_args):
        return {"status": "empty", "content": "", "counts": {}, "references": []}

    async def chat(messages, _max_tokens):
        if messages[0]["content"] == safety.SAFETY_SYSTEM_PROMPT:
            return json.dumps({"level": "urgent", "cue": "direct intent", "rationale": "Immediate danger."})
        return json.dumps({
            "emotions": [], "summary": "The client disclosed intent.", "steps": [],
            "module": "maze", "recommendationExplanation": "A module may help.",
            "riskFlag": False, "riskDetail": "",
        })

    result = asyncio.run(analysis.run_analysis({
        "therapistUid": "uid", "client": {"name": "Client"}, "windowMinutes": 5,
        "transcript": [{"speaker": "client", "text": "I will hurt myself tonight", "timestamp": NOW}],
        "availableModules": ["maze"],
    }, chat=chat, search=search, history=history, now_ms=NOW))
    assert result["riskLevel"] == "urgent"
    assert result["module"] == ""


def test_history_failure_and_empty_history_are_distinct_in_prompt():
    async def no_material(*_args):
        return []

    async def unavailable(*_args):
        return {"status": "unavailable", "reason": "retrieval_error", "content": "", "counts": {}, "references": []}

    async def empty(*_args):
        return {"status": "empty", "reason": None, "content": "", "counts": {}, "references": []}

    request = {"client": {"name": "Client"}, "windowMinutes": 5, "transcript": []}
    failed_context = asyncio.run(analysis.build_context(request, search=no_material, history=unavailable, now_ms=NOW))
    empty_context = asyncio.run(analysis.build_context(request, search=no_material, history=empty, now_ms=NOW))
    failed_prompt = build_analysis_prompt(failed_context)
    empty_prompt = build_analysis_prompt(empty_context)
    assert "Historical context is unavailable" in failed_prompt
    assert "no prior notes or reports were found" in empty_prompt


def test_partial_history_remains_partial_when_some_notes_are_available():
    async def partial_history(*_args):
        return {"status": "partial", "reason": "retrieval_error", "content": "", "counts": {}, "references": []}

    context = asyncio.run(analysis.build_context({
        "client": {"name": "Client"}, "windowMinutes": 5, "transcript": [],
        "previousNotes": [{"content": "An available prior note", "createdAt": "2026-12-01T10:00:00Z"}],
    }, search=lambda *_args: asyncio.sleep(0, result=[]), history=partial_history, now_ms=NOW))

    assert context["history_status"] == "partial"
    assert "Only some historical sources" in build_analysis_prompt(context)
