"""STAAD AI service: one server, one package per AI feature.

stt/  Sarvam speech-to-text relay. Sarvam's streaming STT WebSocket only accepts
      the API key as an HTTP *header*, and browsers cannot set headers on a
      WebSocket. So the browser connects here (no key), and the stt package opens
      the upstream Sarvam socket with the header and relays audio frames up and
      transcript messages back down. The key never reaches the client.

call_plan/  AI agent for the AI Notes popup. Reads a client's previous notes
      (uploaded file or pasted text) and recommends modules and a task list for
      the call, then marks tasks covered from the live transcript.

copilot/, report/  The AI insight ("Analyse") and the end-of-session report.
      Not for browsers: the backend calls them through internal.py (/internal),
      after its own auth, plan and consent checks, and saves the results.

openrouter.py and rag.py are shared: OpenRouter chat (OPENROUTER_API_KEY), and
Postgres + NVIDIA embeddings for searching module reports and study material.

Auth: the backend mints short-lived HMAC tokens bound to the session id and a
scope (none for stt, "call-plan", "internal"); each package verifies them with
the same STT_TOKEN_SECRET. This service needs no Firebase access; app data
reaches it only in the backend's requests.
"""

import env_unquote  # noqa: F401  first: strip quotes from env values before anything reads them

import asyncio
import json
import logging
import os
import platform
import shutil
import time
from http import HTTPStatus
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from websockets.asyncio.server import ServerConnection, serve

import call_plan
import internal
import openrouter
import rag
import stt

log = logging.getLogger("ai")
STARTED_AT = time.time()

# Largest WebSocket message accepted: a notes file (call_plan.MAX_FILE_BYTES) plus
# headroom. STT audio frames are far smaller.
MAX_MESSAGE_BYTES = call_plan.MAX_FILE_BYTES + 64 * 1024
access_log = logging.getLogger("ai.access")


def load_env_file(path):
    """Minimal .env loader. Variables already set in the environment win."""
    try:
        lines = Path(path).read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip().removeprefix("export ").strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        elif " #" in value:
            value = value.split(" #", 1)[0].rstrip()
        os.environ.setdefault(key, value)


def first_values(query_string):
    """Query params as {name: first value}, like URLSearchParams.get."""
    out = {}
    for k, v in parse_qsl(query_string, keep_blank_values=True):
        out.setdefault(k, v)
    return out


LOCAL_ORIGINS = ["http://localhost:3000", "http://127.0.0.1:3000"]


def allowed_origins(env=os.environ):
    # Comma-separated allow-list of the website's origins, e.g.
    # "https://app.staad.in". Unset = the local dev site only, never any origin:
    # a deployment that forgets it fails visibly instead of accepting every site.
    # None (no Origin header) is always allowed: the backend's calls to /internal
    # come from Node, which sends none. Only browsers send Origin, and anything
    # else can set it to whatever it likes, so the token is what protects us.
    origins = [o.strip() for o in env.get("ALLOWED_ORIGINS", "").split(",") if o.strip()]
    return [*(origins or LOCAL_ORIGINS), None]


class HandshakeFailureFilter(logging.Filter):
    """websockets logs a full traceback for every failed handshake. A request
    that was parsed is already in the access log; probes answered by
    ProbeAnsweringConnection and bare TCP checks (connect, send nothing, close)
    are dropped. For anything else that never parsed, keep a single line."""

    def filter(self, record):
        if record.getMessage() != "opening handshake failed" or not record.exc_info:
            return True
        ws = getattr(record, "websocket", None)  # set by websockets' LoggerAdapter
        if ws is not None and (ws.request is not None or getattr(ws, "probe_answered", False)
                               or not getattr(ws, "received_bytes", True)):
            return False
        exc = record.exc_info[1]
        record.msg, record.args, record.exc_info = "%s bad request (%s)", (client_ip(ws), type(exc).__name__), None
        record.levelno, record.levelname = logging.INFO, "INFO"
        record.name = access_log.name
        return True


