from __future__ import annotations

import os
import re
import time
from email.utils import parsedate_to_datetime

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI

from .free_models import FREE_ROUTER_MODEL, validate_free_model_config
from .obs.logging import get_logger
from .textutil import extract_json

log = get_logger(__name__)

_QUOTA_HINTS = ("429", "rate", "too many", "quota", "free tier")
_RETIRED_HINTS = ("404", "no longer available", "not a valid model", "model_not_found")
_CREDIT_HINTS = ("402", "credit", "insufficient funds", "insufficient credits")
_SLEEPABLE = {"rate_limit", "provider_error", "unknown", "empty_response", "invalid_response"}


class RecoverableLLMError(RuntimeError):
    """Quota or budget exhausted: degrade this agent, keep the run alive."""


class FreeQuotaExhausted(RecoverableLLMError):
    pass


class CallBudgetExhausted(RecoverableLLMError):
    pass


class ProviderError(RuntimeError):
    """Provider failure that must fail the run instead of degrading silently."""


class ProviderAuthError(ProviderError):
    """Bad key or credential: fail fast, never degrade silently."""


class ProviderRequestError(ProviderError):
    """Invalid provider request: fail fast with a clear message."""


class LLMClient:
    def __init__(self, cfg: dict):
        provider = cfg.get("provider", {})
        params = cfg.get("parameters", {})

        self.default_base_url = provider.get("base_url", "https://openrouter.ai/api/v1")
        self.headers = provider.get("headers") or {}
        self.models = validate_free_model_config(cfg)
        self.agent_accounts: dict = cfg.get("agent_accounts", {})

        self.temperature = float(params.get("temperature", 0.2))
        self.max_tokens = int(params.get("max_tokens", 4096))
        self.attempts_per_model = max(1, int(params.get("attempts_per_model", 2)))
        self.backoff_base = max(0.0, float(params.get("backoff_base_seconds", 2)))
        self.max_backoff = max(1.0, float(params.get("max_backoff_seconds", 60)))
        self.min_interval = max(0.0, float(params.get("min_interval_seconds", 1)))
        self.max_calls = max(1, int(params.get("max_calls_per_run", 10)))
        self.max_seconds = max(1.0, float(params.get("max_run_seconds", 300)))
        self.request_timeout = max(1.0, float(params.get("request_timeout_seconds", 60)))
        self.extra_body = params.get("extra_body") or {
            "reasoning": {"enabled": False, "exclude": True}
        }
        self._last_call = 0.0
        self._started = time.time()
        self.calls: list[dict] = []

        accounts_cfg = cfg.get("accounts")
        if not accounts_cfg:
            accounts_cfg = [
                {
                    "name": "default",
                    "key_env": provider.get("api_key_env", "OPENROUTER_API_KEY"),
                    "base_url": self.default_base_url,
                }
            ]

        self.accounts: list[dict] = []
        for account in accounts_cfg:
            env = account.get("key_env", "OPENROUTER_API_KEY")
            key = os.environ.get(env, "").strip()
            if not key:
                continue
            self.accounts.append(
                {
                    "name": account.get("name", env),
                    "key_env": env,
                    "api_key": key,
                    "base_url": account.get("base_url", self.default_base_url),
                }
            )

        legacy_env = provider.get("api_key_env", "OPENROUTER_API_KEY")
        legacy_key = os.environ.get(legacy_env, "").strip()
        if legacy_key and not any(a["key_env"] == legacy_env for a in self.accounts):
            self.accounts.append(
                {
                    "name": "legacy",
                    "key_env": legacy_env,
                    "api_key": legacy_key,
                    "base_url": self.default_base_url,
                }
            )

        if not self.accounts:
            raise RuntimeError(
                "No OpenRouter API keys found. Free models still require a free OpenRouter key. "
                "Set OPENROUTER_API_KEY_1 / _2 / _3 or use --mock for offline runs."
            )

    def model_for(self, role: str) -> str:
        return self.models.get(role) or self.models.get("default") or FREE_ROUTER_MODEL

    def _models_for(self, role: str) -> list[str]:
        chain: list[str] = []
        for model in [self.model_for(role), self.models.get("default")] + list(
            self.models.get("fallback_chain") or []
        ):
            if model and model not in chain:
                chain.append(model)
        return chain

    def _accounts_for(self, role: str) -> list[dict]:
        order = [self.agent_accounts.get(role)] + [account["name"] for account in self.accounts]
        out: list[dict] = []
        seen: set[str] = set()
        for name in order:
            if not name or name in seen:
                continue
            account = next((a for a in self.accounts if a["name"] == name), None)
            if account:
                out.append(account)
                seen.add(name)
        return out

    @staticmethod
    def _category(err: Exception) -> str:
        status = getattr(err, "status_code", None)
        if status in (401, 403):
            return "auth"
        if status in (400, 422):
            return "invalid_request"
        if status == 402:
            return "insufficient_credits"
        if status == 404:
            return "not_found"
        if status == 429:
            return "rate_limit"
        if isinstance(status, int) and status >= 500:
            return "provider_error"
        message = str(err).lower()
        if any(hint in message for hint in _CREDIT_HINTS):
            return "insufficient_credits"
        if any(hint in message for hint in _QUOTA_HINTS):
            return "rate_limit"
        if any(hint in message for hint in _RETIRED_HINTS):
            return "not_found"
        if "no json found" in message or "expecting value" in message:
            return "invalid_response"
        return "unknown"

    @staticmethod
    def _retry_after_seconds(err: Exception) -> float | None:
        sources = [getattr(err, "response", None), getattr(err, "headers", None), err]
        value = ""
        for source in sources:
            if source is None:
                continue
            headers = getattr(source, "headers", None)
            if headers is None and isinstance(source, dict):
                headers = source
            if headers is None:
                continue
            try:
                for key, item in headers.items():
                    if str(key).lower() == "retry-after":
                        value = str(item)
                        break
            except AttributeError:
                continue
            if value:
                break
        if not value:
            match = re.search(r"retry[- ]after[:=]?\s*(\d+)", str(err), re.IGNORECASE)
            if match:
                value = match.group(1)
        if not value:
            return None
        if value.strip().isdigit():
            return float(value.strip())
        try:
            target = parsedate_to_datetime(value)
            return max(0.0, target.timestamp() - time.time())
        except (TypeError, ValueError, OverflowError):
            return None

    def _sleep(self, seconds: float) -> None:
        if seconds > 0:
            time.sleep(seconds)

    def _enforce_budget(self) -> None:
        if len(self.calls) >= self.max_calls:
            raise CallBudgetExhausted(
                f"Per-run call budget exhausted ({self.max_calls} calls). "
                "The pipeline will continue with deterministic fallbacks."
            )
        elapsed = time.time() - self._started
        if elapsed > self.max_seconds:
            raise CallBudgetExhausted(
                f"Per-run time budget exhausted ({self.max_seconds:.0f}s). "
                "The pipeline will continue with deterministic fallbacks."
            )

    def call_summary(self) -> dict:
        by_category: dict[str, int] = {}
        by_model: dict[str, int] = {}
        by_account: dict[str, int] = {}
        for call in self.calls:
            by_category[call["category"]] = by_category.get(call["category"], 0) + 1
            by_model[call["model"]] = by_model.get(call["model"], 0) + 1
            by_account[call["account"]] = by_account.get(call["account"], 0) + 1
        return {
            "total": len(self.calls),
            "by_category": by_category,
            "by_model": by_model,
            "by_account": by_account,
            "calls": list(self.calls),
            "estimated_cost_usd": 0.0,
            "billing": "free",
            "budget": {
                "max_calls": self.max_calls,
                "used_calls": len(self.calls),
                "remaining_calls": max(0, self.max_calls - len(self.calls)),
                "max_seconds": self.max_seconds,
                "elapsed_seconds": round(time.time() - self._started, 2),
            },
        }

    def _content(self, model: str, system: str, user: str, temperature, account: dict) -> str:
        llm = ChatOpenAI(
            model=model,
            api_key=account["api_key"],
            base_url=account["base_url"],
            temperature=self.temperature if temperature is None else temperature,
            max_completion_tokens=self.max_tokens,
            default_headers=self.headers or None,
            extra_body=self.extra_body,
            timeout=self.request_timeout,
            max_retries=0,
        )
        response = llm.invoke([SystemMessage(content=system), HumanMessage(content=user)])
        content = response.content
        if isinstance(content, list):
            content = "".join(
                part.get("text", "") if isinstance(part, dict) else str(part) for part in content
            )
        return str(content).strip()

    def _throttle(self) -> None:
        if self.min_interval <= 0:
            return
        wait = self.min_interval - (time.time() - self._last_call)
        if wait > 0:
            self._sleep(wait)

    def _run(self, role: str, system: str, user: str, temperature, parse_json: bool):
        accounts = self._accounts_for(role)
        models = self._models_for(role)
        last: Exception | None = None
        last_category = "unknown"
        saw_rate_limit = False

        for account in accounts:
            for model in models:
                for attempt in range(self.attempts_per_model):
                    self._enforce_budget()
                    started = time.time()
                    record = {
                        "role": role,
                        "model": model,
                        "account": account["name"],
                        "attempt": attempt + 1,
                        "category": "success",
                        "latency_ms": 0,
                        "ts": started,
                        "estimated_cost_usd": 0.0,
                    }
                    try:
                        self._throttle()
                        raw = self._content(model, system, user, temperature, account)
                        self._last_call = time.time()
                        record["latency_ms"] = int((time.time() - started) * 1000)
                        if not raw:
                            record["category"] = "empty_response"
                            record["error"] = "empty response content"
                            self.calls.append(record)
                            last = ValueError("empty response")
                            last_category = "empty_response"
                            if attempt + 1 < self.attempts_per_model:
                                self._sleep(min(1.0, self.backoff_base))
                                continue
                            break
                        result = extract_json(raw) if parse_json else raw
                        self.calls.append(record)
                        return result
                    except Exception as error:
                        self._last_call = time.time()
                        last = error
                        category = self._category(error)
                        last_category = category
                        record["category"] = category
                        record["latency_ms"] = int((time.time() - started) * 1000)
                        record["error"] = str(error)[:300]
                        self.calls.append(record)

                        if category == "insufficient_credits":
                            raise FreeQuotaExhausted(
                                f"Agent '{role}' hit a paid-credit response in zero-cost mode; "
                                "no paid fallback was attempted"
                            ) from error
                        if category == "auth":
                            raise ProviderAuthError(
                                f"Agent '{role}' failed authentication; check the configured API key"
                            ) from error
                        if category == "invalid_request":
                            raise ProviderRequestError(
                                f"Agent '{role}' sent an invalid provider request: {error}"
                            ) from error
                        if category == "not_found":
                            break
                        if category == "rate_limit":
                            saw_rate_limit = True
                            retry_after = self._retry_after_seconds(error)
                            if retry_after is not None and retry_after > self.max_backoff:
                                log.warning(
                                    "agent=%s event=retry_after_cap retry_after=%.0f max_backoff=%.0f",
                                    role,
                                    retry_after,
                                    self.max_backoff,
                                )
                                break
                            wait = self.backoff_base * (2**attempt)
                            if retry_after is not None:
                                wait = max(wait, retry_after)
                            wait = min(wait, self.max_backoff)
                            log.warning(
                                "agent=%s event=rate_limited account=%s model=%s wait=%.0f",
                                role,
                                account["name"],
                                model,
                                wait,
                            )
                            self._sleep(wait)
                            break
                        if category in _SLEEPABLE and attempt + 1 < self.attempts_per_model:
                            self._sleep(min(1.0 + attempt, self.max_backoff))
                            continue
                        break

        if saw_rate_limit or last_category in {"rate_limit", "insufficient_credits"}:
            raise FreeQuotaExhausted(
                f"Free-model quota exhausted for '{role}' across all configured free "
                f"accounts/models ({last_category}: {last})"
            )
        if last_category in {"invalid_response", "empty_response"}:
            # Model output we could not parse is not a reason to abort the whole run:
            # every agent has a deterministic fallback.  Surface it as recoverable so
            # the caller degrades this agent instead of losing the application.
            raise RecoverableLLMError(
                f"Agent '{role}' produced unusable output across free accounts/models "
                f"({last_category}: {last})"
            )
        raise ProviderError(
            f"Agent '{role}' failed across free accounts/models: {last_category} ({last})"
        )

    def text(self, role: str, system: str, user: str, temperature: float | None = None) -> str:
        return self._run(role, system, user, temperature, parse_json=False).strip()

    def json(self, role: str, system: str, user: str, temperature: float | None = None):
        return self._run(role, system, user, temperature, parse_json=True)


def build_client(cfg: dict):
    provider = cfg.get("provider") or {}
    mode = str(provider.get("mode") or cfg.get("mode") or "live").strip().lower()
    if mode in {"mock", "offline", "fixture"}:
        from .mock import MockLLMClient

        return MockLLMClient(cfg)
    if mode == "ollama":
        from .ollama import OllamaClient

        return OllamaClient(cfg)
    return LLMClient(cfg)
