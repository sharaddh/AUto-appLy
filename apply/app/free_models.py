from __future__ import annotations

from urllib.parse import urlparse

FREE_ROUTER_MODEL = "openrouter/free"

CURATED_FREE_MODELS = (
    "baidu/ernie-5.5-flash-preview:free",
    "google/gemma-4-31b-it:free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "nvidia/nemotron-3.5-super-vl:free",
    "recursive/flint-v1.0:free",
)

_ALLOWED_HOSTS = {"openrouter.ai"}


def is_free_model(value: object) -> bool:
    if not isinstance(value, str):
        return False
    model = value.strip()
    return model == FREE_ROUTER_MODEL or model.lower().endswith(":free")


def _host(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return (urlparse(value).hostname or "").lower()


def validate_free_model_config(cfg: dict) -> dict:
    models = cfg.get("models") or {}
    if not isinstance(models, dict):
        raise TypeError("Zero-cost mode requires 'models' to be a mapping of free model ids")

    invalid: list[str] = []
    normalized: dict = dict(models)

    for key, value in models.items():
        if value is None:
            continue
        if key == "fallback_chain":
            if not isinstance(value, list):
                invalid.append("models.fallback_chain must be a list of free model ids")
                continue
            chain: list[str] = []
            for index, model in enumerate(value):
                if not is_free_model(model):
                    invalid.append(f"models.fallback_chain[{index}]={model!r}")
                elif model not in chain:
                    chain.append(model)
            normalized[key] = chain
        elif not is_free_model(value):
            invalid.append(f"models.{key}={value!r}")

    provider = cfg.get("provider") or {}
    mode = str(provider.get("mode") or cfg.get("mode") or "live").strip().lower()
    if mode not in {"live", "free", "mock", "offline", "fixture"}:
        invalid.append(f"provider.mode={mode!r}")

    if mode not in {"mock", "offline", "fixture"}:
        base_url = provider.get("base_url")
        if base_url and _host(base_url) not in _ALLOWED_HOSTS:
            invalid.append(f"provider.base_url={base_url!r}")
        for index, account in enumerate(cfg.get("accounts") or []):
            if not isinstance(account, dict):
                invalid.append(f"accounts[{index}] must be a mapping")
                continue
            account_url = account.get("base_url") or base_url
            if account_url and _host(account_url) not in _ALLOWED_HOSTS:
                invalid.append(f"accounts[{index}].base_url={account_url!r}")

    if invalid:
        raise ValueError(
            "Paid or invalid configuration rejected by zero-cost guard: " + "; ".join(invalid)
        )

    default = normalized.get("default") or FREE_ROUTER_MODEL
    normalized["default"] = default
    chain = [FREE_ROUTER_MODEL] + [
        model for model in (normalized.get("fallback_chain") or []) if model != FREE_ROUTER_MODEL
    ]
    for model in (default, *CURATED_FREE_MODELS):
        if model not in chain:
            chain.append(model)
    normalized["fallback_chain"] = chain

    for key, value in list(normalized.items()):
        if key not in {"default", "fallback_chain"} and value is None:
            normalized[key] = default

    return normalized


def free_model_summary(models: dict) -> dict:
    return {
        "default": models.get("default", FREE_ROUTER_MODEL),
        "router": FREE_ROUTER_MODEL,
        "fallback_chain": list(models.get("fallback_chain") or []),
        "all_free": all(is_free_model(model) for model in (models.get("fallback_chain") or [])),
        "estimated_cost_usd": 0.0,
    }
