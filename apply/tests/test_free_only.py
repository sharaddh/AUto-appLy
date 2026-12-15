from __future__ import annotations

import pytest

from app.free_models import FREE_ROUTER_MODEL, is_free_model, validate_free_model_config
from app.llm import LLMClient, build_client


def base_cfg() -> dict:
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
        "models": {
            "default": FREE_ROUTER_MODEL,
            "tailor": FREE_ROUTER_MODEL,
            "fallback_chain": ["baidu/ernie-5.5-flash-preview:free"],
        },
        "parameters": {},
    }


def test_paid_model_is_rejected():
    cfg = base_cfg()
    cfg["models"]["tailor"] = "anthropic/claude-sonnet-4"
    with pytest.raises(ValueError, match="zero-cost guard"):
        validate_free_model_config(cfg)


def test_paid_fallback_model_is_rejected():
    cfg = base_cfg()
    cfg["models"]["fallback_chain"].append("openai/gpt-4o-mini")
    with pytest.raises(ValueError, match="fallback_chain"):
        validate_free_model_config(cfg)


def test_non_openrouter_endpoint_is_rejected():
    cfg = base_cfg()
    cfg["accounts"][0]["base_url"] = "https://paid-proxy.example/v1"
    with pytest.raises(ValueError, match="base_url"):
        validate_free_model_config(cfg)


def test_free_config_gets_default_free_fallback_chain():
    models = validate_free_model_config(base_cfg())
    assert models["default"] == FREE_ROUTER_MODEL
    assert models["fallback_chain"][0] == FREE_ROUTER_MODEL
    assert all(is_free_model(model) for model in models["fallback_chain"])


def test_model_for_never_returns_paid(monkeypatch):
    monkeypatch.setenv("TEST_FREE_KEY", "unit-test-key")
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    client = LLMClient(base_cfg())
    for role in ("default", "tailor", "cover_letter", "lite"):
        assert is_free_model(client.model_for(role))
    assert client.call_summary()["estimated_cost_usd"] == 0.0
    assert client.call_summary()["billing"] == "free"
    assert client.extra_body["reasoning"]["enabled"] is False


def test_mock_mode_needs_no_api_key(monkeypatch):
    monkeypatch.delenv("TEST_FREE_KEY", raising=False)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    cfg = base_cfg()
    cfg["provider"]["mode"] = "mock"
    client = build_client(cfg)
    assert client.call_summary()["billing"] == "mock"
    assert client.call_summary()["estimated_cost_usd"] == 0.0
