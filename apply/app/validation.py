"""Backward-compatible validation facade.

The implementation lives in matching/, policy/, workflow/ and metrics/.
"""

from __future__ import annotations

from .matching.keywords import keyword_coverage_weighted
from .metrics.final import final_metrics
from .policy.claims import final_validate, validate_proposals, validate_resume
from .workflow.edits import (
    accepted_proposal,
    deterministic_summary,
    proposals_to_state,
    rebuild_skills,
    sanitize_state,
)

__all__ = [
    "accepted_proposal",
    "deterministic_summary",
    "final_metrics",
    "final_validate",
    "keyword_coverage_weighted",
    "proposals_to_state",
    "rebuild_skills",
    "sanitize_state",
    "validate_proposals",
    "validate_resume",
]
