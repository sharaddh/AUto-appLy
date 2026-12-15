"""Load the YAML fact bank into validated, frozen facts."""
from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml
from pydantic import ValidationError

from app.domain.contracts import Fact

FACT_BANK_VERSION = 1


class FactBankError(ValueError):
    """The fact bank is missing, malformed, or internally inconsistent."""


def load_fact_bank(path: str | Path) -> dict[str, Fact]:
    """Load facts keyed by id, rejecting malformed or duplicate entries."""
    source = Path(path)
    if not source.exists():
        raise FactBankError(f"Fact bank not found: {source.resolve()}")
    try:
        data: Any = yaml.safe_load(source.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        raise FactBankError(f"Fact bank is not valid YAML: {source.resolve()}") from exc

    if not isinstance(data, dict):
        raise FactBankError("Fact bank root must be a mapping")
    version = data.get("version", FACT_BANK_VERSION)
    if version != FACT_BANK_VERSION:
        raise FactBankError(f"Unsupported fact bank version: {version!r}")
    raw_facts = data.get("facts")
    if not isinstance(raw_facts, list):
        raise FactBankError("Fact bank must contain a 'facts' list")

    facts: dict[str, Fact] = {}
    for index, raw in enumerate(raw_facts):
        if not isinstance(raw, dict):
            raise FactBankError(f"facts[{index}] must be a mapping")
        try:
            fact = Fact.model_validate(raw)
        except ValidationError as exc:
            raise FactBankError(f"facts[{index}] is invalid: {exc}") from exc
        if fact.fact_id in facts:
            raise FactBankError(f"Duplicate fact_id: {fact.fact_id}")
        facts[fact.fact_id] = fact

    if not facts:
        raise FactBankError("Fact bank contains no facts")
    return facts
