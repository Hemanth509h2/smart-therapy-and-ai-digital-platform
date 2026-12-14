"""RNNoise noise suppression for the audio sent to Sarvam.

The browser streams 16 kHz mono PCM (pcm_s16le). RNNoise only works on 48 kHz
audio in 480-sample (10 ms) frames, so each stream is converted
16 kHz -> 48 kHz -> RNNoise -> 16 kHz. The resampling filters and RNNoise keep
their state between messages, so chunk boundaries don't click; the price is
about 22 ms of extra delay (measured), plus the processing time of each message.

The RNNoise C library comes from the `pyrnnoise` wheel, which bundles a
prebuilt copy for Windows, Linux and macOS. It is installed without its extras
(see requirements-rnnoise.txt) and loaded here directly with ctypes, so its
file-processing helpers and their dependencies are never imported.

RNNoise costs about 1.5 ms of CPU per 10 ms of audio while someone is talking
(almost nothing in silence), ~40 ms per 256 ms browser message. That runs in a
pool of worker processes (STT_DENOISE_WORKERS, default: CPUs up to 8, within the
container's CPU and memory limits; see worker_count), not
on the server's event loop and not in threads: the per-frame Python work holds
the GIL, which stalled every connection when tried with threads. Each stream
stays on one worker, so its audio is processed in order.

Speech gate. RNNoise also scores each frame for speech (0..1). Between words
and while nobody talks, the noise RNNoise leaves behind (keyboard clicks, a
fan's hiss, a TV) is quiet but not silent, and Sarvam's sensitive voice
detection (high_vad_sensitivity) turns it into phantom lines. So frames
without speech are turned down a further GATE_FLOOR_DB, and back up the moment
speech starts. It looks GATE_LOOKAHEAD frames (20 ms) ahead so the first
syllable is never cut, and holds open for GATE_HOLD_FRAMES (250 ms) so pauses
inside a sentence are kept as they are. Off with STT_SPEECH_GATE=false.

Noise suppression is on unless STT_NOISE_SUPPRESSION is false/0/off/no. If the
library is missing, a worker fails, or a stream falls behind (see proxy.py),
audio passes through unchanged: transcription must never break because of it.
"""

import asyncio
import base64
import ctypes
import importlib.util
import itertools
import json
import logging
import math
import multiprocessing
import os
import platform
import threading
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool

import numpy as np

log = logging.getLogger("stt-denoise")

RNNOISE_RATE = 48000
FRAME_SIZE = 480  # RNNoise frame: 10 ms at 48 kHz
STREAM_RATE = 16000
RATIO = RNNOISE_RATE // STREAM_RATE  # 3
OFF_VALUES = {"false", "0", "off", "no"}

# Speech gate (see the module docstring).
GATE_OPEN_VAD = 0.5  # RNNoise speech probability that opens the gate
GATE_LOOKAHEAD = 2  # frames (10 ms each) of look-ahead; adds 20 ms of delay
GATE_HOLD_FRAMES = 25  # stays open 250 ms after the last speech frame
GATE_FLOOR_DB = -20.0  # extra attenuation of non-speech frames
GATE_RELEASE_FRAMES = 5  # closes over 50 ms; opens within one frame

_LIB_NAMES = {"Windows": "rnnoise.dll", "Linux": "librnnoise.so", "Darwin": "librnnoise.dylib"}
_lib = None
_lib_error = None


