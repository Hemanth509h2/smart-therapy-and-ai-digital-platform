"""OpenRouter chat calls, shared by every AI feature in this service.

One OpenRouter account (OPENROUTER_API_KEY), one model setting per feature:
  copilot   live AI insights + safety scan   OPENROUTER_COPILOT_MODEL
  report    end-of-session report            OPENROUTER_MODEL
  agent     call-plan agent                  OPENROUTER_AGENT_MODEL, then OPENROUTER_COPILOT_MODEL
Each falls back to DEFAULT_MODEL.

Prompts ask for "JSON only" instead of forcing JSON mode, which some models
mangle, and replies are parsed tolerantly with extract_json.

Resilience (all settable in ai/.env):
  OPENROUTER_TIMEOUT_SECONDS        one HTTP call (default 60)
  OPENROUTER_RETRIES                extra tries of the same model after a 429,
                                    a 5xx, a timeout or a network error, with
                                    exponential backoff (default 2)
  OPENROUTER_FALLBACK_MODELS        comma-separated models tried in order when
                                    the feature's model fails: right away on a
                                    404 (e.g. "No endpoints found", as the free
                                    nemotron-3-super endpoint started doing) or
                                    other non-retryable answer, else once its
                                    retries are used up. Empty = no fallback.
  OPENROUTER_TOTAL_TIMEOUT_SECONDS  cap on one chat() including retries and
                                    fallbacks (default 150)
  OPENROUTER_REASONING_EFFORT       sent as reasoning.effort (e.g. "low") when
                                    set. Reasoning models otherwise can spend
                                    the whole max_tokens thinking and reply
                                    with no text (paid meta/muse-ember-1.1 does
                                    without it). Unset = model's default.
Bad credentials (401/403) fail at once: another model won't help. An empty
reply moves on to the next model (an empty insight or safety verdict would
otherwise read as "Analysis failed" and a false "watch" flag).
"""

import asyncio
import json
import logging
import os
import random
import time
import urllib.error
import urllib.request

log = logging.getLogger("openrouter")

OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"
# Paid by default (2026-12-07): OpenRouter's ":free" endpoints answer 404 "No
# endpoints found matching your data policy" unless the account allows free
# model providers to train on prompts, which therapy session data must not
# allow. nemotron-3-super answers in ~3s; the paid nemotron-3-ultra-550b-a55b
# is slower (~30s) and makes a good OPENROUTER_FALLBACK_MODELS entry.
DEFAULT_MODEL = "nvidia/nemotron-3-super-120b-a12b"
DEFAULT_TIMEOUT_SECONDS = 60
DEFAULT_RETRIES = 2
DEFAULT_TOTAL_TIMEOUT_SECONDS = 150
BACKOFF_BASE_SECONDS = 1.0
BACKOFF_MAX_SECONDS = 10.0
# Statuses worth trying again on the same model.
RETRYABLE_STATUSES = {408, 425, 429, 500, 502, 503, 504}
# Statuses no other model can fix.
FATAL_STATUSES = {401, 403}

# max_tokens per feature. The copilot models reason before they answer and the
# reasoning counts against max_tokens: measured 2026-12-16 with the real
# prompts, nemotron-3-super spent 400-850 reasoning tokens on an insight and
# 175-230 on a safety scan, so 1024 / 256 cut replies off (an empty insight =
# "Analysis failed"; a cut-off safety verdict = a false "watch" flag that
# emails admins). These are ceilings: only tokens generated are billed, and
# OPENROUTER_TIMEOUT_SECONDS still bounds each call. Insight + safety run
# while the backend waits (SYNC_TIMEOUT_MS = 50s in backend-express
# ai-service.ts), at ~100 tokens/s on nemotron, so keep those two near 2x
# the largest reply seen (~1050 tokens), not higher.
INSIGHT_MAX_TOKENS = 2048
SAFETY_MAX_TOKENS = 1024
AGENT_MAX_TOKENS = 4096
REPORT_MAX_TOKENS = 6000

