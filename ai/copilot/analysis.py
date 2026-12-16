"""The copilot analysis: one structured insight for the last few minutes of a session.

Two model calls run in parallel: the main analysis (prompt.py) and a dedicated
safety scan (safety.py). The safety verdict is authoritative for risk, so a
'watch' or 'urgent' raises the flag even if the analysis missed it.

Never log client identity, transcript text or clinical inferences here; these
logs leave the app. Counts and timings only.
"""

import asyncio
import logging
import os
import re
import time
from datetime import datetime, timezone

import openrouter
from copilot import safety, study_material
from copilot.prompt import SYSTEM_PROMPT, build_analysis_prompt
from copilot.untrusted import clean_line, speaker_label
from staad_ai import service as staad

log = logging.getLogger("copilot")

AVAILABLE_MODULES = [
    "word-building",
    "whack-a-mole-math",
    "pixel-art-coding",
    "bubble-splash",
    "n-back-challenge",
    "maze",
    "simon-says",
    "5-4-3-2-1-grounding",
    "emotional-charades",
    "virtual-box-popping",
    "drag-drop-sorting",
    "social-story-sequencing",
    "virtual-shop",
    "emotion-wheel",
    "calm-mind",
    "thought-challenger",
    "micro-quest-board",
    "values-card-sort",
    "worry-vault",
    "facts-vs-feelings",
    "story-choice-adventure",
    "emotion-detective",
    "build-together",
    "treasure-quest",
]
MAX_LIST_ITEMS = 10
PREVIOUS_NOTES = 3
COPILOT_PIPELINE_VERSION = "copilot-insight/4"  # 4: camera-derived attention indicators


async def _search_module_reports(query, catalogue, env):
    # Lazy import avoids loading the call-plan PDF stack for AI requests that
    # don't have a module catalogue, including lightweight offline tests.
    from call_plan import module_reports
    return await module_reports.search(query, catalogue, env)


def format_transcript(chunks, minutes, now_ms=None):
    """The last `minutes` of the transcript as '[SPEAKER]: text' lines. Speaker
    labels are limited to THERAPIST / CLIENT / UNKNOWN and each text is one line,
    so a line can't pass itself off as another speaker's."""
    if not chunks:
        return "No transcript available for this session yet."
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    cutoff = now_ms - minutes * 60_000
    recent = [c for c in chunks if isinstance(c, dict) and _number(c.get("timestamp")) >= cutoff]
    if not recent:
        return "No transcript available for this time window."
    return "\n".join(f"[{speaker_label(c.get('speaker')).upper()}]: {clean_line(c.get('text', ''))}" for c in recent)


def transcript_metrics(chunks, minutes, now_ms=None):
    """Measured client participation and pause-inclusive word rate.

    Speech rate is client words divided by elapsed time from the first to last
    client utterance in the rolling window. Pauses inside that span count. We
    withhold both metrics when transcript attribution/finality is uncertain.
    """
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    cutoff = now_ms - minutes * 60_000
    recent = [c for c in chunks if isinstance(c, dict) and
              isinstance(c.get("timestamp"), (int, float)) and not isinstance(c.get("timestamp"), bool) and
              cutoff <= c["timestamp"] <= now_ms + 5_000]
    incomplete = any(c.get("isFinal") is False or c.get("speaker") not in ("client", "therapist")
                     for c in recent)
    client_chunks = [c for c in recent if c.get("speaker") == "client" and c.get("isFinal") is not False]
    therapist_chunks = [c for c in recent if c.get("speaker") == "therapist" and c.get("isFinal") is not False]
    words = lambda text: re.findall(r"[^\W_]+(?:['’-][^\W_]+)*", text, flags=re.UNICODE)
    client_word_count = sum(len(words(str(c.get("text") or ""))) for c in client_chunks)
    client_turns = len(client_chunks)
    therapist_turns = len(therapist_chunks)

    participation_ready = not incomplete and client_turns >= 2 and client_word_count >= 10
    participation = {
        "status": "available" if participation_ready else "unavailable",
        "clientTurns": client_turns,
        "clientWords": client_word_count,
        "therapistTurns": therapist_turns,
        "windowMinutes": minutes,
        "minimumClientTurns": 2,
        "minimumClientWords": 10,
    }

    timestamps = [c["timestamp"] for c in client_chunks]
    elapsed_seconds = (max(timestamps) - min(timestamps)) / 1000 if len(timestamps) >= 2 else 0
    speech_ready = (not incomplete and client_turns >= 3 and client_word_count >= 20 and elapsed_seconds >= 30)
    words_per_minute = round(client_word_count / (elapsed_seconds / 60), 1) if speech_ready else None
    speech_rate = {
        "status": "available" if speech_ready else "unavailable",
        "wordsPerMinute": words_per_minute,
        "clientWords": client_word_count,
        "clientTurns": client_turns,
        "elapsedSeconds": round(elapsed_seconds, 1),
        "windowMinutes": minutes,
        "minimumClientTurns": 3,
        "minimumClientWords": 20,
        "minimumElapsedSeconds": 30,
    }
    return participation, speech_rate


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else 0