def _load_library():
    """Loads the RNNoise library bundled in the pyrnnoise wheel, once."""
    global _lib, _lib_error
    if _lib is not None or _lib_error is not None:
        return _lib
    try:
        # find_spec locates the package without running its __init__ (which
        # imports pyrnnoise's optional file-processing dependencies).
        spec = importlib.util.find_spec("pyrnnoise")
        if spec is None or not spec.submodule_search_locations:
            raise OSError("pyrnnoise is not installed")
        name = _LIB_NAMES.get(platform.system())
        if name is None:
            raise OSError(f"unsupported OS {platform.system()}")
        lib = ctypes.CDLL(os.path.join(spec.submodule_search_locations[0], name))
        lib.rnnoise_create.argtypes = [ctypes.c_void_p]
        lib.rnnoise_create.restype = ctypes.c_void_p
        lib.rnnoise_destroy.argtypes = [ctypes.c_void_p]
        lib.rnnoise_destroy.restype = None
        lib.rnnoise_get_frame_size.argtypes = []
        lib.rnnoise_get_frame_size.restype = ctypes.c_int
        lib.rnnoise_process_frame.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(ctypes.c_float), ctypes.POINTER(ctypes.c_float),
        ]
        lib.rnnoise_process_frame.restype = ctypes.c_float
        if lib.rnnoise_get_frame_size() != FRAME_SIZE:
            raise OSError("unexpected RNNoise frame size")
        _lib = lib
    except OSError as e:
        _lib_error = str(e)
        log.warning("[stt-denoise] RNNoise unavailable, audio passes through unchanged: %s", _lib_error)
    return _lib


def is_enabled(env=os.environ):
    return env.get("STT_NOISE_SUPPRESSION", "").strip().lower() not in OFF_VALUES


def is_active(env=os.environ):
    """True when audio is actually being denoised (enabled and library loaded)."""
    return is_enabled(env) and _load_library() is not None


def _lowpass_taps(num_taps=97, cutoff_hz=7600.0, rate=RNNOISE_RATE, beta=8.0):
    """Linear-phase windowed-sinc low-pass at 48 kHz, just under the 8 kHz
    Nyquist limit of the 16 kHz stream. Used for both directions."""
    n = np.arange(num_taps) - (num_taps - 1) / 2
    fc = cutoff_hz / rate
    taps = 2 * fc * np.sinc(2 * fc * n) * np.kaiser(num_taps, beta)
    return (taps / taps.sum()).astype(np.float64)


_TAPS = _lowpass_taps()


class _StreamingFir:
    """FIR filter that keeps its tail between calls, so a stream can be filtered
    in pieces with the same result as filtering it all at once."""

    def __init__(self, taps):
        self.taps = taps
        self.history = np.zeros(len(taps) - 1)

    def __call__(self, x):
        buf = np.concatenate([self.history, x])
        self.history = buf[len(buf) - len(self.history):]
        return np.convolve(buf, self.taps, mode="valid")


def speech_gate_enabled(env=os.environ):
    return env.get("STT_SPEECH_GATE", "").strip().lower() not in OFF_VALUES


class SpeechGate:
    """Turns non-speech frames down, given RNNoise's speech probability for each.
    Streaming: frames go in as RNNoise produces them and come out GATE_LOOKAHEAD
    frames later, so the decision for a frame can see the frames after it.
    Gain changes are ramped across a frame so they never click."""

    def __init__(self, floor_db=GATE_FLOOR_DB):
        self.floor = 10 ** (floor_db / 20)
        self.gain = self.floor  # closed until the first speech
        self.hold = 0
        self._frames = []  # (samples, vad) waiting for their look-ahead
        self._step = (1 - self.floor) / GATE_RELEASE_FRAMES

    def process(self, frames, vads):
        """frames: (n, FRAME_SIZE) float array; vads: n probabilities.
        Returns the frames that are ready, gated, as one flat float array."""
        self._frames.extend(zip(frames, vads))
        out = []
        while len(self._frames) > GATE_LOOKAHEAD:
            samples, _ = self._frames[0]
            ahead = max(v for _, v in self._frames[:GATE_LOOKAHEAD + 1])
            self._frames.pop(0)
            self.hold = GATE_HOLD_FRAMES if ahead >= GATE_OPEN_VAD else max(0, self.hold - 1)
            target = 1.0 if self.hold > 0 else self.floor
            new_gain = target if target >= self.gain else max(target, self.gain - self._step)
            ramp = np.linspace(self.gain, new_gain, FRAME_SIZE, endpoint=False) if new_gain != self.gain else self.gain
            out.append(samples * ramp)
            self.gain = new_gain
        return np.concatenate(out) if out else np.zeros(0)


