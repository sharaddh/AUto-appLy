from __future__ import annotations

import pytest

from app.free_models import FREE_ROUTER_MODEL
from app.llm import FreeQuotaExhausted, LLMClient


class RateLimitError(Exception):
    status_code = 429

    def __init__(self, retry_after: int):
        super().__init__("429 rate limit")
        self.headers = {"retry-after": str(retry_after)}


class RetiredModelError(Exception):
    status_code = 404


def cfg() -> dict:
    return {
        "provider": {
            "mode": "live",
            "base_url": "https://openrouter.ai/api/v1",
            "api_key_env": "OPENROUTER_API_KEY",
        },
        "accounts": [
            {
                "name": "acc1",
                "key_env": "TEST_FREE_KEY",
                "base_url": "https://openrouter.ai/api/v1",
            }
        ],
        "models": {"default": FREE_ROUTER_MODEL, "tailor": FREE_ROUTER_MODEL},
        "parameters": {
            "attempts_per_model": 2,
            "backoff_base_seconds": 1,
            "max_backoff_seconds": 30,
            "min_interval_seconds": 0,
            "max_calls_per_run": 40,
        },
    }


def install_key(monkeypatch):
    monkeypatch.setenv("TEST_FREE_KEY", "unit-test-key")
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)


def test_rate_limit_respects_retry_after_and_stops(monkeypatch):
    install_key(monkeypatch)

    class BackoffClient(LLMClient):
        def __init__(self, cfg):
            super().__init__(cfg)
            self.waits: list[float] = []

        def _content(self, model, system, user, temperature, account):
            raise RateLimitError(5)

        def _sleep(self, seconds):
            self.waits.append(seconds)

    client = BackoffClient(cfg())
    with pytest.raises(FreeQuotaExhausted):
        client.json("tailor", "system", "user")

    assert client.waits
    assert min(client.waits) >= 5
    assert len(client.calls) <= 40
    assert all(call["model"] == FREE_ROUTER_MODEL or call["model"].endswith(":free") for call in client.calls)


def test_fallback_moves_to_next_free_model(monkeypatch):
    install_key(monkeypatch)
    configuration = cfg()

    class FallbackClient(LLMClient):
        def __init__(self, cfg):
            super().__init__(cfg)
            self.models_used: list[str] = []

        def _content(self, model, system, user, temperature, account):
            self.models_used.append(model)
            if model == FREE_ROUTER_MODEL:
                raise RetiredModelError("model not found")
            return '{"ok": true}'

        def _sleep(self, seconds):
            return None

    client = FallbackClient(configuration)
    result = client.json("tailor", "system", "user")
    assert result == {"ok": True}
    assert client.models_used[0] == FREE_ROUTER_MODEL
    assert client.models_used[-1].endswith(":free")


def test_retry_after_above_cap_stops_without_long_wait(monkeypatch):
    install_key(monkeypatch)
    configuration = cfg()
    configuration["parameters"]["max_backoff_seconds"] = 3

    class CappedClient(LLMClient):
        def __init__(self, cfg):
            super().__init__(cfg)
            self.waits: list[float] = []

        def _content(self, model, system, user, temperature, account):
            raise RateLimitError(60)

        def _sleep(self, seconds):
            self.waits.append(seconds)

    client = CappedClient(configuration)
    with pytest.raises(FreeQuotaExhausted):
        client.json("tailor", "system", "user")
    assert client.waits == []
