"""Live translation in the STT relay (stt/translate.py, stt/proxy.py)."""

import asyncio
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from websockets.asyncio.client import connect  # noqa: E402
from websockets.asyncio.server import serve  # noqa: E402

import server  # noqa: E402
import stt  # noqa: E402
from stt import translate  # noqa: E402


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for k in ("STT_NOISE_SUPPRESSION", "STT_TOKEN_SECRET", "SARVAM_API_KEY", "SARVAM_WS_URL", "NODE_ENV"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("AI_DEV_NO_AUTH", "true")
    monkeypatch.setenv("STT_NOISE_SUPPRESSION", "false")  # audio is not under test here


def run(coro):
    return asyncio.run(asyncio.wait_for(coro, 15))


def fake_post(calls):
    def post(text, target, api_key, env):
        calls.append((text, target))
        return f"[{target}] {text}"
    return post


# --- helpers ------------------------------------------------------------------

def test_target_code_accepts_known_languages_except_english():
    assert translate.target_code("hi") == "hi"
    assert translate.target_code("or") == "or"
    assert translate.target_code("en") is None
    assert translate.target_code("xx") is None
    assert translate.target_code(None) is None


def test_odia_uses_sarvams_spelling():
    assert translate.SARVAM_CODES["or"] == "od-IN"


def test_control_message_is_recognised():
    assert translate.control_target('{"staad": {"translate_to": "ta"}}') == (True, "ta")
    assert translate.control_target('{"staad": {"translate_to": null}}') == (True, None)
    assert translate.control_target('{"staad": {"translate_to": "en"}}') == (True, None)
    assert translate.control_target('{"audio": {"data": ""}}') == (False, None)
    assert translate.control_target('{"staad": broken') == (False, None)


def test_transcript_frames_get_a_translation(monkeypatch):
    calls = []
    monkeypatch.setattr(translate, "_post", fake_post(calls))
    frame = json.dumps({"type": "data", "data": {"transcript": " How are you? "}})
    out = json.loads(run(translate.add_translation(frame, "hi", "key")))
    assert out["staad_translation"] == {"text": "[hi] How are you?", "language": "hi"}
    assert out["data"]["transcript"] == " How are you? "  # English stays for the record
    assert calls == [("How are you?", "hi")]


def test_other_frames_and_english_pass_through(monkeypatch):
    calls = []
    monkeypatch.setattr(translate, "_post", fake_post(calls))
    event = json.dumps({"type": "events", "data": {"signal_type": "START_SPEECH"}})
    assert run(translate.add_translation(event, "hi", "key")) == event
    frame = json.dumps({"type": "data", "data": {"transcript": "Hello"}})
    assert run(translate.add_translation(frame, "en", "key")) == frame
    assert run(translate.add_translation("not json", "hi", "key")) == "not json"
    assert calls == []


def test_a_failed_translation_keeps_the_english_line(monkeypatch):
    def broken(*a):
        raise OSError("network down")
    monkeypatch.setattr(translate, "_post", broken)
    frame = json.dumps({"type": "data", "data": {"transcript": "Hello"}})
    assert run(translate.add_translation(frame, "hi", "key")) == frame


# --- through the relay --------------------------------------------------------

async def relay_round_trip(monkeypatch, query, before_audio=()):
    """Browser -> relay -> fake Sarvam. Sends the control messages, then one audio
    frame; returns (what Sarvam received, the frame the browser got back)."""
    monkeypatch.setenv("SARVAM_API_KEY", "dummy-not-real")
    received = []

    async def fake_sarvam(ws):
        async for m in ws:
            received.append(json.loads(m))
            await ws.send(json.dumps({"type": "data", "data": {"transcript": "Good morning"}}))

    async def relay(ws):
        await stt.handle_proxy_connection(ws, server.first_values(urlsplit(ws.request.path).query))

    async with serve(fake_sarvam, "127.0.0.1", 0) as up:
        monkeypatch.setenv("SARVAM_WS_URL", f"ws://127.0.0.1:{up.sockets[0].getsockname()[1]}/ws")
        async with serve(relay, "127.0.0.1", 0) as srv:
            port = srv.sockets[0].getsockname()[1]
            async with connect(f"ws://127.0.0.1:{port}/sarvam-stream?sid=s{query}") as c:
                for m in before_audio:
                    await c.send(m)
                await c.send(json.dumps({"audio": {"data": "", "sample_rate": "16000", "encoding": "audio/wav"}}))
                reply = json.loads(await c.recv())
    return received, reply


def test_relay_translates_with_the_query_target(monkeypatch):
    monkeypatch.setattr(translate, "_post", fake_post([]))
    received, reply = run(relay_round_trip(monkeypatch, "&translate_to=te"))
    assert reply["staad_translation"] == {"text": "[te] Good morning", "language": "te"}
    assert len(received) == 1 and "audio" in received[0]


def test_relay_never_forwards_translate_to_upstream():
    url = stt.proxy.upstream_url({"model": "saaras:v3", "translate_to": "hi"}, {})
    assert "translate_to" not in url and "model=saaras" in url


def test_control_message_changes_the_target_and_is_not_sent_to_sarvam(monkeypatch):
    monkeypatch.setattr(translate, "_post", fake_post([]))
    received, reply = run(relay_round_trip(monkeypatch, "", ['{"staad": {"translate_to": "ta"}}']))
    assert reply["staad_translation"]["language"] == "ta"
    assert received == [{"audio": {"data": "", "sample_rate": "16000", "encoding": "audio/wav"}}]


def test_control_message_can_turn_translation_off(monkeypatch):
    calls = []
    monkeypatch.setattr(translate, "_post", fake_post(calls))
    _, reply = run(relay_round_trip(monkeypatch, "&translate_to=hi", ['{"staad": {"translate_to": null}}']))
    assert "staad_translation" not in reply and calls == []