class StreamDenoiser:
    """Denoises one 16 kHz pcm_s16le stream; one per connection. Calls must come
    in stream order, but may run on any thread: a lock keeps close() from
    freeing the RNNoise state while a frame is being processed."""

    def __init__(self, gate=None):
        lib = _load_library()
        if lib is None:
            raise OSError("RNNoise unavailable")
        self._lib = lib
        self._lock = threading.Lock()
        self._state = lib.rnnoise_create(None)
        if not self._state:
            raise OSError("rnnoise_create failed")
        self._up = _StreamingFir(_TAPS * RATIO)  # gain 3 makes up for the inserted zeros
        self._down = _StreamingFir(_TAPS)
        self._pending = np.zeros(0, dtype=np.float32)  # 48 kHz samples waiting for a full frame
        self._odd_byte = b""
        self.samples_in = 0  # 16 kHz samples received so far
        if gate is None:
            gate = speech_gate_enabled()
        self._gate = SpeechGate() if gate else None

    def process(self, pcm):
        """16 kHz pcm_s16le bytes in, denoised 16 kHz pcm_s16le bytes out. Output
        trails input by up to one frame, so its length can differ per call."""
        with self._lock:
            if self._state is None:
                raise RuntimeError("denoiser is closed")
            return self._process(pcm)

    def _process(self, pcm):
        pcm = self._odd_byte + pcm
        self._odd_byte = pcm[len(pcm) - len(pcm) % 2:]
        x = np.frombuffer(pcm[:len(pcm) - len(self._odd_byte)], dtype="<i2").astype(np.float64)
        self.samples_in += x.size
        if x.size == 0:
            return b""

        upsampled = np.zeros(x.size * RATIO)
        upsampled[::RATIO] = x
        audio48 = np.concatenate([self._pending, self._up(upsampled).astype(np.float32)])

        n_frames = audio48.size // FRAME_SIZE
        self._pending = audio48[n_frames * FRAME_SIZE:].copy()
        if n_frames == 0:
            return b""
        # RNNoise works in place on float samples in int16 range, frame by frame.
        frames = np.ascontiguousarray(audio48[:n_frames * FRAME_SIZE], dtype=np.float32)
        vads = []
        for i in range(n_frames):
            ptr = frames[i * FRAME_SIZE:(i + 1) * FRAME_SIZE].ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            vads.append(self._lib.rnnoise_process_frame(self._state, ptr, ptr))

        audio = frames.astype(np.float64)
        if self._gate is not None:
            audio = self._gate.process(audio.reshape(n_frames, FRAME_SIZE), vads)
            if audio.size == 0:
                return b""
        # Frames are a multiple of 3 samples long, so decimating each batch on
        # its own keeps the same phase as decimating the whole stream.
        out = self._down(audio)[::RATIO]
        return np.clip(np.rint(out), -32768, 32767).astype("<i2").tobytes()

    def close(self):
        # Waits for a frame batch already in progress (at most a few tens of ms).
        with self._lock:
            if self._state is not None:
                self._lib.rnnoise_destroy(self._state)
                self._state = None

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass


def denoiser_for(query, env=os.environ):
    """A RemoteDenoiser for this connection, or None to pass audio through.

    Only the format the browser sends is denoised (16 kHz pcm_s16le); anything
    else is left alone rather than risk corrupting it."""
    if not is_active(env):
        return None
    if query.get("input_audio_codec") != "pcm_s16le" or query.get("sample_rate") != str(STREAM_RATE):
        return None
    try:
        return RemoteDenoiser()
    except Exception as e:
        log.error("[stt-denoise] could not assign a worker, sending original audio: %s", type(e).__name__)
        return None