def setup_logging():
    """Same line format as gunicorn's own log, so both read as one stream."""
    logging.basicConfig(level=logging.WARNING, format="[%(asctime)s] [%(process)d] [%(levelname)s] %(message)s",
                        datefmt="%Y-%m-%d %H:%M:%S %z")
    access_log.setLevel(logging.INFO)
    logging.getLogger("websockets.server").addFilter(HandshakeFailureFilter())


def client_ip(connection, request=None):
    # The last X-Forwarded-For entry is the one our own proxy added; earlier
    # ones come from the client and can be anything. Logging only.
    forwarded = request.headers.get("X-Forwarded-For") if request is not None else None
    if forwarded:
        return forwarded.split(",")[-1].strip()
    try:
        return connection.remote_address[0]
    except (AttributeError, IndexError, TypeError):
        return "-"


HEALTH_PATHS = ("/health", "/")

# Added to every plain HTTP response (health, server-stats, refusals). The
# WebSocket upgrade gets them too; browsers ignore them there.
SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
    "Cache-Control": "no-store",
}


# Database reachability for /health. Checked in the background (a TCP
# connect to each configured database's host, DB_CHECK_TIMEOUT seconds at
# most) and cached for DB_CHECK_TTL seconds, so /health itself never waits on
# the network and is never slow. Only a TCP connect, not a login or query:
# health probes come every 30 s, and a real query each time would keep a
# Neon database from ever suspending (billed compute).
DB_CHECK_TTL = 60
DB_CHECK_TIMEOUT = 2
_DATABASES = (("appDatabase", rag.APP_DB), ("hipaaDatabase", rag.HIPAA_DB))
_db_state = {"at": 0.0, "results": {}, "task": None}


def _db_targets(env=os.environ):
    targets = {}
    for label, var in _DATABASES:
        url = env.get(var)
        if not url:
            continue
        try:
            parts = urlsplit(url)
            targets[label] = (parts.hostname, parts.port or 5432)
        except ValueError:
            targets[label] = (None, None)
    return targets


async def _reachable(host, port):
    if not host:
        return "invalid url"
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), DB_CHECK_TIMEOUT)
    except (OSError, asyncio.TimeoutError):
        return "unreachable"
    writer.close()
    return "reachable"


async def check_databases(env=os.environ):
    targets = _db_targets(env)
    labels = list(targets)
    statuses = await asyncio.gather(*(_reachable(*targets[label]) for label in labels))
    _db_state["results"] = dict(zip(labels, statuses))
    _db_state["at"] = time.monotonic()
    return _db_state["results"]


def _refresh_db_state():
    """Starts a background check when the cached one is stale. Never blocks."""
    task = _db_state["task"]
    if (task and not task.done()) or time.monotonic() - _db_state["at"] < DB_CHECK_TTL:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return  # not inside the server (e.g. a test): report what's cached
    _db_state["task"] = loop.create_task(check_databases())


def database_status(env=os.environ):
    """{label: "reachable" | "unreachable" | "not configured" | "checking"}."""
    _refresh_db_state()
    configured = _db_targets(env)
    return {label: (_db_state["results"].get(label, "checking") if label in configured else "not configured")
            for label, _ in _DATABASES}


# Readiness for the admin System health page and container health checks.
# Booleans and statuses only, never key values. `ok` is false when the
# service can't serve anything (no STT_TOKEN_SECRET, so every connection is
# refused, unless the dev no-auth mode is on) or a configured database is
# unreachable. The HTTP status stays 200 either way: the backend's health
# page reads the per-feature fields and treats any non-2xx as "down".
def health_body(env=os.environ):
    auth = bool(env.get("STT_TOKEN_SECRET")) or stt.no_auth_allowed(env)
    databases = database_status(env)
    return json.dumps({
        "ok": auth and "unreachable" not in databases.values(),
        "authConfigured": bool(env.get("STT_TOKEN_SECRET")),
        "sarvamConfigured": bool(env.get("SARVAM_API_KEY")),
        "noiseSuppression": stt.denoise.is_active(env),
        "speechGate": stt.denoise.is_active(env) and stt.denoise.speech_gate_enabled(env),
        "assistantConfigured": openrouter.is_configured(env),
        "callPlanConfigured": call_plan.is_configured(env),
        "studyMaterialSearch": rag.is_configured(rag.HIPAA_DB, env) and rag.can_embed(env),
        "databases": databases,
    })


