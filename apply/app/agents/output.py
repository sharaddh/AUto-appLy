from __future__ import annotations

from ..base_resume import assemble, resume_to_text
from ..validation import final_metrics, final_validate, keyword_coverage_weighted
from .base import AgentMixin


class RenderMixin(AgentMixin):
    def render(self, state: dict) -> dict:
        from ..render import render_all

        self.log("[render]            -> writing .tex / .docx (+ pdf if available)")
        resume = assemble(self.base, state)
        cov = keyword_coverage_weighted(state.get("jd", {}) or {}, resume_to_text(resume))
        validation = state.get("validation") or final_validate(resume, self.base, state)
        metrics = final_metrics(resume, self.base, state.get("jd", {}) or {}, state, cov, validation)
        outputs = render_all(resume, state, self.cfg, self.base, cov, metrics, self.client)
        return {
            "final_resume": resume,
            "outputs": outputs,
            "final_metrics": outputs.get("metrics", metrics),
            "run_manifest": outputs.get("manifest", {}),
            "degraded_roles": list(self.degraded_roles),
            "estimated_api_cost_usd": 0.0,
        }
