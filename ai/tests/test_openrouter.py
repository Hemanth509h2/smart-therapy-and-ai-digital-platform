"""OpenRouter retry/fallback policy and the /health body (no network)."""

import asyncio
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import openrouter  # noqa: E402
import server  # noqa: E402

ENV = {"OPENROUTER_API_KEY": "k", "OPENROUTER_RETRIES": "2"}


@pytest.fixture(autouse=True)
def no_sleep(monkeypatch):
    async def instant(_delay):
        return None
    monkeypatch.setattr(openrouter.asyncio, "sleep", instant)


def fake_post(script):
    """Each call pops the next outcome: a string reply or an LLMError."""
    calls = []

    def post(messages, model, max_tokens, temperature, env, timeout):
        calls.append((model, timeout))
        outcome = script.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome
    return post, calls


def run(post, env, model="m1"):
    return asyncio.run(openrouter.chat([{"role": "user", "content": "x"}], model, env=env, post=post))


def test_retries_429_then_succeeds():
    post, calls = fake_post([openrouter.LLMError("busy", status=429, retryable=True), "ok"])
    assert run(post, ENV) == "ok"
    assert [m for m, _ in calls] == ["m1", "m1"]


def test_404_falls_back_without_retrying():
    env = {**ENV, "OPENROUTER_FALLBACK_MODELS": "m2, m3"}
    post, calls = fake_post([openrouter.LLMError("no endpoints", status=404), "from m2"])
    assert run(post, env) == "from m2"
    assert [m for m, _ in calls] == ["m1", "m2"]


def test_empty_reply_error_says_why_without_content(monkeypatch):
    def urlopen(req, timeout=None):
        return FakeResponse({"provider": "P", "choices": [{"finish_reason": "length",
                             "message": {"content": "", "reasoning": "private thoughts"}}]})
    monkeypatch.setattr(openrouter.urllib.request, "urlopen", urlopen)
    with pytest.raises(openrouter.LLMError) as e:
        openrouter._post([{"role": "user", "content": "x"}], "m1", 64, 0.2, {"OPENROUTER_REASONING_EFFORT": "low"})
    message = str(e.value)
    for part in ("finish_reason=length", "reasoning=yes", "max_tokens=64", "effort=low", "provider=P"):
        assert part in message
    assert "private thoughts" not in message


def test_falls_back_after_retries_are_used_up():
    env = {**ENV, "OPENROUTER_FALLBACK_MODELS": "m2"}
    err = openrouter.LLMError("down", status=503, retryable=True)
    post, calls = fake_post([err, err, err, "from m2"])
    assert run(post, env) == "from m2"
    assert [m for m, _ in calls] == ["m1", "m1", "m1", "m2"]


def test_bad_key_fails_at_once():
    env = {**ENV, "OPENROUTER_FALLBACK_MODELS": "m2"}
    post, calls = fake_post([openrouter.LLMError("unauthorized", status=401)])
    with pytest.raises(openrouter.LLMError):
        run(post, env)
    assert len(calls) == 1


def test_every_model_failing_raises_the_last_error():
    post, _ = fake_post([openrouter.LLMError("gone", status=404)])
    with pytest.raises(openrouter.LLMError, match="gone"):
        run(post, ENV)


def test_timeout_is_configurable_and_capped_by_total():
    env = {**ENV, "OPENROUTER_TIMEOUT_SECONDS": "7"}
    post, calls = fake_post(["ok"])
    run(post, env)
    assert calls[0][1] == 7
    assert openrouter.models_to_try("a", {"OPENROUTER_FALLBACK_MODELS": "a,b,,b"}) == ["a", "b"]


def test_free_model_falls_back_to_the_paid_default():
    free = "vendor/model:free"
    assert openrouter.models_to_try(free, {}) == [free, openrouter.DEFAULT_MODEL]
    assert openrouter.models_to_try(free, {"OPENROUTER_FALLBACK_MODELS": openrouter.DEFAULT_MODEL}) == [free, openrouter.DEFAULT_MODEL]
    post, calls = fake_post([openrouter.LLMError("No endpoints found matching your data policy", status=404), "paid"])
    assert run(post, ENV, model=free) == "paid"
    assert [m for m, _ in calls] == [free, openrouter.DEFAULT_MODEL]


class FakeResponse:
    def __init__(self, body):
        self.body = json.dumps(body).encode()

    def read(self):
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def capture_urlopen(monkeypatch, content):
    sent = []

    def urlopen(req, timeout=None):
        sent.append(json.loads(req.data))
        return FakeResponse({"choices": [{"message": {"content": content}}]})
    monkeypatch.setattr(openrouter.urllib.request, "urlopen", urlopen)
    return sent


def test_reasoning_effort_is_sent_only_when_set(monkeypatch):
    sent = capture_urlopen(monkeypatch, "ok")
    msgs = [{"role": "user", "content": "x"}]
    assert openrouter._post(msgs, "m1", 10, 0.2, {"OPENROUTER_REASONING_EFFORT": " Low "}) == "ok"
    assert sent[0]["reasoning"] == {"effort": "low"}
    assert sent[0]["provider"] == {"data_collection": "deny"}
    openrouter._post(msgs, "m1", 10, 0.2, {})
    assert "reasoning" not in sent[1]


def test_empty_reply_moves_on_to_the_next_model(monkeypatch):
    capture_urlopen(monkeypatch, None)
    with pytest.raises(openrouter.LLMError) as e:
        openrouter._post([{"role": "user", "content": "x"}], "m1", 10, 0.2, {})
    assert e.value.retryable is False
    post, calls = fake_post([openrouter.LLMError("empty", retryable=False), "from m2"])
    assert run(post, {**ENV, "OPENROUTER_FALLBACK_MODELS": "m2"}) == "from m2"
    assert [m for m, _ in calls] == ["m1", "m2"]


def test_health_reports_config_and_databases_without_blocking():
    body = json.loads(server.health_body({"STT_TOKEN_SECRET": "s", "DATABASE_URL": "postgresql://u:p@db.example:5432/x"}))
    assert body["ok"] is True
    assert body["authConfigured"] is True
    assert body["databases"]["hipaaDatabase"] == "not configured"
    assert body["databases"]["appDatabase"] in ("checking", "reachable", "unreachable")
    assert json.loads(server.health_body({}))["ok"] is False
