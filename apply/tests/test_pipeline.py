from __future__ import annotations

import json
import time
from pathlib import Path

from app.base_resume import build_facts
from app.graph import build_graph
from app.nodes import Pipeline


class FakeClient:
    def __init__(self):
        self.roles: list[str] = []
        self.accounts = [{"name": "fake"}]
        self._started = time.time()

    def model_for(self, role: str) -> str:
        return "fake/model"

    def call_summary(self) -> dict:
        return {
            "total": len(self.roles),
            "by_category": {"success": len(self.roles)},
            "by_model": {"fake/model": len(self.roles)},
            "by_account": {"fake": len(self.roles)},
            "calls": [],
            "estimated_cost_usd": 0.0,
            "billing": "free",
        }

    def json(self, role: str, system: str, user: str, temperature=None):
        self.roles.append(role)
        if role == "parse_jd":
            return {
                "role": "Backend Engineer",
                "company": "Acme",
                "seniority": "Mid",
                "must_have_skills": ["Python", "REST APIs"],
                "nice_to_have_skills": ["Kubernetes"],
                "ats_keywords": ["Python", "REST APIs", "Docker", "Kubernetes"],
                "requirements": [
                    {
                        "requirement_id": "req_001",
                        "phrase": "Python",
                        "importance": "must_have",
                        "alternatives": [],
                    }
                ],
            }
        if role == "evaluate_fit":
            return {"score": 70, "strengths": ["Python"], "gaps": ["Kubernetes"]}
        if role in {"tailor", "bullets"}:
            return {
                "edit_proposals": [
                    {
                        "target_id": "ach_b0",
                        "change_type": "rephrase",
                        "source_fact_ids": ["ach_b0"],
                        "proposed_text": "Winner at PUCode Hackathon 2024",
                        "rationale": "test inflation",
                    },
                    {
                        "target_id": "exp0_b0",
                        "change_type": "rephrase",
                        "source_fact_ids": ["exp0_b0"],
                        "proposed_text": "Delivered 15+ REST API endpoints in Python",
                        "rationale": "stronger verb",
                    },
                ],
                "achievements_selected": ["ach_b0"],
            }
        if role == "score":
            return {
                "match_score": 99,
                "strengths": ["Python"],
                "issues": ["Kubernetes missing"],
                "reasoning": "model opinion",
            }
        if role == "ats":
            return {
                "notes": ["Kubernetes is not supported by the base resume"],
                "edit_proposals": [
                    {
                        "target_id": "skills",
                        "change_type": "replace_skills",
                        "source_fact_ids": ["skills"],
                        "proposed_skills": [
                            {"category": "Languages", "items": ["Python", "JavaScript", "Kubernetes"]}
                        ],
                        "rationale": "attempted keyword insertion",
                    }
                ],
            }
        if role == "humanize":
            return {
                "ai_likeness": 95,
                "flagged": [],
                "edit_proposals": [],
            }
        if role == "verify":
            return {"hallucinations": [], "grounded_score": 100, "verdict": "GROUNDED"}
        return {}

    def text(self, role: str, system: str, user: str, temperature=None) -> str:
        self.roles.append(role)
        return "Dear Hiring Manager, my Python work at Acme is relevant. Sincerely, Test Candidate"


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


def test_full_graph_blocks_false_claims_and_writes_artifacts(tmp_path):
    cfg = {
        "pipeline": {
            "lite_mode": False,
            "max_iterations": 1,
            "target_match_score": 100,
            "produce_cover_letter": True,
        },
        "models": {"default": "fake/model"},
        "agent_accounts": {},
        "paths": {"output_dir": str(tmp_path)},
        "parameters": {},
    }
    client = FakeClient()
    pipeline = Pipeline(cfg, make_base(), client, logger=lambda _message: None)
    final = build_graph(pipeline).invoke(
        {
            "jd_text": "We need a Backend Engineer with Python, REST APIs, Docker and Kubernetes.",
            "role": "Backend Engineer",
            "company": "Acme",
            "iteration": 0,
            "revision_notes": [],
        }
    )

    assert final["validation"]["blocked"] is False
    assert final["final_metrics"]["unsupported_claim_count"] == 0
    assert final["final_metrics"]["model_assessment"]["model_match_score"] is None
    assert final["final_metrics"]["keyword_coverage"] != 99
    assert final["final_resume"]["achievements"][0]["text"].startswith("Runner-Up")
    assert all(
        group["items"] == ["Python", "JavaScript"] or group["items"] == ["AWS"]
        for group in final["final_resume"]["skills"]
    )

    outputs = final["outputs"]
    out_dir = Path(outputs["dir"])
    report = json.loads((out_dir / "report.json").read_text(encoding="utf-8"))
    manifest = json.loads((out_dir / "run_manifest.json").read_text(encoding="utf-8"))
    assert "deterministic_metrics" in report
    assert "model_assessment" in report
    assert "input_hashes" in manifest
    assert manifest["llm_calls"]["total"] > 0
    assert manifest["estimated_api_cost_usd"] == 0.0
    assert set(client.roles) <= {"summary", "bullets", "cover_letter"}
    assert len(client.roles) <= 5
