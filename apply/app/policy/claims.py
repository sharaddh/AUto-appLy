"""Compatibility facade for claim-level validation."""

from __future__ import annotations

from .proposals import validate_proposals
from .resume import final_validate, validate_resume

__all__ = ["final_validate", "validate_proposals", "validate_resume"]
