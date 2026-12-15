from __future__ import annotations

import re

from ..base_resume import approved_skill_items, extract_entities
from ..schemas import ValidationIssue

_ENTITY_CODES = {
    "metrics": "NEW_METRIC",
    "dates": "NEW_DATE",
    "employers": "NEW_EMPLOYER",
    "titles": "NEW_TITLE",
    "certifications_awards": "NEW_CREDENTIAL",
    "technologies": "NEW_TECHNOLOGY",
}


def _merge_entities(facts) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for fact in facts:
        for kind, values in (fact.get("entities") or {}).items():
            out.setdefault(kind, set()).update(str(v).lower() for v in values)
    return out


def _entity_gaps(text: str, facts, base: dict) -> dict[str, list[str]]:
    proposed = extract_entities(text)
    approved = _merge_entities(facts)
    skill_items = approved_skill_items(base)
    gaps: dict[str, list[str]] = {}
    for kind, code in _ENTITY_CODES.items():
        allowed = set(approved.get(kind, set()))
        if kind == "technologies":
            allowed |= skill_items
        new = [v for v in proposed.get(kind, []) if str(v).lower() not in allowed]
        if new:
            gaps[code] = sorted({str(v) for v in new})
    return gaps


def _issue(code, severity, target_id="", claim="", reason="", sources=()) -> ValidationIssue:
    return ValidationIssue(
        code=code,
        severity=severity,
        target_id=str(target_id or ""),
        claim=str(claim or "")[:500],
        reason=str(reason or "")[:500],
        source_fact_ids=[str(s) for s in sources],
    )


def _semantic_issues(original: str, proposed: str, target_id: str) -> list[ValidationIssue]:
    old = original.lower()
    new = proposed.lower()
    out: list[ValidationIssue] = []
    if ("runner-up" in old or "runner up" in old) and "winner" in new and "runner-up" not in new:
        out.append(
            _issue(
                "CONFLICTING_CLAIM",
                "critical",
                target_id,
                proposed,
                "runner-up was upgraded to winner",
            )
        )
    if re.search(r"\b(assisted|contributed|participated|supported)\b", old) and re.search(
        r"\b(led|spearheaded|owned|directed)\b", new
    ):
        out.append(
            _issue(
                "SCOPE_INFLATION",
                "warning",
                target_id,
                proposed,
                "ownership language is stronger than the source bullet",
            )
        )
    if re.search(r"\b(world-class|best-in-class|unparalleled|expert)\b", new) and not re.search(
        r"\b(world-class|best-in-class|unparalleled|expert)\b", old
    ):
        out.append(
            _issue(
                "UNSUPPORTED_SUPERLATIVE",
                "warning",
                target_id,
                proposed,
                "superlative is not supported by the source bullet",
            )
        )
    return out


def _dedupe_issues(issues) -> list[ValidationIssue]:
    out: list[ValidationIssue] = []
    seen: set[tuple] = set()
    for item in issues:
        key = (item.code, item.target_id, item.claim)
        if key not in seen:
            seen.add(key)
            out.append(item)
    return out