# Backward-compatible name for the per-call timeout's default.
TIMEOUT_SECONDS = DEFAULT_TIMEOUT_SECONDS


class LLMError(RuntimeError):
    """An OpenRouter call failed. `status` is the HTTP status when there was
    one; `retryable` says whether trying the same model again may help."""

    def __init__(self, message, status=None, retryable=False, retry_after=None):
        super().__init__(message)
        self.status = status
        self.retryable = retryable
        self.retry_after = retry_after


def is_configured(env=os.environ):
    return bool(env.get("OPENROUTER_API_KEY"))


def copilot_model(env=os.environ):
    return env.get("OPENROUTER_COPILOT_MODEL") or DEFAULT_MODEL


def report_model(env=os.environ):
    return env.get("OPENROUTER_MODEL") or DEFAULT_MODEL


def agent_model(env=os.environ):
    return env.get("OPENROUTER_AGENT_MODEL") or env.get("OPENROUTER_COPILOT_MODEL") or DEFAULT_MODEL


def _number(env, name, default, minimum):
    try:
        value = float(env.get(name) or default)
    except ValueError:
        return default
    return max(minimum, value)


def timeout_seconds(env=os.environ):
    return _number(env, "OPENROUTER_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS, 1)


def retries(env=os.environ):
    return int(_number(env, "OPENROUTER_RETRIES", DEFAULT_RETRIES, 0))


def total_timeout_seconds(env=os.environ):
    return _number(env, "OPENROUTER_TOTAL_TIMEOUT_SECONDS", DEFAULT_TOTAL_TIMEOUT_SECONDS, 1)


def reasoning_effort(env=os.environ):
    return (env.get("OPENROUTER_REASONING_EFFORT") or "").strip().lower() or None


def fallback_models(env=os.environ):
    return [m.strip() for m in (env.get("OPENROUTER_FALLBACK_MODELS") or "").split(",") if m.strip()]


def models_to_try(model, env=os.environ):
    """The feature's model, then the fallbacks, without repeats. When a
    ":free" model is configured, the paid DEFAULT_MODEL comes last: OpenRouter
    refuses free models (404 "No endpoints found matching your data policy")
    on an account that doesn't let providers train on prompts, and a server
    still set to a free model would otherwise fail every AI call."""
    seen, out = set(), []
    for m in [model, *fallback_models(env)]:
        if m and m not in seen:
            seen.add(m)
            out.append(m)
    if any(m.endswith(":free") for m in out) and DEFAULT_MODEL not in seen:
        out.append(DEFAULT_MODEL)
    return out


def _retry_after(e):
    try:
        value = float(e.headers.get("Retry-After"))
    except (TypeError, ValueError, AttributeError):
        return None
    return max(0.0, value)


def _post(messages, model, max_tokens, temperature, env, timeout=None):
    payload = {
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        # Session content is health data: only route to providers that don't
        # store prompts or train on them. Requests that no such provider can
        # serve fail with a 404 instead of falling back to one that does.
        "provider": {"data_collection": "deny"},
    }
    effort = reasoning_effort(env)
    if effort:
        payload["reasoning"] = {"effort": effort}
    body = json.dumps(payload).encode()
    req = urllib.request.Request(OPENROUTER_URL, data=body, method="POST", headers={
        "Authorization": f"Bearer {env.get('OPENROUTER_API_KEY', '')}",
        "Content-Type": "application/json",
        "HTTP-Referer": env.get("OPENROUTER_SITE_URL") or "https://staad.therapy",
        "X-Title": "STAAD Therapy",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout or timeout_seconds(env)) as res:
            data = json.loads(res.read())
    except urllib.error.HTTPError as e:
        raise LLMError(f"OpenRouter returned {e.code} for model {model}: {_error_message(e)}",
                       status=e.code, retryable=e.code in RETRYABLE_STATUSES or e.code >= 500,
                       retry_after=_retry_after(e)) from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise LLMError(f"OpenRouter request failed: {type(e).__name__}", retryable=True) from e
    except ValueError as e:  # not JSON: usually a proxy error page
        raise LLMError(f"OpenRouter request failed: {type(e).__name__}", retryable=True) from e
    try:
        choice = data["choices"][0]
        message = choice["message"]
        content = message["content"] or ""
    except (KeyError, IndexError, TypeError) as e:
        # A 200 carrying an upstream provider error instead of choices: transient.
        raise LLMError("OpenRouter reply had no message", retryable=True) from e
    if not content.strip():
        # Usually the model spent max_tokens reasoning; the same call would do
        # it again, so move on to the next model rather than retry. The details
        # (finish reason, whether reasoning text came back, max_tokens, effort,
        # provider) say which; none of them is session content.
        raise LLMError(
            f"OpenRouter returned an empty reply for model {model} "
            f"(finish_reason={choice.get('finish_reason')}, "
            f"reasoning={'yes' if message.get('reasoning') else 'no'}, "
            f"max_tokens={max_tokens}, effort={effort or 'unset'}, "
            f"provider={data.get('provider') or '?'})",
            retryable=False)
    return content


def _error_message(e):
    """OpenRouter's own reason, e.g. a 404 "No endpoints found matching your data
    policy" for free models when the account blocks them. Never includes the prompt."""
    try:
        body = json.loads(e.read())
        return str(body["error"]["message"])[:300]
    except Exception:
        return "no details"


def _backoff(attempt, retry_after=None):
    if retry_after is not None:
        return min(retry_after, BACKOFF_MAX_SECONDS)
    delay = min(BACKOFF_BASE_SECONDS * (2 ** attempt), BACKOFF_MAX_SECONDS)
    return delay * (0.5 + random.random() / 2)  # jitter, so parallel callers spread out


async def chat(messages, model, max_tokens=1500, temperature=0.2, env=os.environ, post=None):
    """Returns the model's reply text, trying `model` and then
    OPENROUTER_FALLBACK_MODELS as described at the top of this file. Runs the
    blocking HTTP calls off the event loop. Raises the last LLMError when
    every model failed. Logs model names and statuses only, never content."""
    post = post or _post
    deadline = time.monotonic() + total_timeout_seconds(env)
    per_call = timeout_seconds(env)
    tries_per_model = retries(env) + 1
    last = None
    candidates = models_to_try(model, env)
    for index, current in enumerate(candidates):
        for attempt in range(tries_per_model):
            remaining = deadline - time.monotonic()
            if remaining <= 1:
                raise last or LLMError("OpenRouter request failed: overall time limit reached", retryable=True)
            try:
                return await asyncio.to_thread(post, messages, current, max_tokens, temperature, env,
                                               min(per_call, remaining))
            except LLMError as e:
                last = e
                if e.status in FATAL_STATUSES:
                    raise
                if not e.retryable or attempt == tries_per_model - 1:
                    break  # on to the next model
                delay = _backoff(attempt, e.retry_after)
                log.warning("[openrouter] %s failed (%s); retrying in %.1fs", current, e.status or "network", delay)
                if deadline - time.monotonic() <= delay + 1:
                    break
                await asyncio.sleep(delay)
        if index + 1 < len(candidates):
            # str(last) carries OpenRouter's own reason (e.g. which 404), never the prompt.
            log.warning("[openrouter] %s failed (%s); falling back to %s: %s", current,
                        getattr(last, "status", None) or "network", candidates[index + 1], last)
    raise last or LLMError("OpenRouter request failed")


def extract_json(raw):
    """Parses the outermost {...} in a model reply, ignoring code fences and prose.
    Returns None when there is no valid object."""
    if not raw:
        return None
    text = raw.strip()
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        value = json.loads(text[start:end + 1])
    except ValueError:
        return None
    return value if isinstance(value, dict) else None
