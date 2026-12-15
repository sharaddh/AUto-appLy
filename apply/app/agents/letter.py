from __future__ import annotations

from ..base_resume import resume_to_text
from ..prompts import SYSTEM_COVER
from .base import AgentMixin


class LetterMixin(AgentMixin):
    def cover_letter(self, state: dict) -> dict:
        if not self.pipeline_cfg.get("produce_cover_letter", True) or state.get("blocked"):
            return {"cover_letter": ""}
        self.log("[cover]              -> LLM cover letter")
        user = (
            "RESUME FACTS:\n"
            + resume_to_text(self.base)
            + "\n\nJD:\n"
            + state["jd_text"]
            + f"\n\nTARGET ROLE: {state.get('role', '')} at {state.get('company', '')}"
        )
        text = self._safe_text(
            "cover_letter",
            SYSTEM_COVER,
            user,
            0.3,
            lambda: self._fallback_cover(state),
        )
        return {
            "cover_letter": text,
            "degraded_roles": list(self.degraded_roles),
            "estimated_api_cost_usd": 0.0,
        }
