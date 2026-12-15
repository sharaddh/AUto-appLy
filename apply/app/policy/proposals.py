from __future__ import annotations

from ..base_resume import approved_skill_items, fact_index
from ..matching.keywords import _norm
from ..schemas import ValidationIssue, parse_proposals
from .issues import _dedupe_issues, _entity_gaps, _issue, _semantic_issues


def validate_proposals(raw_proposals, base: dict) -> list[ValidationIssue]:
    proposals, issues = parse_proposals(raw_proposals)
    facts = fact_index(base)
    skill_items = approved_skill_items(base)
    categories = {str(s.get("category", "")).strip().lower() for s in base.get("skills", [])}
    allowed_targets = set(facts) | {"summary", "skills", "achievements"}

    for proposal in proposals:
        target = proposal.target_id
        if target not in allowed_targets:
            issues.append(
                _issue("UNKNOWN_TARGET", "critical", target, reason="edit target does not exist")
            )
            continue

        sources = list(proposal.source_fact_ids)
        if not sources and target in facts:
            sources = [target]
        for sid in proposal.source_fact_ids:
            if sid not in facts:
                issues.append(
                    _issue("UNKNOWN_SOURCE_FACT", "critical", target, sid, "source fact id does not resolve")
                )
        if not proposal.source_fact_ids and target in ("summary", "skills"):
            issues.append(
                _issue(
                    "NO_SOURCE_FACTS",
                    "warning",
                    target,
                    reason="proposal did not declare source fact ids",
                )
            )
        source_facts = [facts[s] for s in sources if s in facts]

        if proposal.proposed_text:
            gaps = _entity_gaps(proposal.proposed_text, source_facts, base)
            for code, values in gaps.items():
                issues.append(
                    _issue(
                        code,
                        "critical",
                        target,
                        ", ".join(values),
                        f"{code} introduced by proposal",
                        proposal.source_fact_ids,
                    )
                )
            original = facts[target]["original_text"] if target in facts else ""
            issues.extend(_semantic_issues(original, proposal.proposed_text, target))
            fact = facts.get(target)
            if fact and fact.get("allowed_transformations"):
                allowed = set(fact["allowed_transformations"])
                allowed |= {"replace_summary", "replace_skills"}
                if proposal.change_type not in allowed:
                    issues.append(
                        _issue(
                            "DISALLOWED_TRANSFORMATION",
                            "warning",
                            target,
                            proposal.change_type,
                            "change type is not permitted for this fact",
                        )
                    )

        for group in proposal.proposed_skills or []:
            category = _norm(group.category)
            if category and category not in {_norm(c) for c in categories}:
                issues.append(
                    _issue(
                        "UNKNOWN_SKILL_CATEGORY",
                        "warning",
                        target,
                        group.category,
                        "skill category is not in the base resume",
                    )
                )
            for item in group.items:
                if _norm(item) not in skill_items:
                    issues.append(
                        _issue(
                            "NEW_SKILL",
                            "critical",
                            target,
                            item,
                            "skill is not present in the base resume",
                        )
                    )

    return _dedupe_issues(issues)
