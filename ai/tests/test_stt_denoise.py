"""Tests for RNNoise noise suppression on the STT audio. A local WebSocket
server stands in for Sarvam; nothing calls the real service.
Run from ai/: python -m pytest tests"""

import asyncio
import base64
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from websockets.asyncio.client import connect  # noqa: E402
from websockets.asyncio.server import serve  # noqa: E402

import server  # noqa: E402
import stt  # noqa: E402
from stt import denoise  # noqa: E402

RATE = 16000
BROWSER_QUERY = {"input_audio_codec": "pcm_s16le", "sample_rate": "16000"}


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for k in ("STT_NOISE_SUPPRESSION", "STT_TOKEN_SECRET", "SARVAM_API_KEY", "SARVAM_WS_URL", "NODE_ENV",
              "STT_DENOISE_MAX_DELAY_MS", "STT_SPEECH_GATE"):
        monkeypatch.delenv(k, raising=False)
    # Without STT_TOKEN_SECRET the relay refuses every connection unless a
    # developer opts in (stt.proxy.no_auth_allowed); these tests run tokenless.
    monkeypatch.setenv("AI_DEV_NO_AUTH", "true")


@pytest.fixture(scope="module", autouse=True)
def warm_workers():
    """Start the RNNoise worker processes up front, like the server does at
    startup, so their start-up time doesn't count as audio delay."""
    pool = denoise._get_pool()
    for slot in range(len(pool._executors)):
        pool.executor(slot).submit(denoise._worker_ping).result(timeout=120)


def pcm(samples):
    return np.clip(np.rint(samples), -32768, 32767).astype("<i2").tobytes()


def white_noise(seconds, level=2000, seed=1):
    return np.random.default_rng(seed).normal(0, level, int(RATE * seconds))


def rms(b):
    x = np.frombuffer(b, dtype="<i2").astype(np.float64)
    return float(np.sqrt(np.mean(x ** 2))) if x.size else 0.0


def browser_message(samples):
    """Same shape as frontend/src/lib/stt/sarvam.ts buildAudioMessage."""
    return json.dumps({"audio": {"data": base64.b64encode(pcm(samples)).decode(), "sample_rate": "16000",
                                 "encoding": "audio/wav"}})


def run(coro):
    return asyncio.run(asyncio.wait_for(coro, 15))


# --- library and switch -------------------------------------------------------

def test_rnnoise_library_loads_and_is_on_by_default():
    assert denoise.is_enabled({})
    assert denoise.is_active({})


@pytest.mark.parametrize("value", ["false", "0", "off", "no", " FALSE "])
def test_switch_turns_it_off(value):
    env = {"STT_NOISE_SUPPRESSION": value}
    assert not denoise.is_enabled(env)
    assert denoise.denoiser_for(BROWSER_QUERY, env) is None


def test_only_the_browser_format_is_denoised():
    d = denoise.denoiser_for(BROWSER_QUERY, {})
    assert isinstance(d, denoise.RemoteDenoiser)
    d.close()
    assert denoise.denoiser_for({"input_audio_codec": "pcm_s16le", "sample_rate": "8000"}, {}) is None
    assert denoise.denoiser_for({"input_audio_codec": "wav", "sample_rate": "16000"}, {}) is None
    assert denoise.denoiser_for({}, {}) is None


# --- signal behaviour ---------------------------------------------------------

def test_reduces_steady_background_noise():
    d = denoise.StreamDenoiser()
    noise = pcm(white_noise(3))
    out = d.process(noise)
    d.close()
    # Skip the first half second while RNNoise adapts.
    settled_in, settled_out = noise[RATE:], out[RATE:]
    reduction_db = 20 * np.log10(rms(settled_in) / max(rms(settled_out), 1e-9))
    assert reduction_db > 10, f"only {reduction_db:.1f} dB quieter"


def test_chunked_stream_matches_one_shot():
    """Messages arrive in arbitrary sizes; the result must not depend on where
    the chunk boundaries fall (no clicks or dropped samples at the joins)."""
    t = np.arange(int(RATE * 2)) / RATE
    signal = pcm(3000 * np.sin(2 * np.pi * 220 * t) + white_noise(2, 800))

    whole = denoise.StreamDenoiser()
    expected = whole.process(signal)
    whole.close()

    chunked = denoise.StreamDenoiser()
    sizes = np.random.default_rng(7).integers(1, 9000, size=200)
    out, pos = [], 0
    for size in sizes:  # includes odd byte counts that split a sample
        if pos >= len(signal):
            break
        out.append(chunked.process(signal[pos:pos + int(size)]))
        pos += int(size)
    out.append(chunked.process(signal[pos:]))
    chunked.close()

    got = np.frombuffer(b"".join(out), dtype="<i2").astype(int)
    want = np.frombuffer(expected, dtype="<i2").astype(int)
    assert got.size == want.size
    assert np.max(np.abs(got - want)) <= 1