def _strings(value):
    return [v for v in value if isinstance(v, str) and v] if isinstance(value, list) else []


ATTENTION_MIN_SAMPLES = 20


def _bounded_int(value, low, high):
    if not isinstance(value, (int, float)) or isinstance(value, bool) or value != value \
            or value in (float("inf"), float("-inf")):
        return None
    return max(low, min(high, int(round(value))))


def normalise_attention(raw, window_minutes):
    """The camera-derived attention summary the backend checked and passed on
    (backend-express/src/lib/sessions/attention.ts). Checked again here: only
    bounded numbers and fixed words reach the prompt. Anything short of a usable
    summary becomes {"status": "unavailable"}, never a made-up score."""
    unavailable = {"status": "unavailable", "windowMinutes": window_minutes}
    if not isinstance(raw, dict) or raw.get("status") != "available":
        return unavailable
    samples = _bounded_int(raw.get("samples"), 0, 100_000)
    mean_score = _bounded_int(raw.get("meanScore"), 0, 100)
    face = _bounded_int(raw.get("facePresentPct"), 0, 100)
    if samples is None or samples < ATTENTION_MIN_SAMPLES or mean_score is None or face is None:
        return unavailable
    trend = raw.get("trend") if raw.get("trend") in ("rising", "falling", "steady") else None
    return {
        "status": "available",
        "windowMinutes": window_minutes,
        "coveredSeconds": _bounded_int(raw.get("coveredSeconds"), 0, 86_400) or 0,
        "samples": samples,
        "meanScore": mean_score,
        "band": "low" if mean_score < 40 else "high" if mean_score >= 80 else "moderate",
        "facePresentPct": face,
        "headForwardPct": _bounded_int(raw.get("headForwardPct"), 0, 100),
        "gazeCentredPct": _bounded_int(raw.get("gazeCentredPct"), 0, 100),
        "lookAwayEpisodes": _bounded_int(raw.get("lookAwayEpisodes"), 0, 10_000) or 0,
        "prolongedEyeClosures": _bounded_int(raw.get("prolongedEyeClosures"), 0, 10_000) or 0,
        "yawns": _bounded_int(raw.get("yawns"), 0, 10_000) or 0,
        "trend": trend,
    }


def normalise_client(raw):
    raw = raw if isinstance(raw, dict) else {}
    client = {"name": str(raw.get("name") or "Unknown")}
    age = raw.get("age")
    if isinstance(age, (int, float)) and not isinstance(age, bool) and 0 <= age <= 130:
        client["age"] = age
    conditions = raw.get("conditions")
    if isinstance(conditions, list):
        client["conditions"] = [str(c) for c in conditions if c is not None]
    session_number = raw.get("sessionNumber")
    if isinstance(session_number, int) and not isinstance(session_number, bool) and session_number >= 1:
        client["sessionNumber"] = session_number
    return client


def normalise_notes(raw):
    """Previous session notes, newest first: [{content, createdAt (ISO), sessionNumber}]."""
    notes = []
    for index, n in enumerate(raw if isinstance(raw, list) else []):
        if isinstance(n, dict) and isinstance(n.get("content"), str) and n["content"].strip():
            created_at = str(n.get("createdAt") or "")
            note = {"content": n["content"], "createdAt": created_at, "_order": index}
            session_number = n.get("sessionNumber")
            if isinstance(session_number, int) and not isinstance(session_number, bool) and session_number >= 1:
                note["sessionNumber"] = session_number
            notes.append(note)
    def chronological(note):
        try:
            timestamp = datetime.fromisoformat(note["createdAt"].replace("Z", "+00:00"))
            if timestamp.tzinfo is None:
                timestamp = timestamp.replace(tzinfo=timezone.utc)
            return (1, timestamp.timestamp(), -note["_order"])
        except (TypeError, ValueError, OverflowError):
            return (0, 0, -note["_order"])

    notes.sort(key=chronological, reverse=True)
    for note in notes:
        note.pop("_order", None)
    return notes[:PREVIOUS_NOTES]


