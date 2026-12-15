from __future__ import annotations

from ..base_resume import assemble, base_indexed_text, resume_to_text
from ..matching.evidence import build_evidence_map
from ..matching.fit import evaluate_fit_gate
from ..matching.jd_analyst import analyze_jd
from ..prompts import SYSTEM_LITE
from ..validation import keyword_coverage_weighted, validate_resume
from .base import AgentMixin


class AnalysisMixin(AgentMixin):
    def lite_analyze(self, state: dict) -> dict:
        self.log("[lite]              -> one LLM call for edit proposals; everything else deterministic")
        user = (
            "BASE RESUME (ONLY these facts may be used; bullet IDs in brackets):\n"
            + base_indexed_text(self.base)
            + "\n\nTARGET JOB DESCRIPTION:\n"
            + state["jd_text"]
        )
        data = self._safe_json(
            "lite",
            SYSTEM_LITE,
            user,
            0.2,
            lambda: {"edit_proposals": [], "achievements_selected": None},
        )

        jd = analyze_jd(
            state["jd_text"],
            str(state.get("role") or ""),
            str(state.get("company") or ""),
        )
        bits = self._process_edits(
            data,
            fallback={"summary": "", "skills": self.base.get("skills", []), "bullet_rewrites": {}},
        )
        selected = self._selected_achievements(data.get("achievements_selected"))
        assembled = assemble(self.base, {**bits, "achievements_selected": selected})
        text = resume_to_text(assembled)
        cov = keyword_coverage_weighted(jd, text)
        evidence = build_evidence_map(jd, self.base)
        gate = evaluate_fit_gate(jd, evidence, self.base)
        fit = self._fit(jd, cov)
        fit.update(
            {
                "verdict": gate["verdict"],
                "reasons": gate["reasons"],
                "blockers": gate["blockers"],
            }
        )
        deterministic = [issue.model_dump() for issue in validate_resume(assembled, self.base, bits)]

        return {
            **bits,
            "jd": jd,
            "role": state.get("role") or jd.get("role", ""),
            "company": state.get("company") or jd.get("company", ""),
            "fit": fit,
            "evidence_map": evidence,
            "fit_gate": gate,
            "verdict": gate["verdict"],
            "achievements_selected": selected,
            "score": self._score_payload(cov),
            "ats": {
                "notes": [f"Missing ATS terms: {', '.join(cov['missing'])}"] if cov["missing"] else [],
                "edit_proposals": [],
            },
            "humanize": {"ai_likeness": self._ai_likeness(text), "flagged": []},
            "verify": {
                "hallucinations": [],
                "grounded_score": 100 if not deterministic else 70,
                "verdict": "DETERMINISTIC",
                "deterministic_issues": deterministic,
            },
            "cover_letter": "",
            "iteration": 0,
            "llm_mode": getattr(self.client, "mode", "live-free"),
            "degraded_roles": list(self.degraded_roles),
            "estimated_api_cost_usd": 0.0,
        }

    def jd_analyst(self, state: dict) -> dict:
        self.log("[jd]                 -> deterministic JD analysis and hard blockers")
        jd = analyze_jd(
            state["jd_text"],
            str(state.get("role") or ""),
            str(state.get("company") or ""),
        )
        critical = int(jd.get("critical_blocker_count", 0) or 0)
        if critical:
            self.log(f"        -> {critical} critical JD blocker(s)")
        return {
            "jd": jd,
            "role": jd.get("role", ""),
            "company": jd.get("company", ""),
        }

    def parse_jd(self, state: dict) -> dict:
        return self.jd_analyst(state)

    def matcher(self, state: dict) -> dict:
        evidence = build_evidence_map(state.get("jd", {}) or {}, self.base)
        self.log(
            "[match]              -> evidence map "
            f"({evidence['must_strong']}/{evidence['must_total']} must-haves strong)"
        )
        return {"evidence_map": evidence}

    def fit_gate(self, state: dict) -> dict:
        jd = state.get("jd", {}) or {}
        evidence = state.get("evidence_map") or build_evidence_map(jd, self.base)
        gate = evaluate_fit_gate(jd, evidence, self.base)
        text = resume_to_text(assemble(self.base, state))
        cov = keyword_coverage_weighted(jd, text)
        fit = self._fit(jd, cov)
        fit.update(
            {
                "verdict": gate["verdict"],
                "reasons": gate["reasons"],
                "blockers": gate["blockers"],
            }
        )
        blocker_note = (
            " (" + ", ".join(gate["unsatisfied_critical"]) + ")"
            if gate.get("unsatisfied_critical")
            else ""
        )
        self.log(f"[gate]               -> {gate['verdict']}{blocker_note}")
        return {"fit": fit, "evidence_map": evidence, "fit_gate": gate, "verdict": gate["verdict"]}

    def evaluate_fit(self, state: dict) -> dict:
        evidence = state.get("evidence_map") or build_evidence_map(state.get("jd", {}) or {}, self.base)
        return self.fit_gate({**state, "evidence_map": evidence})

    def score(self, state: dict) -> dict:
        self.log("[score]              -> deterministic weighted keyword coverage")
        text = resume_to_text(assemble(self.base, state))
        cov = keyword_coverage_weighted(state.get("jd", {}) or {}, text)
        return {"score": self._score_payload(cov)}

    def ats(self, state: dict) -> dict:
        self.log("[ats]                -> deterministic missing-keyword notes")
        missing = state.get("score", {}).get("missing", []) or []
        notes = [f"Missing ATS term: {keyword}" for keyword in missing[:8]]
        return {"ats": {"notes": notes, "edit_proposals": []}}

    def humanize(self, state: dict) -> dict:
        self.log("[humanize]           -> deterministic AI-tell diagnostic")
        text = resume_to_text(assemble(self.base, state))
        return {"humanize": {"ai_likeness": self._ai_likeness(text), "flagged": []}}

    def verify(self, state: dict) -> dict:
        self.log("[verify]             -> deterministic evidence validation")
        resume = assemble(self.base, state)
        deterministic = [issue.model_dump() for issue in validate_resume(resume, self.base, state)]
        return {
            "verify": {
                "hallucinations": [],
                "grounded_score": 100 if not deterministic else 70,
                "verdict": "DETERMINISTIC",
                "deterministic_issues": deterministic,
            }
        }

    def decide(self, state: dict) -> dict:
        issues = list(state.get("validation_issues") or [])
        issues += list(state.get("verify", {}).get("deterministic_issues") or [])
        critical = [issue for issue in issues if isinstance(issue, dict) and issue.get("severity") == "critical"]
        coverage = state.get("score", {}).get("coverage") or {}
        score = int(coverage.get("percent", state.get("score", {}).get("match_score", 0)) or 0)
        iteration = int(state.get("iteration", 0))
        target = int(self.pipeline_cfg.get("target_match_score", 82))
        max_iterations = int(self.pipeline_cfg.get("max_iterations", 1))

        notes: list[str] = []
        for issue in critical:
            notes.append(
                f"Fix {issue.get('code', 'ISSUE')} at {issue.get('target_id', '?')}: "
                f"{issue.get('claim', '')} — {issue.get('reason', '')}"
            )
        for keyword in state.get("score", {}).get("missing", []) or []:
            notes.append(f"Add ATS keyword truthfully if supported by base facts: {keyword}")

        need = bool(critical) or (score < target and bool(notes))
        if need and iteration < max_iterations:
            self.log(f"        -> revise (match={score}, critical={len(critical)}, notes={len(notes)})")
            return {"should_revise": True, "revision_notes": notes, "iteration": iteration + 1}
        self.log(f"        -> accept (match={score}, critical={len(critical)})")
        return {"should_revise": False, "revision_notes": []}