def test_output_keeps_pace_with_input():
    d = denoise.StreamDenoiser()
    total_in = total_out = 0
    for _ in range(50):  # 50 browser-sized messages (4096 samples = 256 ms each)
        chunk = pcm(white_noise(4096 / RATE, seed=total_in))
        total_in += len(chunk) // 2
        total_out += len(d.process(chunk)) // 2
    d.close()
    # Output trails by less than one RNNoise frame (160 samples at 16 kHz) plus
    # the speech gate's look-ahead (GATE_LOOKAHEAD frames of 160 samples).
    assert 0 <= total_in - total_out < 160 * (1 + denoise.GATE_LOOKAHEAD)


def test_silence_stays_silent():
    d = denoise.StreamDenoiser()
    out = d.process(bytes(2 * RATE))
    d.close()
    assert rms(out) < 1


# --- speech gate ----------------------------------------------------------------

FS = denoise.FRAME_SIZE


def gate_run(vads, level=1000.0):
    """Feeds constant-level frames with the given speech scores through a gate,
    in uneven batches; returns each output frame's mean level."""
    g = denoise.SpeechGate()
    frames = np.full((len(vads), FS), level)
    out, i = [], 0
    for size in [1, 3, 2, 5] * len(vads):
        if i >= len(vads):
            break
        out.append(g.process(frames[i:i + size], vads[i:i + size]))
        i += size
    flat = np.concatenate(out)
    return flat.reshape(-1, FS).mean(axis=1) / level


def test_gate_turns_non_speech_down():
    levels = gate_run([0.0] * 40)
    floor = 10 ** (denoise.GATE_FLOOR_DB / 20)
    assert np.allclose(levels, floor)


def test_gate_opens_before_speech_starts():
    """Look-ahead: the frames just before speech are already at full level, so
    the start of the first syllable is not cut."""
    vads = [0.0] * 20 + [0.9] * 10 + [0.0] * 60
    levels = gate_run(vads)
    start = 20 - denoise.GATE_LOOKAHEAD
    assert levels[start - 1] < 0.2  # still closed
    assert np.all(levels[start + 1:30] > 0.99)  # fully open through the speech


def test_gate_holds_open_through_short_pauses():
    gap = denoise.GATE_HOLD_FRAMES - 5
    vads = [0.9] * 10 + [0.0] * gap + [0.9] * 10 + [0.0] * 5
    levels = gate_run(vads)
    assert np.all(levels[2:10 + gap + 10 - denoise.GATE_LOOKAHEAD] > 0.99)


def test_gate_closes_smoothly_after_speech():
    vads = [0.9] * 10 + [0.0] * 80
    levels = gate_run(vads)
    tail = levels[10 + denoise.GATE_HOLD_FRAMES - denoise.GATE_LOOKAHEAD:]
    steps = np.abs(np.diff(tail))
    assert tail[-1] < 0.11 and steps.max() < 0.25  # down to the floor, no jump


def test_gate_ramps_within_a_frame():
    """No step inside the output: a gain change is spread over a frame."""
    g = denoise.SpeechGate()
    out = g.process(np.full((30, FS), 1000.0), [0.0] * 10 + [0.9] * 20)
    assert np.abs(np.diff(out)).max() < 1000 * 1.0 / FS * 2


def test_gate_can_be_switched_off(monkeypatch):
    monkeypatch.setenv("STT_SPEECH_GATE", "false")
    d = denoise.StreamDenoiser()
    assert d._gate is None
    d.close()
    monkeypatch.delenv("STT_SPEECH_GATE")
    d = denoise.StreamDenoiser()
    assert d._gate is not None
    d.close()