async def build_context(request, search=None, env=os.environ, now_ms=None, session_id=None, history=None,
                       module_search=None):
    """Everything the prompt needs: the backend's request, the study material, and
    the client's records from the STAAD pipeline (staad_ai.service.session_history)."""
    search = search or study_material.search
    module_search = module_search or _search_module_reports
    use_scoped_history = history is None
    history = history or staad.session_history
    minutes = _number(request.get("windowMinutes")) or 5
    transcript = format_transcript(request.get("transcript") if isinstance(request.get("transcript"), list)
                                   else [], minutes, now_ms)
    participation, speech_rate = transcript_metrics(
        request.get("transcript") if isinstance(request.get("transcript"), list) else [], minutes, now_ms
    )
    allowed_modules = [m for m in request.get("availableModules", AVAILABLE_MODULES)
                       if isinstance(m, str) and m in AVAILABLE_MODULES]
    module_catalogue = request.get("moduleCatalogue")
    if not isinstance(module_catalogue, dict):
        module_catalogue = {}
    module_catalogue = {mid: module_catalogue[mid] for mid in allowed_modules
                        if isinstance(module_catalogue.get(mid), dict)}
    client_request = request.get("client") if isinstance(request.get("client"), dict) else {}
    module_query = "\n".join([transcript, ", ".join(_strings(client_request.get("conditions")))])
    history_task = (history(session_id, env,
                            expected_client_id=request.get("clientId"),
                            expected_therapist_id=request.get("therapistProfileId"))
                    if use_scoped_history else history(session_id, env))
    material, history_result, module_evidence = await asyncio.gather(
        search(str(request.get("therapistUid") or ""), transcript, env),
        history_task,
        module_search(module_query[:6000], module_catalogue, env) if module_catalogue and module_query.strip()
        else asyncio.sleep(0, result=[]),
    )
    if isinstance(history_result, dict):
        records = history_result.get("content") if isinstance(history_result.get("content"), str) else ""
        history_status = history_result.get("status", "unavailable")
        history_reason = history_result.get("reason")
        history_references = history_result.get("references", [])
    else:
        # Compatibility for injected retrieval adapters; live service results
        # always carry an explicit status.
        records = history_result if isinstance(history_result, str) else ""
        history_status = "available" if records.strip() else "unavailable"
        history_reason = None
        history_references = []
    previous_notes = normalise_notes(request.get("previousNotes"))
    history_references = history_references if isinstance(history_references, list) else []
    history_references.extend(
        {"type": "session_note", "id": note.get("id"), "sessionId": note.get("sessionId"),
         "sessionNumber": note.get("sessionNumber"), "recordedAt": note.get("createdAt")}
        for note in request.get("previousNotes", []) if isinstance(note, dict)
    )
    if history_status not in ("available", "empty", "unavailable", "partial"):
        history_status = "unavailable"
    if previous_notes:
        history_status = "partial" if history_status in ("unavailable", "partial") else "available"
    return {
        "client_records": records,
        "history_status": history_status,
        "history_reason": history_reason,
        "history_references": history_references[:30],
        "history_counts": history_result.get("counts", {}) if isinstance(history_result, dict) else {},
        "client": normalise_client(request.get("client")),
        "transcript": transcript,
        "participationIndicators": participation,
        "speechRate": speech_rate,
        "attentionIndicators": normalise_attention(request.get("attention"), minutes),
        "window_minutes": minutes,
        "module_events": _strings(request.get("moduleEvents")),
        "in_call_notes": _strings(request.get("inCallNotes")),
        "study_material": material,
        "previous_notes": previous_notes,
        "available_modules": allowed_modules,
        "module_evidence": module_evidence if isinstance(module_evidence, list) else [],
    }