def max_delay_seconds(env=os.environ):
    """How far a stream may fall behind real time before it is switched back to
    the original audio (server too busy). STT_DENOISE_MAX_DELAY_MS, default 1000."""
    try:
        ms = float(env.get("STT_DENOISE_MAX_DELAY_MS") or 1000)
    except ValueError:
        ms = 1000
    return ms / 1000


def denoise_message(text, denoiser):
    """Returns the message with its audio denoised, the message unchanged if it
    carries no audio, or None if there is no audio to send yet.

    Browser messages look like {"audio": {"data": <base64 pcm>, "sample_rate":
    "16000", "encoding": "audio/wav"}} (frontend/src/lib/stt/sarvam.ts)."""
    try:
        msg = json.loads(text)
    except ValueError:
        return text
    audio = msg.get("audio") if isinstance(msg, dict) else None
    if not isinstance(audio, dict) or not isinstance(audio.get("data"), str):
        return text
    cleaned = denoiser.process(base64.b64decode(audio["data"], validate=True))
    if not cleaned:
        return None
    audio["data"] = base64.b64encode(cleaned).decode("ascii")
    return json.dumps(msg, separators=(",", ":"))  # compact, like the browser's JSON.stringify


# --- worker processes ---------------------------------------------------------
# These run inside the pool's processes. Each holds the StreamDenoisers of the
# streams assigned to it, keyed by stream id.

_streams = {}


def _worker_init():
    _lower_priority()
    if _load_library() is None:
        raise OSError("RNNoise unavailable in worker")


def _lower_priority():
    """Workers yield the CPU to the server process, so a busy machine slows
    denoising (and, past the limit, switches streams to original audio) instead
    of stalling every connection's event loop."""
    try:
        if hasattr(os, "nice"):
            os.nice(5)
        elif platform.system() == "Windows":
            below_normal = 0x4000  # BELOW_NORMAL_PRIORITY_CLASS
            kernel32 = ctypes.windll.kernel32
            kernel32.SetPriorityClass(kernel32.GetCurrentProcess(), below_normal)
    except Exception:
        pass  # best effort; denoising works either way


def _worker_ping():
    return os.getpid()


def _worker_denoise(key, text):
    d = _streams.get(key)
    if d is None:
        d = _streams[key] = StreamDenoiser()
    before = d.samples_in
    return denoise_message(text, d), (d.samples_in - before) / STREAM_RATE


def _worker_close(key):
    d = _streams.pop(key, None)
    if d is not None:
        d.close()


# --- server side ----------------------------------------------------------------

MAX_WORKERS = 8
# Memory budget for the default worker count. Each worker holds about 32 MB of
# its own (measured: Python + numpy + RNNoise); 40 MB leaves a margin. The rest
# of the service (gunicorn master and worker, open connections) is kept
# SERVER_RESERVE_MB clear of it.
WORKER_MB = 40
SERVER_RESERVE_MB = 192


def _read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def _cgroup_cpus(read=_read):
    """CPUs the container may use (a quota like `--cpus 1.5`), or None."""
    v2 = read("/sys/fs/cgroup/cpu.max")  # "max 100000" or "150000 100000"
    if v2:
        quota, _, period = v2.partition(" ")
        if quota != "max" and period:
            return int(quota) / int(period)
        return None
    quota = read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")  # -1 when unlimited
    period = read("/sys/fs/cgroup/cpu/cpu.cfs_period_us")
    if quota and period and int(quota) > 0:
        return int(quota) / int(period)
    return None


def _cgroup_memory_mb(read=_read):
    """The container's memory limit in MB (e.g. docker-compose mem_limit), or None."""
    raw = read("/sys/fs/cgroup/memory.max") or read("/sys/fs/cgroup/memory/memory.limit_in_bytes")
    if not raw or raw == "max":
        return None
    limit = int(raw) / 2 ** 20
    return None if limit > 2 ** 40 else limit  # cgroup v1 reports "no limit" as a huge number


def _usable_cpus():
    try:
        return len(os.sched_getaffinity(0))  # Linux: CPUs this process may run on
    except AttributeError:
        return os.cpu_count() or 1


