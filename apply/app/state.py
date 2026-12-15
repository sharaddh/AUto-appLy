"""Shared graph state."""
from __future__ import annotations

from typing import Any, TypedDict


class ApplicantState(TypedDict, total=False):
    # inputs
    jd_text: str
    role: str
    company: str

    # agent outputs
    jd: dict[str, Any]
    evidence_map: dict[str, Any]
    fit_gate: dict[str, Any]
    strategy: dict[str, Any]
    verdict: str
    fit: dict[str, Any]
    force: bool
    summary: str
    skills: list[dict[str, Any]]
    bullet_rewrites: dict[str, str]
    achievements_selected: list[str]
    edit_proposals: list[dict[str, Any]]
    validation_issues: list[dict[str, Any]]
    score: dict[str, Any]
    ats: dict[str, Any]
    humanize: dict[str, Any]
    verify: dict[str, Any]
    validation: dict[str, Any]
    final_metrics: dict[str, Any]
    sanitized: list[dict[str, Any]]
    blocked: bool
    cover_letter: str
    degraded_roles: list[str]
    llm_mode: str
    estimated_api_cost_usd: float

    # control
    iteration: int
    should_revise: bool
    revision_notes: list[str]

    # outputs
    final_resume: dict[str, Any]
    outputs: dict[str, Any]
    run_manifest: dict[str, Any]
    log: list[str]