def parse_insight(raw, window_minutes, available_modules=None, module_evidence=None, history_status="unavailable",
                  participation=None, speech_rate=None, history_references=None, history_reason=None,
                  attention=None):
    parsed = openrouter.extract_json(raw)
    now = int(time.time() * 1000)
    if parsed is None:
        log.warning("[copilot] model returned invalid JSON, using fallback")
        return {"emotions": [], "summary": "Analysis failed: could not parse LLM response",
                "steps": ["Review the transcript manually"], "module": "", "riskFlag": False,
                "moduleEvidence": module_evidence if isinstance(module_evidence, list) else [],
                "historyStatus": history_status if history_status in ("available", "empty", "unavailable", "partial") else "unavailable",
                "historyReason": history_reason,
                "historyUsed": history_status in ("available", "partial"),
                "historyReferences": history_references if isinstance(history_references, list) else [],
                "participationIndicators": participation,
                "speechRate": speech_rate,
                "attentionIndicators": attention,
                "recommendationExplanation": "",
                "generatedAt": now, "transcriptWindowMinutes": window_minutes}
    return {
        "emotions": _strings(parsed.get("emotions"))[:MAX_LIST_ITEMS],
        "summary": parsed["summary"] if isinstance(parsed.get("summary"), str) else "",
        "steps": _strings(parsed.get("steps"))[:MAX_LIST_ITEMS],
        "module": parsed["module"] if isinstance(parsed.get("module"), str) and
        parsed["module"] in (available_modules if available_modules is not None else AVAILABLE_MODULES) else "",
        "recommendationExplanation": parsed.get("recommendationExplanation", "")[:500]
        if isinstance(parsed.get("recommendationExplanation"), str) else "",
        "riskFlag": parsed["riskFlag"] if isinstance(parsed.get("riskFlag"), bool) else False,
        "riskDetail": parsed["riskDetail"] if isinstance(parsed.get("riskDetail"), str) else "",
        "moduleEvidence": module_evidence if isinstance(module_evidence, list) else [],
        "historyStatus": history_status if history_status in ("available", "empty", "unavailable", "partial") else "unavailable",
        "historyReason": history_reason,
        "historyUsed": history_status in ("available", "partial"),
        "historyReferences": history_references if isinstance(history_references, list) else [],
        "participationIndicators": participation,
        "speechRate": speech_rate,
        "attentionIndicators": attention,
        "generatedAt": now,
        "transcriptWindowMinutes": window_minutes,
    }


async def run_analysis(request, chat=None, search=None, env=os.environ, now_ms=None, session_id=None, history=None):
    """`request` is the backend's insight request (see internal.py), `session_id` the
    session its token was minted for. Returns the insight the frontend shows.
    `chat(messages, max_tokens)` defaults to the copilot model; raises
    openrouter.LLMError when the model can't be reached."""
    chat = chat or (lambda messages, max_tokens: openrouter.chat(messages, openrouter.copilot_model(env),
                                                                  max_tokens, env=env))
    context = await build_context(request, search, env, now_ms, session_id, history)
    log.info("[copilot] context: transcript %d chars, %d material chunks, %d previous notes, %d chars of records",
             len(context["transcript"]), len(context["study_material"]), len(context["previous_notes"]),
             len(context["client_records"]))

    started = time.monotonic()
    raw, verdict = await asyncio.gather(
        chat([{"role": "system", "content": SYSTEM_PROMPT},
              {"role": "user", "content": build_analysis_prompt(context)}], openrouter.INSIGHT_MAX_TOKENS),
        safety.run_safety_scan(context["transcript"], chat, env),
    )
    log.info("[copilot] analysis + safety scan took %.1fs", time.monotonic() - started)

    insight = parse_insight(raw, context["window_minutes"], context["available_modules"],
                            context["module_evidence"], context["history_status"],
                            context["participationIndicators"], context["speechRate"],
                            context.get("history_references", []), context.get("history_reason"),
                            context.get("attentionIndicators"))
    insight["riskLevel"] = verdict["level"]
    insight["riskDetail"] = verdict["rationale"] or insight.get("riskDetail") or ""
    insight["riskAssessment"] = {"level": verdict["level"], "cue": verdict.get("cue", ""),
                                  "detail": insight["riskDetail"]}
    insight["model"] = openrouter.copilot_model(env)
    insight["pipelineVersion"] = COPILOT_PIPELINE_VERSION
    if verdict["level"] != "none":
        insight["riskFlag"] = True
    if verdict["level"] == "urgent":
        insight["module"] = ""
    return insight
