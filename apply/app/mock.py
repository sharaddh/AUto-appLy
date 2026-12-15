from __future__ import annotations

import re
import time

from .jd import extract_jd

_BULLET_RE = re.compile(r"^\s*\[(exp\d+_b\d+|proj\d+_b\d+|ach_b\d+)\]\s*(.+)$", re.MULTILINE)


class MockLLMClient:
    def __init__(self, cfg: dict | None = None):
        self.cfg = cfg or {}
        self.accounts = [{"name": "mock"}]
        self.mode = "mock"
        self._started = time.time()
        self.calls: list[dict] = []

    def model_for(self, role: str) -> str:
        return "mock/fixture-v1"

    def call_summary(self) -> dict:
        by_model: dict[str, int] = {}
        for call in self.calls:
            by_model[call["model"]] = by_model.get(call["model"], 0) + 1
        return {
            "total": len(self.calls),
            "by_category": {"success": len(self.calls)},
            "by_model": by_model,
            "by_account": {"mock": len(self.calls)},
            "calls": list(self.calls),
            "estimated_cost_usd": 0.0,
            "billing": "mock",
        }

    def _record(self, role: str) -> None:
        self.calls.append(
            {
                "role": role,
                "model": self.model_for(role),
                "account": "mock",
                "attempt": 1,
                "category": "success",
                "latency_ms": 0,
                "ts": time.time(),
                "estimated_cost_usd": 0.0,
            }
        )

    def _edits(self, user: str) -> dict:
        proposals = []
        for target, text in _BULLET_RE.findall(user):
            clean = text.strip()
            if not clean:
                continue
            proposals.append(
                {
                    "target_id": target,
                    "change_type": "rephrase",
                    "source_fact_ids": [target],
                    "proposed_text": clean,
                    "rationale": "deterministic fixture preserves the source fact verbatim",
                }
            )
        return {
            "edit_proposals": proposals[:4],
            "achievements_selected": [
                target for target, _text in _BULLET_RE.findall(user) if target.startswith("ach_")
            ][:5],
        }

    def json(self, role: str, system: str, user: str, temperature: float | None = None) -> dict:
        self._record(role)
        if role in {"lite", "tailor", "bullets"}:
            return self._edits(user)
        if role == "parse_jd":
            return extract_jd(user)
        if role == "score":
            return {}
        if role in {"ats", "humanize", "verify"}:
            return {"notes": [], "ai_likeness": 0, "flagged": [], "hallucinations": []}
        return {}

    def text(self, role: str, system: str, user: str, temperature: float | None = None) -> str:
        self._record(role)
        first_line = next((line.strip() for line in user.splitlines() if line.strip()), "")
        name = first_line.split("|")[0].strip() or "Candidate"
        role_match = re.search(r"TARGET ROLE:\s*(.+)$", user, re.MULTILINE)
        target = role_match.group(1).strip() if role_match else "this role"
        return (
            "Dear Hiring Manager,\n\n"
            f"I am applying for {target}. My background in the attached resume is directly "
            "relevant to the role, and I would welcome the chance to discuss how I can contribute.\n\n"
            f"Sincerely,\n{name}"
        )
