from __future__ import annotations

import json
from unittest.mock import patch

import pytest

from app.llm import CallBudgetExhausted, ProviderError, RecoverableLLMError, build_client


def client():
    return build_client({"provider": {"mode": "ollama"}, "parameters": {"max_calls_per_run": 1}})


def test_local_json_keeps_secrets_out_of_payload_and_respects_budget(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "never-forward")
    with patch("app.ollama.HTTPConnection") as http:
        response = http.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps({"message": {"content": '{"edits":[]}'}, "done": True})
        model = client()
        assert model.json("bullets", "format", "facts") == {"edits": []}
        assert http.call_args.args == ("127.0.0.1", 11434)
        request = http.return_value.request.call_args
        assert json.loads(request.args[2])["format"] == "json"
        assert "never-forward" not in str(request)
        assert model.call_summary()["by_category"] == {"success": 1}
        with pytest.raises(CallBudgetExhausted):
            model.text("summary", "format", "facts")
        http.assert_called_once()


def test_truncation_is_recoverable_and_outage_is_explicit():
    with patch("app.ollama.HTTPConnection") as http:
        response = http.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps({"message": {"content": "partial"}, "done_reason": "length"})
        with pytest.raises(RecoverableLLMError):
            client().text("summary", "format", "facts")
        response.status = 503
        with pytest.raises(ProviderError):
            client().text("summary", "format", "facts")


def test_local_deadline_degrades_without_starting_another_request():
    with patch("app.ollama.HTTPConnection") as http:
        model = client()
        model.deadline = 0
        with pytest.raises(CallBudgetExhausted):
            model.json("bullets", "format", "facts")
        http.assert_not_called()
