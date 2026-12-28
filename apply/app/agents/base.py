from __future__ import annotations

from collections.abc import Callable
from typing import Protocol

from ..base_resume import approved_skill_items, normalize_text
from ..llm import RecoverableLLMError
from ..validation import proposals_to_state, validate_proposals


class LLMClientLike(Protocol):
    def json(self, role: str, system: str, user: str, temperature: float | None = None) -> object: ...

    def text(self, role: str, system: str, user: str, temperature: float | None = None) -> str: ...

    def model_for(self, role: str) -> str: ...

    def call_summary(self) -> dict: ...


_BUZZWORDS = (
    "leverage", "spearheaded", "robust", "seamless", "cutting-edge", "delve", "pivotal",
    "foster", "tapestry", "testament", "synergy", "empower",
)


class AgentMixin:
    cfg: dict
    base: dict
    client: LLMClientLike
    pipeline_cfg: dict
    facts: dict
    allowed_ids: set[str]
    degraded_roles: list[str]
    log: Callable[[str], None]

    def _degrade(self, role: str, error: Exception) -> None:
        if role not in self.degraded_roles:
            self.degraded_roles.append(role)
        self.log(f"        -> {role}: deterministic fallback ({type(error).__name__})")

    def _safe_json(self, role: str, system: str, user: str, temperature: float, fallback: Callable[[], dict]) -> dict:
        try:
            data = self.client.json(role, system, user, temperature=temperature)
            return data if isinstance(data, dict) else {}
        except RecoverableLLMError as error:
            self._degrade(role, error)
            return fallback()

    def _safe_text(self, role: str, system: str, user: str, temperature: float, fallback: Callable[[], str]) -> str:
        try:
            return self.client.text(role, system, user, temperature=temperature).strip()
        except RecoverableLLMError as error:
            self._degrade(role, error)
            return fallback()

    def _sanitize_skills(self, skills) -> list[dict]:
        approved = approved_skill_items(self.base)
        out: list[dict] = []
        for group in skills or []:
            if not isinstance(group, dict):
                continue
            category = str(group.get("category", "")).strip()
            items = group.get("items")
            if not isinstance(items, list):
                continue
            clean: list[str] = []
            seen: set[str] = set()
            for item in items:
                value = str(item).strip()
                key = normalize_text(value)
                if key in approved and key not in seen:
                    seen.add(key)
                    clean.append(value)
            if category and clean:
                out.append({"category": category, "items": clean})
        return out

    def _selected_achievements(self, raw):
        if not isinstance(raw, list):
            return None
        valid = {achievement["id"] for achievement in self.base.get("achievements", [])}
        return [item for item in raw if item in valid]

    def _process_edits(self, data, fallback: dict | None = None) -> dict:
        raw = data.get("edit_proposals") if isinstance(data, dict) else None
        bits = proposals_to_state(raw or [], fallback)
        issues = validate_proposals(bits["edit_proposals"], self.base)
        bits["validation_issues"] = [issue.model_dump() for issue in issues]
        return bits

    def _merge_proposals(self, existing, incoming) -> list[dict]:
        merged: dict[str, dict] = {}
        for proposal in list(existing or []) + list(incoming or []):
            if not isinstance(proposal, dict):
                continue
            target = str(proposal.get("target_id", ""))
            if target:
                merged[target] = proposal
        return list(merged.values())

    def _score_payload(self, cov: dict, raw: dict | None = None) -> dict:
        raw = raw or {}
        return {
            "match_score": cov["percent"],
            "keyword_coverage": cov["percent"],
            "covered": cov["covered"],
            "missing": cov["missing"],
            "coverage": cov,
            "strengths": raw.get("strengths", cov["covered"][:5]),
            "issues": raw.get("issues", []),
            "reasoning": raw.get("reasoning", "deterministic weighted keyword coverage"),
            "model_assessment": {
                "model_match_score": None,
                "label": "LLM scoring disabled in zero-cost mode",
            },
        }

    def _fit(self, jd: dict, cov: dict) -> dict:
        return {
            "score": cov["percent"],
            "strengths": cov["covered"][:6],
            "gaps": cov["missing"][:8],
            "recommended_emphasis": cov["covered"][:4],
            "source": "deterministic",
        }

    def _ai_likeness(self, text: str) -> int:
        lower = text.lower()
        score = 5
        score += 11 * sum(lower.count(buzzword) for buzzword in _BUZZWORDS)
        score += 6 * lower.count("—")
        return min(100, score)

    def _fallback_cover(self, state: dict) -> str:
        name = self.base.get("header", {}).get("name", "Candidate")
        role = state.get("role") or state.get("jd", {}).get("role") or "this role"
        company = state.get("company") or state.get("jd", {}).get("company") or ""
        facts = [
            str(bullet.get("text") or "").strip()
            for section in ("experience", "projects")
            for entry in self.base.get(section, [])
            for bullet in entry.get("bullets", [])
            if bullet.get("text")
        ]
        terms = set(normalize_text(state.get("jd_text", "")).split())
        facts.sort(key=lambda line: len(terms.intersection(normalize_text(line).split())), reverse=True)
        examples = "".join(f"- {line}\n" for line in facts[:2])
        body = f"Two examples from my work are relevant here.\n\n{examples}\n" if examples else ""
        target = f"{role}" + (f" at {company}" if company else "")
        return (
            "Dear Hiring Manager,\n\n"
            f"I am applying for {target}. {body}"
            "I would welcome the chance to discuss how this experience can support your team.\n\n"
            f"Sincerely,\n{name}"
        )
