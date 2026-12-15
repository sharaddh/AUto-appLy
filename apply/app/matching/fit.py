from __future__ import annotations

from ..base_resume import build_facts
from .keywords import _norm


def _base_text(base: dict) -> str:
    parts = [
        str(fact.get("original_text", ""))
        for fact in (base.get("facts") or build_facts(base))
        if isinstance(fact, dict) and fact.get("fact_id") != "header"
    ]
    return " " + _norm(" ".join(parts)) + " "


def _blocker_satisfied(blocker: dict, base_text: str) -> bool:
    kind = str(blocker.get("kind", ""))
    phrase = _norm(str(blocker.get("phrase", "")))
    if kind == "language":
        return bool(phrase) and f" {phrase} " in base_text
    if kind == "authorization":
        return any(
            hint in base_text
            for hint in ("authorized to work", "work authorization", "citizen", "permanent resident")
        )
    if kind == "clearance":
        return "clearance" in base_text
    if kind == "certification":
        return "certification" in base_text or "certified" in base_text or "license" in base_text
    if kind == "location":
        return "relocation" in base_text or "open to relocate" in base_text
    return True


def evaluate_fit_gate(jd: dict, evidence: dict, base: dict) -> dict:
    base_text = _base_text(base)
    blockers: list[dict] = []
    for blocker in jd.get("blockers", []) or []:
        if not isinstance(blocker, dict):
            continue
        item = dict(blocker)
        item["satisfied"] = _blocker_satisfied(item, base_text)
        blockers.append(item)

    unsatisfied_critical = [
        blocker
        for blocker in blockers
        if blocker.get("severity") == "critical" and not blocker.get("satisfied")
    ]
    must_total = int(evidence.get("must_total", 0) or 0)
    must_strong = int(evidence.get("must_strong", 0) or 0)
    must_evidenced = int(evidence.get("must_evidenced", 0) or 0)
    preferred_total = int(evidence.get("preferred_total", 0) or 0)
    preferred_strong = int(evidence.get("preferred_strong", 0) or 0)
    must_strength = must_strong / must_total if must_total else 0.0
    must_evidence = must_evidenced / must_total if must_total else 0.0

    missing_must = [
        row["phrase"]
        for row in evidence.get("requirements", []) or []
        if row.get("importance") == "must" and float(row.get("strength", 0) or 0) < 0.75
    ]
    missing_preferred = [
        row["phrase"]
        for row in evidence.get("requirements", []) or []
        if row.get("importance") == "preferred" and float(row.get("strength", 0) or 0) < 0.75
    ]

    reasons: list[str] = []
    for blocker in unsatisfied_critical:
        reasons.append(str(blocker.get("reason") or blocker.get("phrase")))
    if missing_must:
        reasons.append("Missing must-have evidence: " + ", ".join(missing_must[:6]))

    if unsatisfied_critical:
        verdict = "SKIP"
    elif must_total >= 3 and must_strength < 0.34:
        verdict = "SKIP"
        reasons.append(
            f"Only {must_strong}/{must_total} must-haves have strong evidence"
        )
    elif must_total == 0:
        verdict = "STRETCH"
        reasons.append("No explicit must-have requirements were extracted")
    elif must_strength < 0.75 or missing_must:
        verdict = "STRETCH"
    else:
        verdict = "APPLY"

    return {
        "verdict": verdict,
        "reasons": reasons,
        "blockers": blockers,
        "unsatisfied_critical": [str(item.get("phrase", "")) for item in unsatisfied_critical],
        "missing_must": missing_must,
        "missing_preferred": missing_preferred,
        "scores": {
            "must_total": must_total,
            "must_evidenced": must_evidenced,
            "must_strong": must_strong,
            "must_strength_percent": round(100 * must_strength),
            "must_evidence_percent": round(100 * must_evidence),
            "preferred_total": preferred_total,
            "preferred_strong": preferred_strong,
        },
        "source": "deterministic",
    }
