"""Domain contracts. Frozen, validated at the boundary, no business logic."""
from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

NonEmpty = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class Frozen(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


class Tier(StrEnum):
    DEMONSTRATED = "A"  # shipped at work or in a project
    TRAINED = "B"  # coursework / guided lab: label honestly
    FAMILIAR = "C"  # interest only: never a headline skill
    NONE = "D"  # not evidenced: never add


class Fact(Frozen):
    fact_id: NonEmpty
    section: Literal["experience", "project", "extracurricular", "education", "skill", "summary"]
    text: NonEmpty
    tier: Tier = Tier.DEMONSTRATED
    entities: dict[str, frozenset[str]] = Field(default_factory=dict)  # tech, metrics, dates, orgs
    user_confirmed: bool = False  # True when added via the enrichment interview


class Requirement(Frozen):
    req_id: NonEmpty
    phrase: NonEmpty
    importance: Literal["must", "preferred", "unknown"] = "unknown"
    alternatives: frozenset[str] = frozenset()  # "TensorFlow or PyTorch" is ONE group


class Edit(Frozen):
    target_id: NonEmpty
    kind: Literal["rephrase", "reorder", "select", "drop", "summary", "skills"]
    text: str | None = None
    source_fact_ids: tuple[NonEmpty, ...] = Field(min_length=1)
    serves: tuple[NonEmpty, ...] = ()
    why: NonEmpty


class Issue(Frozen):
    code: NonEmpty
    severity: Literal["critical", "warning", "info"]
    target_id: str = ""
    detail: str = ""
