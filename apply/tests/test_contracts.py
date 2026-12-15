from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.domain.contracts import Edit, Fact, Tier


def test_fact_requires_non_empty_id_and_text():
    with pytest.raises(ValidationError):
        Fact(fact_id=" ", section="experience", text="Built APIs")
    with pytest.raises(ValidationError):
        Fact(fact_id="exp0_b0", section="experience", text=" ")


def test_fact_defaults_to_demonstrated_and_is_frozen():
    fact = Fact(fact_id="exp0_b0", section="experience", text="Built APIs")
    assert fact.tier is Tier.DEMONSTRATED
    with pytest.raises(ValidationError):
        fact.text = "Changed text"


def test_edit_requires_a_source_fact():
    with pytest.raises(ValidationError):
        Edit.model_validate({"target_id": "exp0_b0", "kind": "rephrase", "why": "test"})