def test_gate_cuts_leftover_noise_further():
    noise = pcm(white_noise(3))
    plain, gated = denoise.StreamDenoiser(gate=False), denoise.StreamDenoiser(gate=True)
    a, b = plain.process(noise), gated.process(noise)
    plain.close(), gated.close()
    extra_db = 20 * np.log10(max(rms(a[RATE:]), 1e-9) / max(rms(b[RATE:]), 1e-9))
    assert extra_db > 10, f"gate only took off {extra_db:.1f} dB"


def test_closed_denoiser_refuses_work():
    d = denoise.StreamDenoiser()
    d.close()
    d.close()  # closing twice is fine
    with pytest.raises(RuntimeError):
        d.process(pcm(white_noise(0.1)))


# --- message handling ---------------------------------------------------------

def test_audio_message_is_denoised_and_keeps_its_other_fields():
    d = denoise.StreamDenoiser()
    original = browser_message(white_noise(4096 / RATE))
    cleaned = json.loads(denoise.denoise_message(original, d))
    d.close()
    assert cleaned["audio"]["sample_rate"] == "16000"
    assert cleaned["audio"]["encoding"] == "audio/wav"
    assert cleaned["audio"]["data"] != json.loads(original)["audio"]["data"]
    assert len(base64.b64decode(cleaned["audio"]["data"])) % 2 == 0


def test_non_audio_messages_pass_through_unchanged():
    d = denoise.StreamDenoiser()
    for text in ['{"type": "flush"}', "not json", "[1, 2]", '{"audio": "x"}', '{"audio": {"data": 5}}']:
        assert denoise.denoise_message(text, d) is text
    d.close()


def test_tiny_first_message_waits_for_a_full_frame():
    d = denoise.StreamDenoiser()
    assert denoise.denoise_message(browser_message(white_noise(100 / RATE)), d) is None
    d.close()


# --- through the relay --------------------------------------------------------

async def relay_audio(monkeypatch, messages):
    """Sends browser messages through the real STT relay to a fake Sarvam and
    returns what Sarvam received (decoded audio bytes per message)."""
    monkeypatch.setenv("SARVAM_API_KEY", "dummy-not-real")
    received = []
    done = asyncio.Event()

    async def fake_sarvam(ws):
        async for m in ws:
            received.append(json.loads(m))
            await ws.send(json.dumps({"type": "data", "data": {"transcript": "hi"}}))

    async def relay(ws):
        await stt.handle_proxy_connection(ws, server.first_values(urlsplit(ws.request.path).query))

    async with serve(fake_sarvam, "127.0.0.1", 0) as up:
        monkeypatch.setenv("SARVAM_WS_URL", f"ws://127.0.0.1:{up.sockets[0].getsockname()[1]}/ws")
        async with serve(relay, "127.0.0.1", 0) as srv:
            port = srv.sockets[0].getsockname()[1]
            url = f"ws://127.0.0.1:{port}/sarvam-stream?sid=s&sample_rate=16000&input_audio_codec=pcm_s16le"
            async with connect(url) as c:
                for m in messages:
                    await c.send(m)
                for _ in messages:
                    await c.recv()  # one reply per audio message Sarvam got
                done.set()
    return received


def test_relay_sends_denoised_audio_to_sarvam(monkeypatch):
    chunks = [white_noise(4096 / RATE, seed=i) for i in range(12)]
    received = run(relay_audio(monkeypatch, [browser_message(c) for c in chunks]))
    assert len(received) == 12
    sent_rms = rms(b"".join(pcm(c) for c in chunks[4:]))
    got_rms = rms(b"".join(base64.b64decode(m["audio"]["data"]) for m in received[4:]))
    assert got_rms < sent_rms / 3  # noise is cut before Sarvam hears it
    assert all(m["audio"]["sample_rate"] == "16000" for m in received)


def test_relay_passes_original_audio_when_switched_off(monkeypatch):
    monkeypatch.setenv("STT_NOISE_SUPPRESSION", "false")
    messages = [browser_message(white_noise(4096 / RATE, seed=i)) for i in range(3)]
    received = run(relay_audio(monkeypatch, messages))
    assert [json.dumps(m) for m in received] == [json.dumps(json.loads(m)) for m in messages]


def test_relay_falls_back_to_original_audio_if_denoising_fails(monkeypatch):
    async def broken(self, text):
        raise ValueError("boom")

    monkeypatch.setattr(denoise.RemoteDenoiser, "denoise_message", broken)
    messages = [browser_message(white_noise(4096 / RATE, seed=i)) for i in range(3)]
    received = run(relay_audio(monkeypatch, messages))
    # Every message still reaches Sarvam, untouched, and the stream stays up.
    assert [json.dumps(m) for m in received] == [json.dumps(json.loads(m)) for m in messages]


