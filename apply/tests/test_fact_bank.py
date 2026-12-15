from __future__ import annotations

from pathlib import Path

import pytest

from app.domain.contracts import Tier
from app.ingest.fact_bank import FactBankError, load_fact_bank


def write_fact_bank(tmp_path: Path, content: str) -> Path:
    path = tmp_path / "fact_bank.yaml"
    path.write_text(content, encoding="utf-8")
    return path


def test_load_fact_bank_returns_validated_facts(tmp_path: Path):
    path = write_fact_bank(
        tmp_path,
        "version: 1\n"
        "facts:\n"
        "  - fact_id: exp0_b0\n"
        "    section: experience\n"
        "    text: Built APIs in Python\n"
        "    tier: A\n"
        "    entities:\n"
        "      technologies: [Python]\n",
    )

    facts = load_fact_bank(path)

    assert facts["exp0_b0"].tier is Tier.DEMONSTRATED
    assert facts["exp0_b0"].entities["technologies"] == frozenset({"Python"})


def test_load_fact_bank_rejects_duplicate_ids(tmp_path: Path):
    path = write_fact_bank(
        tmp_path,
        "version: 1\n"
        "facts:\n"
        "  - {fact_id: exp0_b0, section: experience, text: Built APIs}\n"
        "  - {fact_id: exp0_b0, section: project, text: Built a dashboard}\n",
    )

    with pytest.raises(FactBankError, match="Duplicate fact_id"):
        load_fact_bank(path)


def test_load_fact_bank_rejects_invalid_fact(tmp_path: Path):
    path = write_fact_bank(
        tmp_path,
        "version: 1\n"
        "facts:\n"
        "  - {fact_id: exp0_b0, section: experience}\n",
    )

    with pytest.raises(FactBankError, match="facts\\[0\\] is invalid"):
        load_fact_bank(path)


def test_load_fact_bank_rejects_unknown_version(tmp_path: Path):
    path = write_fact_bank(tmp_path, "version: 2\nfacts: []\n")

    with pytest.raises(FactBankError, match="Unsupported fact bank version"):
        load_fact_bank(path)


def test_load_fact_bank_rejects_missing_file(tmp_path: Path):
    with pytest.raises(FactBankError, match="Fact bank not found"):
        load_fact_bank(tmp_path / "missing.yaml")