class ProbeAnsweringConnection(ServerConnection):
    """Answers plain HTTP requests that the WebSocket handshake can't parse.

    websockets only accepts `GET ... HTTP/1.1` and drops anything else without a
    reply. Hosting platforms probe with other requests (Render's port scanner and
    health checks), get nothing back, and decide no HTTP server is listening
    ("No open HTTP ports detected"). Those requests get a minimal response here:
    200 with the health status for / and /health, 400 otherwise.
    """

    received_bytes = False
    probe_answered = False
    _sniffed = False
    _head = b""

    def data_received(self, data):
        if self._sniffed:
            return super().data_received(data)
        self.received_bytes = True
        self._head += data
        line_end = self._head.find(b"\r\n")
        if line_end < 0 and len(self._head) < 8192:
            return  # wait for the whole request line
        self._sniffed = True
        head, self._head = self._head, b""
        parts = (head[:line_end] if line_end >= 0 else head).split(b" ")
        if len(parts) == 3 and parts[0] == b"GET" and parts[2] == b"HTTP/1.1":
            return super().data_received(head)
        self.probe_answered = True
        self.transport.write(probe_response(parts))
        self.transport.close()


def probe_response(parts):
    method = parts[0] if parts else b""
    path = urlsplit(parts[1].decode("latin-1")).path if len(parts) > 1 else ""
    if method in (b"GET", b"HEAD") and path in HEALTH_PATHS:
        status, body, ctype = "200 OK", health_body().encode(), "application/json"
    else:
        status, body, ctype = "400 Bad Request", b"Bad Request\n", "text/plain"
    extra = "".join(f"{k}: {v}\r\n" for k, v in SECURITY_HEADERS.items())
    headers = (f"HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {len(body)}\r\n"
               f"{extra}Connection: close\r\n\r\n")
    return headers.encode() + (b"" if method == b"HEAD" else body)


# CPU, memory and disk of this machine for the admin "Database & hosting" page.
# The backend asks with a 60-second token (sid and scope "server-stats") signed
# with STT_TOKEN_SECRET; same shape as backend-express/src/lib/admin/host-stats.ts.
STATS_PATH = "/server-stats"
STATS_SID = STATS_SCOPE = "server-stats"


def _read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except OSError:
        return None


def _kib_field(text, name):
    """A "Name:  1234 kB" line from /proc/meminfo or /proc/self/status, in bytes."""
    for line in (text or "").splitlines():
        if line.startswith(name + ":"):
            return int(line.split()[1]) * 1024
    return 0


def host_stats():
    meminfo = _read("/proc/meminfo")
    disk = shutil.disk_usage("/")
    current, limit = _read("/sys/fs/cgroup/memory.current"), _read("/sys/fs/cgroup/memory.max")
    uptime = _read("/proc/uptime")
    return {
        "platform": f"{platform.system()} {platform.release()}",
        "hosting": "server",
        "cpus": os.cpu_count() or 1,
        "load": [round(n, 2) for n in os.getloadavg()],
        "uptimeSec": round(float(uptime.split()[0])) if uptime else 0,
        # MemAvailable, like Node's os.freemem(): free memory plus reclaimable cache.
        "memory": {"total": _kib_field(meminfo, "MemTotal"), "free": _kib_field(meminfo, "MemAvailable")},
        "disk": {"total": disk.total, "free": disk.free},
        "container": {"used": int(current), "limit": None if limit is None or limit.strip() == "max" else int(limit)}
        if current else None,
        "process": {"runtime": f"Python {platform.python_version()}", "uptimeSec": round(time.time() - STARTED_AT),
                    "rss": _kib_field(_read("/proc/self/status"), "VmRSS")},
    }


def json_response(connection, status, body):
    response = connection.respond(status, body)
    del response.headers["Content-Type"]  # Headers is a multidict; replace, don't append
    response.headers["Content-Type"] = "application/json"
    return response


