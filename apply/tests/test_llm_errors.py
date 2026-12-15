from __future__ import annotations

import pytest
from test_pipeline import make_base

from app.free_models import FREE_ROUTER_MODEL
from app.graph import build_graph
from app.llm import (
    CallBudgetExhausted,
    LLMClient,
    ProviderAuthError,
    ProviderRequestError,
    RecoverableLLMError,
)
from app.nodes import Pipeline


class AuthError(Exception):
    status_code = 401


class BadRequestError(Exception):
    status_code = 400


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
                "key_env": "TEST_ERROR_KEY",
                "base_url": "https://openrouter.ai/api/v1",
            }
        ],
        "models": {"default": FREE_ROUTER_MODEL, "tailor": FREE_ROUTER_MODEL},
        "parameters": {
            "attempts_per_model": 2,
            "backoff_base_seconds": 0,
            "min_interval_seconds": 0,
            "max_calls_per_run": 10,
        },
    }


def install_key(monkeypatch):
    monkeypatch.setenv("TEST_ERROR_KEY", "unit-test-key")
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)


def test_auth_error_fails_fast(monkeypatch):
    install_key(monkeypatch)

    class AuthClient(LLMClient):
        def _content(self, model, system, user, temperature, account):
            raise AuthError("401 unauthorized")

        def _sleep(self, seconds):
            return None

    client = AuthClient(cfg())

    with pytest.raises(ProviderAuthError):
        client.json("tailor", "system", "user")
    assert len(client.calls) == 1
    assert client.calls[0]["category"] == "auth"


def test_invalid_request_fails_fast(monkeypatch):
    install_key(monkeypatch)

    class BadRequestClient(LLMClient):
        def _content(self, model, system, user, temperature, account):
            raise BadRequestError("400 invalid request")

        def _sleep(self, seconds):
            return None

    client = BadRequestClient(cfg())

    with pytest.raises(ProviderRequestError):
        client.json("tailor", "system", "user")
    assert len(client.calls) == 1


def test_call_budget_is_recoverable(monkeypatch):
    install_key(monkeypatch)
    configuration = cfg()
    configuration["parameters"]["max_calls_per_run"] = 1

    class OnceClient(LLMClient):
        def _content(self, model, system, user, temperature, account):
            return "ok"

        def _sleep(self, seconds):
            return None

    client = OnceClient(configuration)

    assert client.text("tailor", "system", "user") == "ok"
    with pytest.raises(CallBudgetExhausted):
        client.text("tailor", "system", "user")


def test_malformed_json_is_recoverable(monkeypatch):
    install_key(monkeypatch)
    configuration = cfg()
    configuration["parameters"]["attempts_per_model"] = 1

    class BadJSONClient(LLMClient):
        def _content(self, model, system, user, temperature, account):
            return "this is not json at all"

        def _sleep(self, seconds):
            return None

    client = BadJSONClient(configuration)

    with pytest.raises(RecoverableLLMError):
        client.json("tailor", "system", "user")
    assert client.calls[0]["category"] == "invalid_response"


def test_pipeline_does_not_swallow_auth_errors():
    class AuthPipelineClient:
        accounts = [{"name": "auth"}]
        mode = "live-free"

        def model_for(self, role: str) -> str:
            return FREE_ROUTER_MODEL

        def call_summary(self) -> dict:
            return {"total": 0, "estimated_cost_usd": 0.0, "calls": []}

        def json(self, role: str, system: str, user: str, temperature=None):
            raise ProviderAuthError("bad key")

        def text(self, role: str, system: str, user: str, temperature=None) -> str:
            raise ProviderAuthError("bad key")

    configuration = {
        "pipeline": {
            "lite_mode": False,
            "max_iterations": 0,
            "target_match_score": 82,
            "produce_cover_letter": True,
        },
        "models": {"default": FREE_ROUTER_MODEL},
        "agent_accounts": {},
        "paths": {"output_dir": "out"},
        "parameters": {},
    }
    pipeline = Pipeline(configuration, make_base(), AuthPipelineClient(), logger=lambda _message: None)

    with pytest.raises(ProviderAuthError):
        build_graph(pipeline).invoke(
            {
                "jd_text": "Backend Engineer with Python, REST APIs and Docker.",
                "role": "Backend Engineer",
                "company": "Acme",
                "iteration": 0,
                "revision_notes": [],
            }
        )
