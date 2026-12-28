"""Local inference through the Ollama daemon, without remote provider fallback."""
from __future__ import annotations

import json
import time
from http.client import HTTPConnection, HTTPException

from .llm import CallBudgetExhausted, ProviderError, RecoverableLLMError


class OllamaClient:
    mode = "ollama"
    model = "llama3.2:3b"

    def __init__(self, cfg: dict):
        params = cfg.get("parameters", {})
        self.accounts = [{"name": "localhost"}]
        self.calls: list[dict] = []
        self.max_calls = int(params.get("max_calls_per_run", 10))
        self.deadline = time.monotonic() + float(params.get("max_run_seconds", 300))

    def model_for(self, role: str) -> str:
        return self.model

    def call_summary(self) -> dict:
        categories: dict[str, int] = {}
        for record in self.calls:
            category = record["category"]
            categories[category] = categories.get(category, 0) + 1
        return {
            "total": len(self.calls), "calls": list(self.calls), "by_category": categories,
            "by_model": {self.model: len(self.calls)}, "by_account": {"localhost": len(self.calls)},
            "estimated_cost_usd": 0.0, "billing": "local",
        }

    def _invoke(self, role: str, system: str, user: str, temperature: float | None, structured: bool):
        start = time.monotonic()
        if start >= self.deadline or len(self.calls) >= self.max_calls:
            raise CallBudgetExhausted("Local inference budget exhausted")
        if role == "bullets":
            system += "\nReturn at most two concise evidence-backed proposals. No extra keys or commentary."
        payload = {
            "model": self.model, "stream": False,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "options": {"temperature": 0.1 if temperature is None else temperature,
                        "num_ctx": 8192, "num_predict": 640, "seed": 42},
        }
        if structured:
            payload["format"] = "json"
        record = {"role": role, "model": self.model, "account": "localhost", "attempt": 1,
                  "category": "provider_error", "ts": time.time(), "estimated_cost_usd": 0.0}
        connection = HTTPConnection("127.0.0.1", 11434, timeout=min(150, self.deadline - start))
        try:
            connection.request("POST", "/api/chat", json.dumps(payload), {"Content-Type": "application/json"})
            response = connection.getresponse()
            if response.status != 200:
                raise ProviderError(f"Ollama HTTP {response.status}. Check that {self.model} is installed.")
            data = json.loads(response.read(2_000_000))
            text = data["message"]["content"].strip()
            if not data.get("done") or data.get("done_reason") == "length" or not text:
                raise ValueError("Incomplete generation")
            result = json.loads(text) if structured else text
            if structured and not isinstance(result, dict):
                raise ValueError("Expected a JSON object")
            record["category"] = "success"
            return result
        except TimeoutError as exc:
            record["category"] = "timeout"
            if time.monotonic() >= self.deadline:
                raise CallBudgetExhausted("Local inference deadline reached") from exc
            raise ProviderError("Ollama timed out before completing generation") from exc
        except (OSError, HTTPException) as exc:
            raise ProviderError("Local Ollama request failed. Check the daemon on port 11434.") from exc
        except (ValueError, KeyError, TypeError, AttributeError) as exc:
            record["category"] = "invalid_response"
            raise RecoverableLLMError(f"Unusable Ollama output for {role}") from exc
        finally:
            connection.close()
            record["latency_ms"] = int((time.monotonic() - start) * 1000)
            self.calls.append(record)

    def text(self, role: str, system: str, user: str, temperature: float | None = None) -> str:
        return self._invoke(role, system, user, temperature, False)

    def json(self, role: str, system: str, user: str, temperature: float | None = None) -> dict:
        return self._invoke(role, system, user, temperature, True)