def test_relay_switches_to_original_audio_when_denoising_falls_behind(monkeypatch):
    """A worker slower than real time (here: 0.4 s for 0.256 s of audio) builds
    a backlog; past STT_DENOISE_MAX_DELAY_MS the stream switches to the original
    audio instead of falling further behind."""
    monkeypatch.setenv("STT_DENOISE_MAX_DELAY_MS", "100")
    real = denoise.RemoteDenoiser.denoise_message

    async def slow(self, text):
        await asyncio.sleep(0.4)
        return await real(self, text)

    monkeypatch.setattr(denoise.RemoteDenoiser, "denoise_message", slow)
    messages = [browser_message(white_noise(4096 / RATE, seed=i)) for i in range(4)]
    received = run(relay_audio(monkeypatch, messages))
    # The first message was already denoised when it came back late; from then
    # on the stream carries the original audio, and nothing is lost.
    assert len(received) == 4
    assert received[0] != json.loads(messages[0])
    assert [json.dumps(m) for m in received[1:]] == [json.dumps(json.loads(m)) for m in messages[1:]]


def test_relay_keeps_denoising_when_it_keeps_up(monkeypatch):
    """A tight limit alone must not switch a healthy stream off: denoising a
    256 ms message takes far less than 256 ms, so no backlog builds. (250 ms,
    not less, so one slow message on a cold machine doesn't trip it.)"""
    monkeypatch.setenv("STT_DENOISE_MAX_DELAY_MS", "250")
    chunks = [white_noise(4096 / RATE, seed=i) for i in range(8)]
    received = run(relay_audio(monkeypatch, [browser_message(c) for c in chunks]))
    sent = [json.dumps(json.loads(browser_message(c))) for c in chunks]
    assert all(json.dumps(m) != o for m, o in zip(received, sent))  # every message was denoised


def test_a_crashed_worker_is_replaced(monkeypatch):
    """If a worker process dies, its streams fall back to the original audio
    and the next stream gets a fresh worker."""
    import os
    import signal

    pool = denoise._get_pool()
    first = denoise.RemoteDenoiser()
    pid = first._executor.submit(denoise._worker_ping).result(timeout=60)
    os.kill(pid, signal.SIGTERM)

    async def go():
        with pytest.raises(Exception):
            await first.denoise_message(browser_message(white_noise(0.3)))
        first.close()
        # Next streams land on working workers, including the replaced one.
        for _ in range(len(pool._executors) + 1):
            d = denoise.RemoteDenoiser()
            out, seconds = await d.denoise_message(browser_message(white_noise(0.3)))
            d.close()
            assert json.loads(out)["audio"]["data"]
            assert seconds == pytest.approx(0.3, abs=1 / RATE)

    run(go())


def test_closing_while_a_batch_is_running_is_safe():
    """close() must wait for the frame batch in progress instead of freeing the
    RNNoise state under it (that would crash the whole process)."""
    import threading

    d = denoise.StreamDenoiser()
    big = pcm(white_noise(5))  # ~0.5 s of work
    result = {}

    def work():
        try:
            result["out"] = d.process(big)
        except RuntimeError as e:  # closed before it started: also fine
            result["err"] = e

    t = threading.Thread(target=work)
    t.start()
    d.close()
    t.join(10)
    assert not t.is_alive()
    assert "out" in result or "err" in result


