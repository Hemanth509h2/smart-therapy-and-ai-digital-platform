"""Sarvam speech-to-text WebSocket proxy (served by ai/server.py).

Sarvam's streaming endpoint takes the API key as an HTTP header, which browsers
cannot set on a WebSocket. The browser connects here without a key; the key is
read from the environment and attached to the upstream connection only.
Nothing in this file logs the key, headers, query strings, or transcript text.

Live translation: with `translate_to=<code>` in the query (never forwarded to
Sarvam), or after a {"staad": {"translate_to": ...}} message from the browser,
each finished transcript also carries the line in that language (translate.py).
"""

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import time
from urllib.parse import urlencode

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.protocol import State

from stt import denoise, translate

log = logging.getLogger("stt-proxy")

DEFAULT_SARVAM_WS = "wss://api.sarvam.ai/speech-to-text/ws"

# WebSocket paths the browser connects to.
STREAM_PATHS = {"/sarvam-stream", "/api/sarvam-stream"}

# Query params forwarded to Sarvam. input_audio_codec + sample_rate are REQUIRED
# for raw PCM; dropping them makes Sarvam parse the audio as WAV.
PASS_PARAMS = [
    "model", "mode", "language-code", "language_code", "sample_rate", "input_audio_codec",
    "high_vad_sensitivity", "vad_signals", "flush_signal",
]
SAFE_VALUE = re.compile(r"[A-Za-z0-9_:.\-]{1,32}")
MAX_QUEUED = 200  # ~ 200 * 256ms of audio; bounds memory if upstream never opens


def upstream_url(query, env=os.environ):
    """`query` maps each param to its first value (like URLSearchParams.get)."""
    params = []
    for k in PASS_PARAMS:
        v = query.get(k)
        if v is not None and SAFE_VALUE.fullmatch(v):
            params.append((k, v))
    base = env.get("SARVAM_WS_URL") or DEFAULT_SARVAM_WS
    return f"{base}?{urlencode(params)}"


def _b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def verify_stt_token(token, sid, secret, now_ms=None, scope=None):
    """Token format from backend-express/src/lib/sessions/stt-token.ts:
    base64url(payload).base64url(hmac-sha256), payload = {"sid", "exp" (seconds), "scope"?}.
    `scope` must match the token's: STT tokens have none, so a token minted for
    another feature (e.g. "call-plan") can't open an STT stream, and vice versa."""
    if not isinstance(token, str) or not sid:
        return False
    parts = token.split(".")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        return False
    payload_b64, sig = parts
    expected = _b64url(hmac.new(secret.encode(), payload_b64.encode(), hashlib.sha256).digest())
    if not hmac.compare_digest(sig.encode(), expected.encode()):
        return False
    try:
        payload = json.loads(_b64url_decode(payload_b64))
    except (ValueError, TypeError):
        return False
    if not isinstance(payload, dict):
        return False
    exp = payload.get("exp")
    if isinstance(exp, bool) or not isinstance(exp, (int, float)):
        return False
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    return payload.get("sid") == sid and payload.get("scope") == scope and exp * 1000 > now_ms


def no_auth_allowed(env=os.environ):
    """Running without STT_TOKEN_SECRET is refused unless a developer opts in
    with AI_DEV_NO_AUTH=true, and never in production. A forgotten secret must
    fail closed, not open every session's audio and AI features to anyone."""
    return env.get("AI_DEV_NO_AUTH") == "true" and env.get("NODE_ENV") != "production"


def authorize(query, env=os.environ):
    """Returns None when allowed, otherwise a short close reason."""
    secret = env.get("STT_TOKEN_SECRET")
    if not secret:
        return None if no_auth_allowed(env) else "STT auth not configured"
    return None if verify_stt_token(query.get("token"), query.get("sid"), secret) else "Unauthorized"


async def _safe_close(ws, code=1000, reason=""):
    try:
        await ws.close(code, reason)
    except Exception:
        pass


def _as_text(msg):
    return msg if isinstance(msg, str) else msg.decode("utf-8", "replace")


def _close_info(ws):
    """Close code and reason a peer sent, for the logs. Sarvam's reasons are
    short status text (no audio or transcript), cut to stay that way."""
    frame = getattr(ws, "close_rcvd", None) or getattr(getattr(ws, "protocol", None), "close_rcvd", None)
    if frame is None:
        return "no close frame"
    return f"code {frame.code} {frame.reason[:120]!r}"


def _task_error(task):
    """The exception that ended a finished task, or None."""
    if not task.done() or task.cancelled():
        return None
    return task.exception()


