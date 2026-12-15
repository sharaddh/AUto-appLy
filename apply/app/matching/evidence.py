from __future__ import annotations

from ..base_resume import build_facts
from .keywords import _alias_phrases, _contextual_match, _norm, _phrase_in

_STRENGTH = {"exact": 1.0, "alias": 0.9, "contextual": 0.5, "none": 0.0}
_STRONG = 0.75


def _match_type(text: str, phrase: str, alternatives=()) -> str:
    haystack = " " + _norm(text) + " "
    if _phrase_in(haystack, phrase):
        return "exact"
    if any(_phrase_in(haystack, alias) for alias in _alias_phrases(phrase, alternatives)):
        return "alias"
    if _contextual_match(text, phrase):
        return "contextual"
    return "none"


def _tier(section: str, strength: float) -> str:
    if strength >= 0.9 and (
        section.startswith("experience")
        or section.startswith("projects")
        or section == "skills"
    ):
        return "A"
    if strength >= 0.5:
        return "B"
    return "D"


def _importance(value: str) -> str:
    return "must" if value == "must_have" else "preferred" if value == "preferred" else "unknown"


def build_evidence_map(jd: dict, base: dict) -> dict:
    facts = [
        fact
        for fact in (base.get("facts") or build_facts(base))
        if isinstance(fact, dict) and fact.get("fact_id") != "header"
    ]
    rows: list[dict] = []

    for requirement in jd.get("requirements", []) or []:
        if not isinstance(requirement, dict):
            continue
        phrase = str(requirement.get("phrase") or requirement.get("canonical_skill") or "").strip()
        if not phrase:
            continue
        alternatives = list(requirement.get("alternatives") or [])
        matches: list[dict] = []
        for fact in facts:
            match_type = _match_type(
                str(fact.get("original_text", "")),
                phrase,
                alternatives,
            )
            strength = _STRENGTH[match_type]
            if not strength:
                continue
            section = str(fact.get("source_section", ""))
            matches.append(
                {
                    "fact_id": str(fact.get("fact_id", "")),
                    "section": section,
                    "tier": _tier(section, strength),
                    "strength": strength,
                    "match_type": match_type,
                    "evidence": str(fact.get("original_text", ""))[:180],
                }
            )

        matches.sort(key=lambda item: (-item["strength"], item["fact_id"]))
        best = matches[0] if matches else None
        rows.append(
            {
                "requirement_id": str(requirement.get("requirement_id", "")),
                "phrase": phrase,
                "importance": _importance(str(requirement.get("importance", "unknown"))),
                "category": str(requirement.get("category", "technical")),
                "strength": best["strength"] if best else 0.0,
                "tier": best["tier"] if best else "D",
                "match_type": best["match_type"] if best else "none",
                "fact_ids": list(dict.fromkeys(match["fact_id"] for match in matches)),
                "evidence": best["evidence"] if best else "",
            }
        )

    must = [row for row in rows if row["importance"] == "must"]
    preferred = [row for row in rows if row["importance"] == "preferred"]
    return {
        "requirements": rows,
        "must_total": len(must),
        "must_evidenced": sum(1 for row in must if row["strength"] > 0),
        "must_strong": sum(1 for row in must if row["strength"] >= _STRONG),
        "preferred_total": len(preferred),
        "preferred_evidenced": sum(1 for row in preferred if row["strength"] > 0),
        "preferred_strong": sum(1 for row in preferred if row["strength"] >= _STRONG),
        "source": "deterministic",
    }
