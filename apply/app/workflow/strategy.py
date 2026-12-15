from __future__ import annotations

from ..matching.keywords import _norm


def _bullet_order(base: dict) -> list[str]:
    ids: list[str] = []
    for section in ("experience", "projects"):
        for item in base.get(section, []) or []:
            if not isinstance(item, dict):
                continue
            for bullet in item.get("bullets", []) or []:
                if isinstance(bullet, dict) and bullet.get("id"):
                    ids.append(str(bullet["id"]))
    return ids


def _achievement_items(base: dict) -> list[dict]:
    return [item for item in base.get("achievements", []) or [] if isinstance(item, dict)]


def _achievement_score(item: dict, focus_terms: list[str]) -> int:
    text = _norm(item.get("text", ""))
    return sum(1 for term in focus_terms if _norm(term) and _norm(term) in text)


def _ranked_targets(evidence: dict, base: dict, achievements: list[str]) -> list[str]:
    order = _bullet_order(base)
    index = {bulletin: position for position, bulletin in enumerate(order)}
    scores: dict[str, float] = {}
    for row in evidence.get("requirements", []) or []:
        strength = float(row.get("strength", 0) or 0)
        if strength < 0.75:
            continue
        weight = 1.0 if row.get("importance") == "must" else 0.5
        for fact_id in row.get("fact_ids", []) or []:
            fact_id = str(fact_id)
            if fact_id in index:
                scores[fact_id] = scores.get(fact_id, 0.0) + weight * strength
    ranked = sorted(scores, key=lambda fact_id: (-scores[fact_id], index[fact_id]))
    selected = ranked[:6]
    for achievement in achievements:
        if achievement not in selected and len(selected) < 8:
            selected.append(achievement)
    return selected


def _reorder_skills(base: dict, focus_terms: list[str]) -> list[dict]:
    focus = {_norm(term) for term in focus_terms}
    groups: list[dict] = []
    for group in base.get("skills", []) or []:
        if not isinstance(group, dict):
            continue
        items = [str(item) for item in group.get("items", []) or [] if str(item).strip()]
        ordered = sorted(
            enumerate(items),
            key=lambda pair: (0 if _norm(pair[1]) in focus else 1, pair[0]),
        )
        groups.append(
            {
                "category": str(group.get("category", "")),
                "items": [item for _, item in ordered],
            }
        )
    return groups or [dict(group) for group in base.get("skills", []) or []]


def build_strategy(jd: dict, evidence: dict, base: dict, state: dict | None = None) -> dict:
    state = state or {}
    rows = [row for row in evidence.get("requirements", []) or [] if isinstance(row, dict)]
    focus_rows = sorted(
        [row for row in rows if float(row.get("strength", 0) or 0) >= 0.75],
        key=lambda row: (
            0 if row.get("importance") == "must" else 1,
            -float(row.get("strength", 0) or 0),
            str(row.get("phrase", "")).lower(),
        ),
    )
    focus_terms = [
        _norm(row.get("phrase", "")) for row in focus_rows[:8] if _norm(row.get("phrase", ""))
    ]
    missing_must = [str(term) for term in evidence.get("missing_must") or []]
    missing_preferred = [str(term) for term in evidence.get("missing_preferred") or []]
    if not missing_must:
        missing_must = [
            str(row.get("phrase", ""))
            for row in rows
            if row.get("importance") == "must" and float(row.get("strength", 0) or 0) < 0.75
        ]
    if not missing_preferred:
        missing_preferred = [
            str(row.get("phrase", ""))
            for row in rows
            if row.get("importance") == "preferred" and float(row.get("strength", 0) or 0) < 0.75
        ]

    achievements = _achievement_items(base)
    ranked_achievements = sorted(
        enumerate(achievements),
        key=lambda pair: (-_achievement_score(pair[1], focus_terms), pair[0]),
    )
    selected_achievements = [
        str(item.get("id", ""))
        for _, item in ranked_achievements[: min(5, len(achievements))]
        if item.get("id")
    ]
    target_ids = _ranked_targets(evidence, base, selected_achievements)

    return {
        "focus_terms": focus_terms,
        "summary_focus": focus_terms[:3],
        "target_ids": target_ids,
        "selected_achievements": selected_achievements,
        "skills": _reorder_skills(base, focus_terms),
        "missing_must": missing_must,
        "missing_preferred": missing_preferred,
        "avoid_claims": list(dict.fromkeys(missing_must + missing_preferred)),
        "revision_notes": list(state.get("revision_notes") or []),
        "role": str(state.get("role") or jd.get("role") or ""),
        "source": "deterministic",
    }
