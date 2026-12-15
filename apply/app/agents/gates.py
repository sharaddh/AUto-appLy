from __future__ import annotations

from ..base_resume import assemble, resume_to_text
from ..validation import final_validate, keyword_coverage_weighted, sanitize_state
from .base import AgentMixin


class GateMixin(AgentMixin):
    def sanitize(self, state: dict) -> dict:
        cleaned = dict(state)
        actions: list[dict] = []
        out: dict = {}
        for _ in range(3):
            resume = assemble(self.base, cleaned)
            validation = final_validate(resume, self.base, cleaned)
            if not validation["blocked"]:
                break
            out = sanitize_state(cleaned, self.base, validation)
            actions.extend(out["sanitized"])
            cleaned = {**cleaned, **out, "validation_issues": []}
        if not actions:
            self.log("[sanitize]          -> no deterministic issues requiring reversion")
            return {"sanitized": [], "validation_issues": validation["issues"]}
        self.log(
            "[sanitize]          -> "
            + (
                ", ".join(f"{item['code']}@{item['target_id']}" for item in actions)
                or "no exact target for flagged claims"
            )
        )
        post = final_validate(assemble(self.base, cleaned), self.base, cleaned)
        return {**out, "sanitized": actions, "validation_issues": post["issues"]}

    def final_validate_node(self, state: dict) -> dict:
        self.log("[validate]          -> final deterministic gate on assembled resume")
        resume = assemble(self.base, state)
        validation = final_validate(resume, self.base, state)
        coverage = keyword_coverage_weighted(state.get("jd") or {}, resume_to_text(resume))
        required_total = int(coverage.get("required_total", 0) or 0)
        gate = state.get("fit_gate") or {}
        skip = gate.get("verdict") == "SKIP" and not state.get("force")
        validation = dict(validation)
        validation["fit_verdict"] = gate.get("verdict", "")
        if validation["blocked"]:
            self.log(
                f"        -> BLOCKED: {validation['critical_count']} critical issue(s); "
                "export marked DRAFT — REVIEW REQUIRED"
            )
        elif skip:
            validation["status"] = "SKIP — NOT A FIT"
            validation["skip"] = True
            self.log("        -> fit gate SKIP; exporting base resume only for review")
        elif required_total and int(coverage.get("percent", 0) or 0) == 0:
            validation["status"] = "LOW MATCH — REVIEW REQUIRED"
            validation["low_match"] = True
            self.log(
                "        -> no required JD requirement is evidenced; "
                "export marked LOW MATCH — REVIEW REQUIRED"
            )
        else:
            self.log("        -> passed; export marked READY FOR HUMAN REVIEW")
        return {
            "validation": validation,
            "validation_issues": validation["issues"],
            "blocked": validation["blocked"],
            "llm_mode": getattr(self.client, "mode", "live-free"),
            "degraded_roles": list(self.degraded_roles),
            "estimated_api_cost_usd": 0.0,
        }