def process_request(connection, request):
    connection.started_at = time.monotonic()
    # Never log request.path: the query string carries the STT token.
    path = urlsplit(request.path).path
    if path in HEALTH_PATHS:
        return json_response(connection, HTTPStatus.OK, health_body())
    if path == STATS_PATH:
        query = first_values(urlsplit(request.path).query)
        secret = os.environ.get("STT_TOKEN_SECRET")
        if not secret or not stt.verify_stt_token(query.get("token"), STATS_SID, secret, scope=STATS_SCOPE):
            return connection.respond(HTTPStatus.FORBIDDEN, "Forbidden\n")
        return json_response(connection, HTTPStatus.OK, json.dumps(host_stats()))
    if path not in stt.STREAM_PATHS and path not in call_plan.PATHS and path not in internal.PATHS:
        return connection.respond(HTTPStatus.FORBIDDEN, "Forbidden\n")
    return None  # continue with the WebSocket handshake


def process_response(connection, request, response):
    # One line per HTTP request, path only (the query string carries the STT token).
    path = urlsplit(request.path).path if request else "?"
    ms = (time.monotonic() - getattr(connection, "started_at", time.monotonic())) * 1000
    is_ws = request is not None and request.headers.get("Upgrade", "").lower() == "websocket"
    agent = request.headers.get("User-Agent", "-") if request else "-"
    access_log.info('%s "%s %s" %s %.0fms "%s"', client_ip(connection, request), "WS" if is_ws else "GET",
                    path, response.status_code, ms, agent)
    for key, value in SECURITY_HEADERS.items():
        if key not in response.headers:
            response.headers[key] = value
    return None


async def handler(ws):
    path = urlsplit(ws.request.path).path
    query = first_values(urlsplit(ws.request.path).query)
    try:
        if path in call_plan.PATHS:
            await call_plan.handle_connection(ws, query)
        elif path in internal.PATHS:
            await internal.handle_connection(ws, query)
        else:
            await stt.handle_proxy_connection(ws, query)
    finally:
        secs = time.monotonic() - getattr(ws, "started_at", time.monotonic())
        reason = f" {ws.close_reason}" if ws.close_reason else ""
        access_log.info('%s "WS %s" closed %s%s after %.1fs', client_ip(ws, ws.request), path, ws.close_code,
                        reason, secs)


def make_server(port=None, host=None, sock=None):
    """Returns the websockets server (use with `async with`). host=None = all interfaces.
    Pass `sock` instead of port/host to serve on an already-bound socket (gunicorn)."""
    return serve(handler, host, port, sock=sock, process_request=process_request,
                 process_response=process_response, origins=allowed_origins(), max_size=MAX_MESSAGE_BYTES,
                 create_connection=ProbeAnsweringConnection)


def warn_if_misconfigured():
    if not os.environ.get("STT_TOKEN_SECRET") and not stt.no_auth_allowed():
        log.warning("[ai] STT_TOKEN_SECRET is not set - every STT, call-plan and internal connection will be refused.")
    if not os.environ.get("ALLOWED_ORIGINS"):
        log.warning("[ai] ALLOWED_ORIGINS is not set - browsers may connect only from %s.", ", ".join(LOCAL_ORIGINS))
    if stt.denoise.is_enabled() and not stt.denoise.is_active():
        log.warning("[ai] RNNoise could not be loaded - STT audio is sent to Sarvam without noise suppression.")
    if not call_plan.is_configured():
        log.warning("[ai] OPENROUTER_API_KEY is not set - the call-plan agent, AI insights and reports are off.")


async def main():
    port = int(os.environ.get("PORT") or "4100")
    warn_if_misconfigured()
    stt.denoise.warm_up()  # start the RNNoise worker processes now, not on the first call
    async with make_server(port) as server:
        print(f"> AI service ready on http://localhost:{port} (STT WebSocket at /sarvam-stream, "
              f"call-plan agent at /call-plan)", flush=True)
        await server.serve_forever()


if __name__ == "__main__":
    load_env_file(Path(__file__).with_name(".env"))
    setup_logging()
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