async def handle_proxy_connection(client, query, env=os.environ):
    denied = authorize(query, env)
    if denied:
        return await _safe_close(client, 1008, denied)
    api_key = env.get("SARVAM_API_KEY")
    if not api_key:
        return await _safe_close(client, 1011, "STT not configured")

    queue = []  # browser audio that arrives before Sarvam is ready
    # RNNoise cleans the audio before Sarvam hears it (None = pass through).
    state = {
        "upstream": None,
        "denoiser": denoise.denoiser_for(query, env),
        # Language the other participant reads; None = English captions only.
        "target": translate.target_code(query.get("translate_to")),
    }

    max_delay = denoise.max_delay_seconds(env)
    # How far denoising has fallen behind real time. The browser sends audio in
    # real time, so each message that takes longer to denoise than the audio it
    # carries adds to a backlog (waiting in the socket, where we can't see it);
    # faster messages pay it back.
    behind = {"seconds": 0.0}

    async def clean(text):
        denoiser = state["denoiser"]
        if denoiser is None:
            return text
        loop = asyncio.get_running_loop()
        started = loop.time()
        try:
            cleaned, audio_seconds = await denoiser.denoise_message(text)
        except Exception as e:
            # Never let noise suppression break transcription: fall back to the
            # original audio for the rest of this connection.
            log.error("[stt-proxy] noise suppression failed, sending original audio: %s", type(e).__name__)
            state["denoiser"] = None
            denoiser.close()
            return text
        behind["seconds"] = max(0.0, behind["seconds"] + (loop.time() - started) - audio_seconds)
        if behind["seconds"] > max_delay:
            # Server too busy to denoise in real time: better unfiltered than late.
            log.warning("[stt-proxy] noise suppression fell behind, sending original audio for this stream")
            state["denoiser"] = None
            denoiser.close()
        return cleaned

    sent = {"messages": 0}  # audio messages forwarded to Sarvam (count only)
    received = {"messages": 0}  # messages from Sarvam (count only)

    async def pump_client():
        try:
            async for msg in client:
                text = _as_text(msg)
                is_control, target = translate.control_target(text)
                if is_control:  # ours, not audio: never forwarded to Sarvam
                    state["target"] = target
                    continue
                text = await clean(text)
                if text is None:  # audio still buffered in the denoiser
                    continue
                upstream = state["upstream"]
                if upstream is not None:
                    await upstream.send(text)
                    sent["messages"] += 1
                elif len(queue) < MAX_QUEUED:
                    queue.append(text)
        except ConnectionClosed:
            pass

    async def open_upstream():
        return await connect(
            upstream_url(query, env),
            additional_headers={"api-subscription-key": api_key},
            ping_interval=None,  # Sarvam is not known to answer pings; don't risk timeouts
            max_size=None,
        )

    client_task = asyncio.create_task(pump_client())
    connect_task = asyncio.create_task(open_upstream())
    try:
        # The browser may leave while Sarvam is still connecting.
        await asyncio.wait({client_task, connect_task}, return_when=asyncio.FIRST_COMPLETED)
        if not connect_task.done():
            connect_task.cancel()
            return
        try:
            upstream = connect_task.result()
        except InvalidStatus as e:
            status = e.response.status_code
            log.error("[stt-proxy] Sarvam handshake rejected, status %s", status)
            reason = "Upstream auth failed" if status in (401, 403) else "Upstream unavailable"
            return await _safe_close(client, 1011, reason)
        except Exception as e:
            log.error("[stt-proxy] upstream error: %s", type(e).__name__)
            return await _safe_close(client, 1011, "Upstream unavailable")

        async def pump_upstream():
            try:
                async for msg in upstream:
                    received["messages"] += 1
                    text = _as_text(msg)
                    if '"error"' in text[:200]:
                        # Sarvam reports problems (credits, bad audio) as a message
                        # before closing; the type and code only, never transcript.
                        try:
                            err = json.loads(text)
                            data = err.get("data") if isinstance(err.get("data"), dict) else {}
                            if err.get("type") == "error":
                                log.warning("[stt-proxy] Sarvam error message: %s %s",
                                            str(data.get("code") or "")[:60], str(data.get("message") or data.get("error") or "")[:160])
                        except (ValueError, AttributeError):
                            pass
                    if state["target"]:
                        text = await translate.add_translation(text, state["target"], api_key, env)
                    if client.state is State.OPEN:
                        await client.send(text)
            except ConnectionClosed:
                pass

        try:
            if client_task.done():  # browser left right as Sarvam opened
                return
            # Drain anything queued while connecting, then go live. Messages that
            # arrive during a send are appended and drained by the same loop.
            while queue:
                await upstream.send(queue.pop(0))
                sent["messages"] += 1
            state["upstream"] = upstream
            upstream_task = asyncio.create_task(pump_upstream())
            started = time.monotonic()
            await asyncio.wait({client_task, upstream_task}, return_when=asyncio.FIRST_COMPLETED)
            # Say which side ended the stream and why: the browser often can't
            # tell (proxies in front of the relay may drop the close code).
            secs = time.monotonic() - started
            if upstream_task.done():
                err = _task_error(upstream_task)
                if err is not None:
                    log.error("[stt-proxy] stream ended by an error relaying Sarvam's messages: %s after %.1fs",
                              type(err).__name__, secs)
                else:
                    log.warning("[stt-proxy] Sarvam closed the stream (%s) after %.1fs, %d sent, %d received",
                                _close_info(upstream), secs, sent["messages"], received["messages"])
            else:
                err = _task_error(client_task)
                if err is not None:
                    log.error("[stt-proxy] stream ended by an error handling browser audio: %s after %.1fs",
                              type(err).__name__, secs)
                else:
                    log.info("[stt-proxy] browser closed the stream (%s) after %.1fs", _close_info(client), secs)
            upstream_task.cancel()
        except ConnectionClosed as e:
            log.warning("[stt-proxy] Sarvam closed while queued audio was sent: %s", type(e).__name__)
        finally:
            queue.clear()
            await _safe_close(upstream)
            await _safe_close(client)
    finally:
        client_task.cancel()
        if state["denoiser"] is not None:
            state["denoiser"].close()
