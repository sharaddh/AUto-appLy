from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


def _list(value: Any) -> list:
    if value is None:
        return []
    if isinstance(value, (list, tuple, set)):
        return list(value)
    return []


class SkillGroup(BaseModel):
    model_config = ConfigDict(extra="forbid")

    category: str = ""
    items: list[str] = Field(default_factory=list)

    @field_validator("category", mode="before")
    @classmethod
    def _category(cls, v: Any) -> str:
        return str(v or "").strip()

    @field_validator("items", mode="before")
    @classmethod
    def _items(cls, v: Any) -> list[str]:
        return [str(i).strip() for i in _list(v) if str(i).strip()]


class EvidenceFact(BaseModel):
    model_config = ConfigDict(extra="allow")

    fact_id: str
    type: str
    source_section: str = ""
    original_text: str = ""
    entities: dict[str, list[str]] = Field(default_factory=dict)
    verified: bool = True
    allowed_transformations: list[str] = Field(default_factory=list)

    @field_validator("entities", mode="before")
    @classmethod
    def _entities(cls, v: Any) -> dict:
        if not isinstance(v, dict):
            return {}
        return {str(k): [str(x) for x in _list(val)] for k, val in v.items()}


class Requirement(BaseModel):
    model_config = ConfigDict(extra="allow")

    requirement_id: str = ""
    phrase: str
    canonical_skill: str = ""
    category: str = ""
    importance: Literal["must_have", "preferred", "unknown"] = "unknown"
    evidence_type: str = ""
    alternatives: list[str] = Field(default_factory=list)
    source_span: str = ""

    @field_validator("phrase", mode="before")
    @classmethod
    def _phrase(cls, v: Any) -> str:
        return str(v or "").strip()

    @field_validator("alternatives", mode="before")
    @classmethod
    def _alternatives(cls, v: Any) -> list[str]:
        return [str(i).strip() for i in _list(v) if str(i).strip()]


class JobDescription(BaseModel):
    model_config = ConfigDict(extra="allow")

    role: str = ""
    company: str = ""
    seniority: str = "Unknown"
    location: str = ""
    must_have_skills: list[str] = Field(default_factory=list)
    nice_to_have_skills: list[str] = Field(default_factory=list)
    responsibilities: list[str] = Field(default_factory=list)
    ats_keywords: list[str] = Field(default_factory=list)
    tone: str = ""
    requirements: list[Requirement] = Field(default_factory=list)

    @field_validator(
        "must_have_skills",
        "nice_to_have_skills",
        "responsibilities",
        "ats_keywords",
        mode="before",
    )
    @classmethod
    def _strings(cls, v: Any) -> list[str]:
        return [str(i).strip() for i in _list(v) if str(i).strip()]

    @field_validator("requirements", mode="before")
    @classmethod
    def _requirements(cls, v: Any) -> list:
        out = []
        for item in _list(v):
            try:
                out.append(Requirement.model_validate(item))
            except ValueError:
                continue
        return out


class EditProposal(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_id: str
    change_type: Literal[
        "rephrase", "keyword_surface", "reorder", "select", "replace_summary", "replace_skills"
    ] = "rephrase"
    source_fact_ids: list[str] = Field(default_factory=list)
    proposed_text: str | None = None
    proposed_skills: list[SkillGroup] | None = None
    added_entities: dict[str, list[str]] = Field(default_factory=dict)
    rationale: str = ""
    status: Literal["proposed", "accepted", "rejected", "reverted"] = "proposed"

    @field_validator("target_id", mode="before")
    @classmethod
    def _target(cls, v: Any) -> str:
        target = str(v or "").strip()
        if not target:
            raise ValueError("target_id is required")
        return target

    @field_validator("source_fact_ids", mode="before")
    @classmethod
    def _sources(cls, v: Any) -> list[str]:
        return [str(i).strip() for i in _list(v) if str(i).strip()]

    @field_validator("added_entities", mode="before")
    @classmethod
    def _added(cls, v: Any) -> dict:
        if not isinstance(v, dict):
            return {}
        return {str(k): [str(x).strip() for x in _list(val) if str(x).strip()] for k, val in v.items()}

    @field_validator("proposed_skills", mode="before")
    @classmethod
    def _skills(cls, v: Any):
        if not isinstance(v, list):
            return None
        groups = []
        for item in v:
            try:
                groups.append(SkillGroup.model_validate(item))
            except ValueError:
                continue
        return groups or None

    @model_validator(mode="after")
    def _has_content(self):
        if self.proposed_text is None and self.proposed_skills is None:
            raise ValueError("proposal needs proposed_text or proposed_skills")
        return self


class ValidationIssue(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str
    severity: Literal["critical", "warning", "info"] = "critical"
    target_id: str = ""
    claim: str = ""
    reason: str = ""
    source_fact_ids: list[str] = Field(default_factory=list)

    @field_validator("code", mode="before")
    @classmethod
    def _code(cls, v: Any) -> str:
        code = str(v or "").strip()
        if not code:
            raise ValueError("issue code is required")
        return code

    @field_validator("source_fact_ids", mode="before")
    @classmethod
    def _sources(cls, v: Any) -> list[str]:
        return [str(i).strip() for i in _list(v) if str(i).strip()]


class Evaluation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    evidence_fit: float = 0.0
    required_skill_coverage: float = 0.0
    responsibility_alignment: float = 0.0
    logistics_fit: float = 0.0
    keyword_coverage: float = 0.0
    exact_phrase_matches: int = 0
    alias_matches: int = 0
    contextual_matches: int = 0
    weighted_score: float = 0.0
    status: str = "DRAFT — REVIEW REQUIRED"


class RunManifest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    run_id: str
    started_at: str
    input_hashes: dict[str, str] = Field(default_factory=dict)
    config_version: str = ""
    prompt_version: str = ""
    code_version: str = ""
    models: dict[str, str] = Field(default_factory=dict)
    timings: dict[str, Any] = Field(default_factory=dict)
    validation_outcome: str = ""
    llm_calls: list[dict[str, Any]] = Field(default_factory=list)


def parse_proposals(raw: Any) -> tuple[list[EditProposal], list[ValidationIssue]]:
    proposals: list[EditProposal] = []
    issues: list[ValidationIssue] = []
    for item in _list(raw):
        try:
            proposals.append(EditProposal.model_validate(item))
        except ValueError as exc:
            issues.append(
                ValidationIssue(
                    code="SCHEMA_INVALID",
                    severity="warning",
                    target_id=str((item or {}).get("target_id", ""))
                    if isinstance(item, dict)
                    else "",
                    claim="",
                    reason=f"malformed edit proposal: {exc}",
                )
            )
    return proposals, issues


def parse_issues(raw: Any) -> list[ValidationIssue]:
    issues: list[ValidationIssue] = []
    for item in _list(raw):
        try:
            issues.append(ValidationIssue.model_validate(item))
        except ValueError:
            continue
    return issues
