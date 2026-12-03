"""Translate finished STT lines into the listener's language (Sarvam text API).

The relay runs Sarvam STT in "translate" mode, so every transcript comes back
in English. For live translation the other participant needs it in their own
language, so the relay translates each finished line here before passing it
to the browser, which then shows it as the caption and may read it aloud.

  POST https://api.sarvam.ai/translate   header: api-subscription-key
  {"input", "source_language_code": "en-IN", "target_language_code", "model"}
  -> {"translated_text", ...}

sarvam-translate:v1 is named explicitly: mayura:v1 has no Urdu, and the API's
default model is not documented. Any failure returns None and the caller keeps
the English line, so a translation outage never costs a caption.
Nothing here logs text, the key, or response bodies.
"""

import asyncio
import json
import logging
import os
import urllib.error
import urllib.request

log = logging.getLogger("stt-translate")

DEFAULT_TRANSLATE_URL = "https://api.sarvam.ai/translate"
MODEL = "sarvam-translate:v1"
MAX_INPUT_CHARS = 2000  # sarvam-translate:v1's limit
TIMEOUT_SECONDS = 4.0

# Two-letter codes of frontend/src/lib/translationLanguages.ts -> Sarvam codes.
# Sarvam spells Odia "od-IN".
SARVAM_CODES = {
    "en": "en-IN", "hi": "hi-IN", "ta": "ta-IN", "te": "te-IN", "kn": "kn-IN", "ml": "ml-IN",
    "mr": "mr-IN", "bn": "bn-IN", "gu": "gu-IN", "pa": "pa-IN", "or": "od-IN", "ur": "ur-IN",
}


def target_code(value):
    """A requested target ("hi") if it is one we translate into, else None.
    English needs no call: the transcript is English already."""
    return value if isinstance(value, str) and value in SARVAM_CODES and value != "en" else None


def _post(text, target, api_key, env):
    body = json.dumps({
        "input": text[:MAX_INPUT_CHARS],
        "source_language_code": "en-IN",
        "target_language_code": SARVAM_CODES[target],
        "model": MODEL,
    }).encode()
    req = urllib.request.Request(
        env.get("SARVAM_TRANSLATE_URL") or DEFAULT_TRANSLATE_URL,
        data=body,
        method="POST",
        headers={"Content-Type": "application/json", "api-subscription-key": api_key},
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS) as res:
        data = json.loads(res.read().decode("utf-8"))
    out = data.get("translated_text") if isinstance(data, dict) else None
    return out.strip() if isinstance(out, str) and out.strip() else None


async def translate(text, target, api_key, env=os.environ):
    """English `text` -> `target` language, or None on any failure."""
    if not text or not target_code(target) or not api_key:
        return None
    try:
        return await asyncio.wait_for(asyncio.to_thread(_post, text, target, api_key, env), TIMEOUT_SECONDS + 1)
    except urllib.error.HTTPError as e:
        log.warning("[stt-translate] Sarvam translate answered %s", e.code)
    except Exception as e:  # timeout, network, bad JSON
        log.warning("[stt-translate] translate failed: %s", type(e).__name__)
    return None


async def add_translation(message, target, api_key, env=os.environ):
    """One Sarvam STT frame (text). A transcript frame gets a
    "staad_translation": {"text", "language"} field when translation works;
    every other frame, and any failure, passes through unchanged."""
    if not target_code(target):
        return message
    try:
        msg = json.loads(message)
    except (ValueError, TypeError):
        return message
    data = msg.get("data") if isinstance(msg, dict) and msg.get("type") == "data" else None
    transcript = data.get("transcript") if isinstance(data, dict) else None
    if not isinstance(transcript, str) or not transcript.strip():
        return message
    translated = await translate(transcript.strip(), target, api_key, env)
    if not translated:
        return message
    msg["staad_translation"] = {"text": translated, "language": target}
    return json.dumps(msg, ensure_ascii=False)


def control_target(message):
    """The browser changes the target mid-stream with {"staad": {"translate_to": "hi"}}
    (null / "en" = off). Returns (True, target-or-None) for such a message, which
    is never forwarded to Sarvam, and (False, None) for anything else."""
    if not isinstance(message, str) or not message.startswith('{"staad"'):
        return False, None
    try:
        msg = json.loads(message)
    except ValueError:
        return False, None
    if not isinstance(msg, dict) or not isinstance(msg.get("staad"), dict):
        return False, None
    return True, target_code(msg["staad"].get("translate_to"))
