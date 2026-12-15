from __future__ import annotations

from ..base_resume import approved_skill_items, fact_index
from ..matching.keywords import _norm
from ..schemas import Evaluation


def final_metrics(resume: dict, base: dict, jd: dict, state: dict, coverage: dict, validation: dict) -> dict:
    approved = approved_skill_items(base)
    base_facts = fact_index(base)
    proposals = {
        str(p.get("target_id", "")): p
        for p in state.get("edit_proposals") or []
        if isinstance(p, dict)
    }
    final_texts: dict[str, str] = {}
    for item in resume.get("experience", []) + resume.get("projects", []):
        for bullet in item.get("bullets", []):
            final_texts[str(bullet.get("id", ""))] = str(bullet.get("text", ""))
    for item in resume.get("achievements", []):
        final_texts[str(item.get("id", ""))] = str(item.get("text", ""))

    claims_total = 0
    linked = 0
    if resume.get("summary"):
        claims_total += 1
        summary_claim = proposals.get("summary")
        if not summary_claim or summary_claim.get("source_fact_ids"):
            linked += 1
    for fact in base_facts.values():
        if fact["type"] not in ("experience_bullet", "project_bullet", "achievement"):
            continue
        claims_total += 1
        current = final_texts.get(fact["fact_id"])
        if current is None:
            continue
        claim = proposals.get(fact["fact_id"])
        if current == fact["original_text"] or (claim and claim.get("source_fact_ids")):
            linked += 1
    for group in resume.get("skills", []):
        for skill in group.get("items", []):
            claims_total += 1
            if _norm(skill) in approved:
                linked += 1

    statements = 0
    preserved = 0
    for fact in base_facts.values():
        if fact["type"] not in ("experience_bullet", "project_bullet", "achievement"):
            continue
        statements += 1
        current = final_texts.get(fact["fact_id"])
        if current is None:
            continue
        claim = proposals.get(fact["fact_id"])
        changed = current != fact["original_text"]
        if not changed or (
            claim
            and claim.get("status") in ("proposed", "accepted")
            and claim.get("source_fact_ids")
        ):
            preserved += 1

    required_total = int(coverage.get("required_total", 0) or 0)
    required_covered = int(coverage.get("required_covered", 0) or 0)
    evidence_fit = round(100 * required_covered / required_total) if required_total else 0
    evaluation = Evaluation(
        evidence_fit=float(evidence_fit),
        required_skill_coverage=float(evidence_fit),
        responsibility_alignment=float(coverage.get("percent", 0) or 0),
        logistics_fit=0.0,
        keyword_coverage=float(coverage.get("percent", 0) or 0),
        exact_phrase_matches=int(coverage.get("exact_matches", 0) or 0),
        alias_matches=int(coverage.get("alias_matches", 0) or 0),
        contextual_matches=int(coverage.get("contextual_matches", 0) or 0),
        weighted_score=float(coverage.get("percent", 0) or 0),
        status=validation.get("status", "DRAFT — REVIEW REQUIRED"),
    )
    return {
        "evidence_integrity": round(100 * linked / claims_total) if claims_total else 100,
        "unsupported_claim_count": int(validation.get("critical_count", 0) or 0),
        "required_requirement_evidence": evidence_fit,
        "keyword_coverage": int(coverage.get("percent", 0) or 0),
        "content_preservation": round(100 * preserved / statements) if statements else 100,
        "status": validation.get("status", "DRAFT — REVIEW REQUIRED"),
        "blocked": bool(validation.get("blocked")),
        "evaluation": evaluation.model_dump(),
        "model_assessment": (state.get("score", {}) or {}).get("model_assessment", {}),
    }