def worker_count(env=os.environ, read=_read, usable_cpus=_usable_cpus):
    """STT_DENOISE_WORKERS if set. Otherwise one per CPU the container may use,
    up to 8, and no more than its memory limit has room for. os.cpu_count()
    alone counts the host's CPUs inside a container, and 8 workers need ~290 MB,
    more than a small container has (docker-compose gives this one 384 MB):
    it would be killed for running out of memory."""
    try:
        n = int(env.get("STT_DENOISE_WORKERS") or 0)
    except ValueError:
        n = 0
    if n > 0:
        return n
    cpus = usable_cpus()
    quota = _cgroup_cpus(read)
    if quota is not None:
        cpus = min(cpus, math.ceil(quota))
    n = min(cpus, MAX_WORKERS)
    memory = _cgroup_memory_mb(read)
    if memory is not None:
        n = min(n, int((memory - SERVER_RESERVE_MB) // WORKER_MB))
    return max(n, 1)


class _Pool:
    """One single-process executor per worker: everything sent to an executor
    runs in order, which keeps each stream's audio in order. New streams go to
    the least busy worker. A worker that dies is replaced on next use."""

    def __init__(self, size):
        # spawn, not fork: forking a process that runs an event loop and threads
        # (gunicorn workers do) can deadlock the child.
        self._ctx = multiprocessing.get_context("spawn")
        self._executors = [None] * size
        self._streams = [0] * size
        self._lock = threading.Lock()

    def executor(self, slot):
        with self._lock:
            ex = self._executors[slot]
            if ex is None:
                ex = self._executors[slot] = ProcessPoolExecutor(
                    max_workers=1, mp_context=self._ctx, initializer=_worker_init)
            return ex

    def assign(self):
        with self._lock:
            slot = min(range(len(self._streams)), key=self._streams.__getitem__)
            self._streams[slot] += 1
            return slot

    def release(self, slot):
        with self._lock:
            self._streams[slot] -= 1

    def replace_broken(self, slot, ex):
        with self._lock:
            if self._executors[slot] is ex:
                self._executors[slot] = None
        ex.shutdown(wait=False, cancel_futures=True)

    def warm_up(self):
        """Starts every worker now (each takes about a second to start) so the
        first streams don't wait for it."""
        for slot in range(len(self._executors)):
            try:
                self.executor(slot).submit(_worker_ping)
            except Exception as e:
                log.warning("[stt-denoise] could not start worker %s: %s", slot, type(e).__name__)


_pool = None
_pool_lock = threading.Lock()
_keys = itertools.count(1)


def _get_pool():
    global _pool
    with _pool_lock:
        if _pool is None:
            _pool = _Pool(worker_count())
            log.info("[stt-denoise] RNNoise on, %d worker process(es)", len(_pool._executors))
        return _pool


def warm_up(env=os.environ):
    """Call once per server process at startup (after any fork)."""
    if is_active(env):
        _get_pool().warm_up()


class RemoteDenoiser:
    """One connection's denoiser, living in a worker process."""

    def __init__(self):
        self._pool = _get_pool()
        self._slot = self._pool.assign()
        self._executor = self._pool.executor(self._slot)
        self._key = next(_keys)
        self._closed = False

    async def denoise_message(self, text):
        """Returns (message, audio_seconds). The message follows denoise_message():
        audio denoised, unchanged if it carries no audio, or None if nothing to
        send yet. audio_seconds is how much audio the message carried."""
        try:
            return await asyncio.get_running_loop().run_in_executor(
                self._executor, _worker_denoise, self._key, text)
        except BrokenProcessPool:
            self._pool.replace_broken(self._slot, self._executor)
            raise

    def close(self):
        """Frees the worker-side state (queued after any audio still in flight)."""
        if self._closed:
            return
        self._closed = True
        self._pool.release(self._slot)
        try:
            self._executor.submit(_worker_close, self._key)
        except Exception:
            pass  # worker gone or shutting down: its state went with it
