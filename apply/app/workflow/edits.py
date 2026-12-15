from __future__ import annotations

from ..base_resume import approved_skill_items
from ..matching.keywords import _norm
from ..schemas import EditProposal, parse_proposals


def deterministic_summary(base: dict, target_role: str = "") -> str:
    if base.get("summary"):
        return base["summary"]
    experiences = base.get("experience") or []
    first = experiences[0] if experiences else {}
    title = str(first.get("title", "")).strip()
    company = str(first.get("company", "")).strip()
    role = str(target_role or "").strip()
    title_low = title.lower()
    role_low = role.lower()
    engineering_role = any(word in role_low for word in ("engineer", "developer", "software", "programmer"))
    engineering_title = any(word in title_low for word in ("engineer", "developer", "software", "programmer"))
    same_domain = not role or role_low in title_low or title_low in role_low or (
        engineering_role and engineering_title
    )

    lead = f"{title} at {company}".strip()
    if not title:
        lead = company
    elif not company:
        lead = title

    if not same_domain:
        return (
            f"{lead}. Seeking a {role} role; transferable strengths include "
            "analytical thinking, documentation, and structured problem-solving."
        )

    parts = [lead]
    if base.get("skills"):
        parts.append("skills include " + ", ".join(base["skills"][0].get("items", [])[:4]))
    return " ".join(parts).strip()


def rebuild_skills(base: dict, state: dict) -> list[dict]:
    approved = approved_skill_items(base)
    out: list[dict] = []
    for group in state.get("skills") or base.get("skills", []):
        if not isinstance(group, dict):
            continue
        items = [i for i in group.get("items", []) if _norm(i) in approved]
        if items:
            out.append({"category": group.get("category", ""), "items": items})
    return out or [dict(g) for g in base.get("skills", [])]


def sanitize_state(state: dict, base: dict, validation: dict) -> dict:
    issues = validation.get("issues") or []
    critical_targets = {
        str(i.get("target_id", ""))
        for i in issues
        if i.get("severity") == "critical" and i.get("target_id")
    }
    valid_proposals, _ = parse_proposals(state.get("edit_proposals") or [])
    proposals = [p.model_dump() for p in valid_proposals]
    rewrites = dict(state.get("bullet_rewrites") or {})
    summary = state.get("summary", "")
    skills = state.get("skills")
    target_role = str(state.get("role") or (state.get("jd") or {}).get("role") or "")
    actions: list[dict] = []
    reported: set[tuple] = set()

    for proposal in proposals:
        target = str(proposal.get("target_id", ""))
        if target not in critical_targets:
            continue
        proposal["status"] = "reverted"
        key = ("REVERT_PROPOSAL", target)
        if key not in reported:
            actions.append(
                {"code": "REVERT_PROPOSAL", "target_id": target, "action": "reverted unsupported edit"}
            )
            reported.add(key)
        if target == "summary":
            summary = deterministic_summary(base, target_role)
        elif target == "skills":
            skills = rebuild_skills(base, state)
        else:
            rewrites.pop(target, None)

    for issue in issues:
        if issue.get("severity") != "critical":
            continue
        code = str(issue.get("code", ""))
        target = str(issue.get("target_id", ""))
        if code == "NEW_SKILL" or (target == "skills" and code.startswith("NEW_")):
            skills = rebuild_skills(base, state)
            key = ("REBUILD_SKILLS", "skills")
            if key not in reported:
                actions.append(
                    {"code": code, "target_id": "skills", "action": "rebuilt from approved skills"}
                )
                reported.add(key)
        elif target == "summary":
            summary = deterministic_summary(base, target_role)
            key = ("REBUILD_SUMMARY", "summary")
            if key not in reported:
                actions.append(
                    {"code": code, "target_id": "summary", "action": "restored approved summary"}
                )
                reported.add(key)
        elif target in rewrites:
            rewrites.pop(target, None)
            key = ("REVERT_BULLET", target)
            if key not in reported:
                actions.append(
                    {"code": code, "target_id": target, "action": "reverted to base bullet"}
                )
                reported.add(key)

    return {
        "edit_proposals": proposals,
        "summary": summary,
        "skills": skills,
        "bullet_rewrites": rewrites,
        "sanitized": actions,
        "reverted_proposals": [p["target_id"] for p in proposals if p.get("status") == "reverted"],
    }


def proposals_to_state(proposals, fallback: dict | None = None) -> dict:
    valid, _ = parse_proposals(proposals)
    accepted = [p for p in valid if p.status in ("proposed", "accepted")]
    out: dict = {
        "edit_proposals": [p.model_dump() for p in valid],
        "summary": "",
        "skills": None,
        "bullet_rewrites": {},
    }
    for proposal in accepted:
        if proposal.target_id == "summary" and proposal.proposed_text:
            out["summary"] = proposal.proposed_text.strip()
        elif proposal.target_id == "skills" and proposal.proposed_skills:
            out["skills"] = [g.model_dump() for g in proposal.proposed_skills]
        elif proposal.proposed_text:
            out["bullet_rewrites"][proposal.target_id] = proposal.proposed_text.strip()
    if fallback:
        if not out["summary"]:
            out["summary"] = fallback.get("summary", "")
        if out["skills"] is None:
            out["skills"] = fallback.get("skills")
        for key, value in (fallback.get("bullet_rewrites") or {}).items():
            out["bullet_rewrites"].setdefault(key, value)
    return out


def accepted_proposal(proposal: EditProposal) -> bool:
    return proposal.status in ("proposed", "accepted")
