from __future__ import annotations

from app.base_resume import build_facts
from app.validation import (
    deterministic_summary,
    final_validate,
    keyword_coverage_weighted,
    sanitize_state,
    validate_proposals,
)


def make_base() -> dict:
    base = {
        "header": {
            "name": "Test Candidate",
            "phone": "+1 555 0100",
            "email": "test@example.com",
            "links": [],
        },
        "summary": "",
        "education": [
            {
                "institution": "Test University",
                "location": "City",
                "degree": "B.Tech",
                "dates": "2020 - 2024",
            }
        ],
        "experience": [
            {
                "title": "Backend Engineer",
                "company": "Acme",
                "dates": "Jan 2024 - Present",
                "bullets": [
                    {
                        "id": "exp0_b0",
                        "text": "Built 15+ REST API endpoints in Python for Acme services",
                    }
                ],
            }
        ],
        "projects": [
            {
                "name": "Event App",
                "tech": "React, Node.js",
                "links": [],
                "bullets": [
                    {"id": "proj0_b0", "text": "Engineered a full-stack event app with React"}
                ],
            }
        ],
        "skills": [
            {"category": "Languages", "items": ["Python", "JavaScript"]},
            {"category": "Cloud", "items": ["AWS"]},
        ],
        "achievements": [
            {"id": "ach_b0", "text": "Runner-Up at PUCode Hackathon 2024"}
        ],
    }
    base["facts"] = build_facts(base)
    return base


def proposal(target, text, sources=None, change_type="rephrase") -> dict:
    return {
        "target_id": target,
        "change_type": change_type,
        "source_fact_ids": sources or [target],
        "proposed_text": text,
        "rationale": "test",
    }


def test_runner_up_cannot_become_winner():
    base = make_base()
    issues = validate_proposals(
        [proposal("ach_b0", "Winner at PUCode Hackathon 2024")], base
    )
    codes = {(i.code, i.severity) for i in issues}
    assert ("CONFLICTING_CLAIM", "critical") in codes


def test_invented_technology_is_blocked():
    base = make_base()
    issues = validate_proposals(
        [proposal("exp0_b0", "Built 15+ REST API endpoints using TensorFlow")], base
    )
    assert any(i.code == "NEW_TECHNOLOGY" and i.severity == "critical" for i in issues)


def test_altered_metric_is_blocked():
    base = make_base()
    issues = validate_proposals(
        [proposal("exp0_b0", "Built 25+ REST API endpoints in Python")], base
    )
    assert any(i.code == "NEW_METRIC" and i.severity == "critical" for i in issues)


def test_missing_sections_block_export():
    base = make_base()
    from app.base_resume import assemble

    resume = assemble(base, {})
    resume["achievements"] = []
    resume["skills"] = []
    validation = final_validate(resume, base, {})
    assert validation["blocked"] is True
    assert any(i["code"] == "MISSING_SECTION" for i in validation["issues"])


def test_skill_substring_is_not_treated_as_grounded():
    base = make_base()
    skills_proposal = {
        "target_id": "skills",
        "change_type": "replace_skills",
        "source_fact_ids": ["skills"],
        "proposed_skills": [{"category": "Languages", "items": ["Java"]}],
        "rationale": "test",
    }
    issues = validate_proposals([skills_proposal], base)
    assert any(i.code == "NEW_SKILL" and i.claim == "Java" for i in issues)


def test_sanitizer_reverts_only_the_flagged_target():
    from app.base_resume import assemble

    base = make_base()
    bad = proposal("ach_b0", "Winner at PUCode Hackathon 2024")
    good = proposal("exp0_b0", "Delivered 15+ REST API endpoints in Python")
    state = {
        "edit_proposals": [bad, good],
        "summary": "",
        "skills": base["skills"],
        "bullet_rewrites": {
            "ach_b0": bad["proposed_text"],
            "exp0_b0": good["proposed_text"],
        },
    }
    validation = final_validate(assemble(base, state), base, state)
    cleaned = sanitize_state(state, base, validation)
    statuses = {p["target_id"]: p["status"] for p in cleaned["edit_proposals"]}
    final_resume = assemble(base, cleaned)
    assert statuses["ach_b0"] == "reverted"
    assert statuses["exp0_b0"] != "reverted"
    assert final_resume["achievements"][0]["text"] == "Runner-Up at PUCode Hackathon 2024"


def test_deterministic_summary_frames_cross_domain_role_without_fabricating_employers():
    base = make_base()
    summary = deterministic_summary(base, "Trade Operations Specialist")
    assert "Backend Engineer at Acme" in summary
    assert "Seeking a Trade Operations Specialist role" in summary
    assert "structured problem-solving" in summary


def test_deterministic_summary_keeps_technical_skills_for_engineering_role():
    base = make_base()
    summary = deterministic_summary(base, "Backend Engineer")
    assert "skills include Python, JavaScript" in summary


def test_jd_claim_without_base_evidence_is_blocked():
    from app.base_resume import assemble

    base = make_base()
    jd = {
        "ats_keywords": ["Import & Export Operations"],
        "must_have_skills": ["Import & Export Operations"],
        "requirements": [
            {
                "requirement_id": "req_001",
                "phrase": "Import & Export Operations",
                "canonical_skill": "Import & Export Operations",
                "importance": "must_have",
                "alternatives": [],
            }
        ],
    }
    resume = assemble(
        base,
        {"summary": "Software engineer with hands-on Import & Export Operations experience."},
    )
    validation = final_validate(resume, base, {"jd": jd})
    assert validation["blocked"] is True
    assert any(
        i["code"] == "UNSUPPORTED_JD_CLAIM" and i["target_id"] == "summary"
        for i in validation["issues"]
    )


def test_weighted_keyword_coverage_uses_aliases():
    jd = {
        "ats_keywords": ["JS", "AWS"],
        "must_have_skills": ["JS"],
        "nice_to_have_skills": ["AWS"],
        "requirements": [
            {
                "requirement_id": "req_001",
                "phrase": "JS",
                "canonical_skill": "javascript",
                "importance": "must_have",
                "alternatives": ["JavaScript"],
            }
        ],
    }
    coverage = keyword_coverage_weighted(jd, "Strong JavaScript and AWS experience")
    assert coverage["required_covered"] == 1
    assert coverage["alias_matches"] >= 1
    assert coverage["percent"] >= 90