def test_streams_are_denoised_off_the_event_loop(monkeypatch):
    """Twelve people talking at once must not stall the server: a timer on the
    event loop keeps firing on time while their audio is denoised. Audio is sent
    at real-time pace (one 256 ms message per speaker every 256 ms), as browsers do."""
    monkeypatch.setenv("SARVAM_API_KEY", "dummy-not-real")
    streams, per_stream = 12, 8
    # The server loads the RNNoise library once at startup (~90 ms); do the same
    # here so the timer measures live audio, not the one-time load.
    assert denoise.is_active()

    async def fake_sarvam(ws):
        async for _ in ws:
            await ws.send('{"type":"data","data":{"transcript":"hi"}}')

    async def relay(ws):
        await stt.handle_proxy_connection(ws, server.first_values(urlsplit(ws.request.path).query))

    async def speaker(port, seed):
        url = f"ws://127.0.0.1:{port}/sarvam-stream?sid=s{seed}&sample_rate=16000&input_audio_codec=pcm_s16le"
        async with connect(url) as c:
            for i in range(per_stream):
                await c.send(browser_message(white_noise(4096 / RATE, seed=seed * 100 + i)))
                await asyncio.sleep(0.256)
            for _ in range(per_stream):
                await c.recv()

    async def go():
        lags = []

        async def ticker():
            while True:
                t0 = asyncio.get_running_loop().time()
                await asyncio.sleep(0.005)
                lags.append(asyncio.get_running_loop().time() - t0 - 0.005)

        async with serve(fake_sarvam, "127.0.0.1", 0) as up:
            monkeypatch.setenv("SARVAM_WS_URL", f"ws://127.0.0.1:{up.sockets[0].getsockname()[1]}/ws")
            async with serve(relay, "127.0.0.1", 0) as srv:
                port = srv.sockets[0].getsockname()[1]
                tick = asyncio.create_task(ticker())
                await asyncio.gather(*(speaker(port, s) for s in range(streams)))
                tick.cancel()
        return max(lags)

    worst = run(go())
    # Denoising on the event loop stalls it for 300 ms to seconds here (~40 ms
    # per message, queued behind each other). In worker processes it stays at a
    # few timer ticks (Windows ticks every 15.6 ms), even with this test's
    # client and fake Sarvam sharing the loop, which production doesn't.
    assert worst < 0.1, f"event loop stalled for {worst * 1000:.0f} ms"


def test_health_reports_noise_suppression(monkeypatch):
    assert json.loads(server.health_body())["noiseSuppression"] is True
    monkeypatch.setenv("STT_NOISE_SUPPRESSION", "off")
    assert json.loads(server.health_body())["noiseSuppression"] is False


# --- worker count ---------------------------------------------------------------

def fake_files(files):
    return lambda path: files.get(path)


def test_worker_count_setting_wins():
    assert denoise.worker_count({"STT_DENOISE_WORKERS": "3"}, read=fake_files({}), usable_cpus=lambda: 16) == 3


def test_worker_count_follows_cpus_up_to_eight_without_limits():
    assert denoise.worker_count({}, read=fake_files({}), usable_cpus=lambda: 4) == 4
    assert denoise.worker_count({}, read=fake_files({}), usable_cpus=lambda: 32) == 8


def test_worker_count_fits_the_docker_compose_memory_limit():
    # docker-compose: mem_limit 384m on an 8-core host. 8 workers (~290 MB)
    # would get the container killed; the default must leave room.
    files = {"/sys/fs/cgroup/memory.max": str(384 * 2 ** 20), "/sys/fs/cgroup/cpu.max": "max 100000"}
    n = denoise.worker_count({}, read=fake_files(files), usable_cpus=lambda: 8)
    assert n == 4
    assert denoise.SERVER_RESERVE_MB + n * denoise.WORKER_MB <= 384


def test_worker_count_respects_a_cpu_quota():
    files = {"/sys/fs/cgroup/cpu.max": "150000 100000", "/sys/fs/cgroup/memory.max": "max"}  # --cpus 1.5
    assert denoise.worker_count({}, read=fake_files(files), usable_cpus=lambda: 16) == 2


def test_worker_count_reads_cgroup_v1_and_never_drops_below_one():
    files = {"/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
             "/sys/fs/cgroup/memory/memory.limit_in_bytes": str(128 * 2 ** 20)}
    assert denoise.worker_count({}, read=fake_files(files), usable_cpus=lambda: 8) == 1
    unlimited = {"/sys/fs/cgroup/memory/memory.limit_in_bytes": str(2 ** 63 - 4096)}
    assert denoise.worker_count({}, read=fake_files(unlimited), usable_cpus=lambda: 8) == 8


def test_health_reports_speech_gate(monkeypatch):
    assert json.loads(server.health_body())["speechGate"] is True
    monkeypatch.setenv("STT_SPEECH_GATE", "false")
    assert json.loads(server.health_body())["speechGate"] is False
    monkeypatch.delenv("STT_SPEECH_GATE")
    monkeypatch.setenv("STT_NOISE_SUPPRESSION", "off")  # the gate needs RNNoise's scores
    assert json.loads(server.health_body())["speechGate"] is False
