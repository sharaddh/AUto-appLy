from __future__ import annotations

from ..base_resume import approved_skill_items, fact_index
from ..matching.keywords import _contextual_match, _norm, _phrase_in, keyword_coverage_weighted
from ..schemas import ValidationIssue, parse_issues
from .issues import _dedupe_issues, _entity_gaps, _issue, _semantic_issues


def _resume_evidence_text(resume: dict) -> str:
    parts: list[str] = [str(resume.get("summary", ""))]
    for item in resume.get("education", []) or []:
        if isinstance(item, dict):
            parts.extend(str(item.get(key, "")) for key in ("institution", "location", "degree", "dates"))
    for section in ("experience", "projects"):
        for item in resume.get(section, []) or []:
            if not isinstance(item, dict):
                continue
            parts.append(str(item.get("title") or item.get("name") or ""))
            parts.append(str(item.get("company") or ""))
            parts.append(str(item.get("dates") or ""))
            for bullet in item.get("bullets", []) or []:
                if isinstance(bullet, dict):
                    parts.append(str(bullet.get("text", "")))
    for group in resume.get("skills", []) or []:
        if isinstance(group, dict):
            parts.extend(str(item) for item in group.get("items", []) or [])
    for item in resume.get("achievements", []) or []:
        if isinstance(item, dict):
            parts.append(str(item.get("text", "")))
    return "\n".join(part for part in parts if part)


def _matches_phrase(text: str, phrase: str) -> bool:
    return _phrase_in(" " + _norm(text) + " ", phrase) or _contextual_match(text, phrase)


def _claim_target(resume: dict, phrase: str) -> str:
    if _matches_phrase(str(resume.get("summary", "")), phrase):
        return "summary"
    for section in ("experience", "projects"):
        for item in resume.get(section, []) or []:
            if not isinstance(item, dict):
                continue
            for bullet in item.get("bullets", []) or []:
                if isinstance(bullet, dict) and _matches_phrase(str(bullet.get("text", "")), phrase):
                    return str(bullet.get("id", ""))
    for item in resume.get("achievements", []) or []:
        if isinstance(item, dict) and _matches_phrase(str(item.get("text", "")), phrase):
            return str(item.get("id", ""))
    for group in resume.get("skills", []) or []:
        if isinstance(group, dict):
            for item in group.get("items", []) or []:
                if _matches_phrase(str(item), phrase):
                    return "skills"
    return ""


def _unsupported_jd_claims(resume: dict, base: dict, jd: dict) -> list[ValidationIssue]:
    if not jd:
        return []
    base_covered = set(keyword_coverage_weighted(jd, _resume_evidence_text(base)).get("covered", []))
    final_covered = keyword_coverage_weighted(jd, _resume_evidence_text(resume)).get("covered", [])
    issues: list[ValidationIssue] = []
    for phrase in final_covered:
        if phrase in base_covered:
            continue
        issues.append(
            _issue(
                "UNSUPPORTED_JD_CLAIM",
                "critical",
                _claim_target(resume, phrase),
                phrase,
                "JD requirement appears in the final resume without base-resume evidence",
            )
        )
    return issues


def validate_resume(resume: dict, base: dict, state: dict) -> list[ValidationIssue]:
    issues: list[ValidationIssue] = []
    facts = fact_index(base)
    skill_items = approved_skill_items(base)

    for section in ("education", "experience", "projects", "skills", "achievements"):
        if base.get(section) and not resume.get(section):
            issues.append(
                _issue(
                    "MISSING_SECTION",
                    "critical",
                    section,
                    reason="required section disappeared from the final resume",
                )
            )

    for key in ("name", "email", "phone"):
        if str(base.get("header", {}).get(key, "")) != str(resume.get("header", {}).get(key, "")):
            issues.append(
                _issue(
                    "CONTACT_ALTERED",
                    "critical",
                    "header",
                    key,
                    "contact details must be preserved exactly",
                )
            )

    if resume.get("summary") and resume["summary"] != base.get("summary", ""):
        gaps = _entity_gaps(resume["summary"], [facts["summary"]], base)
        for code, values in gaps.items():
            issues.append(_issue(code, "critical", "summary", ", ".join(values), "unsupported final summary claim"))
        issues.extend(_semantic_issues(base.get("summary", ""), resume["summary"], "summary"))

    proposals_by_target: dict[str, dict] = {}
    for proposal in state.get("edit_proposals") or []:
        if isinstance(proposal, dict) and proposal.get("status") not in ("rejected", "reverted"):
            proposals_by_target[str(proposal.get("target_id", ""))] = proposal

    for section in ("experience", "projects", "achievements"):
        for item in resume.get(section, []):
            bullets = (
                item["bullets"]
                if isinstance(item, dict) and isinstance(item.get("bullets"), list)
                else [item]
            )
            for bullet in bullets:
                bid = str(bullet.get("id", ""))
                original = facts.get(bid, {}).get("original_text", "")
                final_text = str(bullet.get("text", ""))
                if not original or final_text == original:
                    continue
                source_ids = list(proposals_by_target.get(bid, {}).get("source_fact_ids") or [])
                source_facts = [facts[s] for s in source_ids if s in facts]
                if not source_facts and bid in facts:
                    source_facts = [facts[bid]]
                gaps = _entity_gaps(final_text, source_facts, base)
                for code, values in gaps.items():
                    issues.append(
                        _issue(code, "critical", bid, ", ".join(values), "unsupported final bullet claim")
                    )
                issues.extend(_semantic_issues(original, final_text, bid))

    for group in resume.get("skills", []):
        for item in group.get("items", []):
            if _norm(item) not in skill_items:
                issues.append(
                    _issue("NEW_SKILL", "critical", "skills", str(item), "skill is not present in the base resume")
                )

    issues.extend(_unsupported_jd_claims(resume, base, state.get("jd") or {}))

    return _dedupe_issues(issues)


def final_validate(resume: dict, base: dict, state: dict) -> dict:
    issues: list[dict] = [
        issue
        for issue in (state.get("validation_issues") or [])
        if isinstance(issue, dict) and issue.get("severity") != "critical"
    ]
    for flag in state.get("verify", {}).get("hallucinations", []) or []:
        if not isinstance(flag, dict):
            continue
        issues.append(
            _issue(
                "LLM_FLAGGED_CLAIM",
                "warning",
                flag.get("location", ""),
                flag.get("claim", ""),
                flag.get("reason", "flagged by advisory LLM auditor"),
            ).model_dump()
        )
    issues += [i.model_dump() for i in validate_resume(resume, base, state)]
    parsed = parse_issues(issues)
    critical = [i for i in parsed if i.severity == "critical"]
    warnings = [i for i in parsed if i.severity == "warning"]
    blocked = bool(critical)
    return {
        "issues": [i.model_dump() for i in parsed],
        "blocked": blocked,
        "passed": not blocked,
        "status": "DRAFT — REVIEW REQUIRED" if blocked else "READY FOR HUMAN REVIEW",
        "critical_count": len(critical),
        "warning_count": len(warnings),
    }
