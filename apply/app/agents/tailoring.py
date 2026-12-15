from __future__ import annotations

import json

from ..base_resume import base_indexed_text
from ..prompts import SYSTEM_BULLETS, SYSTEM_SUMMARY
from ..workflow.edits import deterministic_summary
from ..workflow.strategy import build_strategy
from .base import AgentMixin


class TailoringMixin(AgentMixin):
    def strategist(self, state: dict) -> dict:
        strategy = build_strategy(
            state.get("jd", {}) or {},
            state.get("evidence_map", {}) or {},
            self.base,
            state,
        )
        self.log(
            "[strategy]           -> "
            f"{len(strategy['focus_terms'])} focus term(s), "
            f"{len(strategy['target_ids'])} edit target(s)"
        )
        return {
            "strategy": strategy,
            "achievements_selected": strategy["selected_achievements"],
            "skills": strategy["skills"],
        }

    def summary_writer(self, state: dict) -> dict:
        iteration = int(state.get("iteration", 0))
        strategy = state.get("strategy") or {}
        role = str(state.get("role") or (state.get("jd") or {}).get("role") or "")
        self.log(f"[summary]            -> LLM summary writer (pass {iteration + 1})")
        fallback_text = deterministic_summary(self.base, role)
        sources = ["summary", "skills"] + [
            str(target) for target in strategy.get("target_ids", [])[:4]
        ]
        fallback = {
            "edit_proposals": [
                {
                    "target_id": "summary",
                    "change_type": "replace_summary",
                    "source_fact_ids": list(dict.fromkeys(sources)),
                    "proposed_text": fallback_text,
                    "rationale": "deterministic summary fallback",
                }
            ]
            if fallback_text
            else []
        }
        user = "\n".join(
            [
                "BASE RESUME (facts and IDs):",
                base_indexed_text(self.base),
                "",
                "TARGET JD:",
                state.get("jd_text", ""),
                "",
                "STRATEGY (JSON):",
                json.dumps(strategy, ensure_ascii=False),
                "",
                "REVISION NOTES:",
                json.dumps(state.get("revision_notes") or [], ensure_ascii=False),
            ]
        )
        data = self._safe_json("summary", SYSTEM_SUMMARY, user, 0.2, lambda: fallback)
        raw = data.get("edit_proposals") if isinstance(data, dict) else None
        proposals = [
            item
            for item in (raw if isinstance(raw, list) else [])
            if isinstance(item, dict) and item.get("target_id") == "summary"
        ][:1]
        if not proposals:
            proposals = fallback["edit_proposals"]
        fallback_state = {
            "summary": state.get("summary", ""),
            "skills": state.get("skills") or self.base.get("skills", []),
            "bullet_rewrites": state.get("bullet_rewrites") or {},
        }
        bits = self._process_edits({"edit_proposals": proposals}, fallback=fallback_state)
        if not bits["summary"] and fallback["edit_proposals"]:
            bits = self._process_edits(fallback, fallback=fallback_state)
        return {
            "summary": bits["summary"],
            "edit_proposals": bits["edit_proposals"],
            "validation_issues": bits["validation_issues"],
        }

    def bullet_rewriter(self, state: dict) -> dict:
        iteration = int(state.get("iteration", 0))
        strategy = state.get("strategy") or {}
        allowed = set(str(strategy_id) for strategy_id in strategy.get("target_ids", []))
        self.log(f"[bullets]            -> LLM bullet rewriter (pass {iteration + 1})")
        user = "\n".join(
            [
                "BASE RESUME (the ONLY facts you may use):",
                base_indexed_text(self.base),
                "",
                "TARGET JD:",
                state.get("jd_text", ""),
                "",
                "STRATEGY (JSON):",
                json.dumps(strategy, ensure_ascii=False),
                "",
                "REVISION NOTES:",
                json.dumps(state.get("revision_notes") or [], ensure_ascii=False),
            ]
        )
        data = self._safe_json(
            "bullets",
            SYSTEM_BULLETS,
            user,
            0.2,
            lambda: {"edit_proposals": []},
        )
        raw = data.get("edit_proposals") if isinstance(data, dict) else None
        proposals = [
            item
            for item in (raw if isinstance(raw, list) else [])
            if isinstance(item, dict)
            and str(item.get("target_id", "")) in allowed
            and item.get("target_id") not in ("summary", "skills")
        ]
        bits = self._process_edits(
            {"edit_proposals": proposals},
            fallback={
                "summary": state.get("summary", ""),
                "skills": state.get("skills") or self.base.get("skills", []),
                "bullet_rewrites": state.get("bullet_rewrites") or {},
            },
        )
        bits["edit_proposals"] = self._merge_proposals(
            state.get("edit_proposals"),
            bits["edit_proposals"],
        )
        bits["summary"] = state.get("summary") or bits["summary"]
        bits["skills"] = state.get("skills") or bits["skills"]
        bits["achievements_selected"] = (
            state.get("achievements_selected") or strategy.get("selected_achievements")
        )
        bits["validation_issues"] = list(state.get("validation_issues") or []) + list(
            bits["validation_issues"]
        )
        return bits

    def tailor(self, state: dict) -> dict:
        merged = dict(state)
        for method in (self.strategist, self.summary_writer, self.bullet_rewriter):
            merged = {**merged, **method(merged)}
        keys = (
            "strategy",
            "summary",
            "skills",
            "bullet_rewrites",
            "achievements_selected",
            "edit_proposals",
            "validation_issues",
        )
        return {key: merged.get(key) for key in keys if key in merged}
