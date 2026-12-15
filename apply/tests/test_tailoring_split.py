from __future__ import annotations

from test_pipeline import make_base

from app.nodes import Pipeline
from app.workflow.strategy import build_strategy


class ScriptedClient:
    def __init__(self):
        self.roles: list[str] = []
        self.accounts = [{"name": "fake"}]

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
        if role == "summary":
            return {
                "edit_proposals": [
                    {
                        "target_id": "summary",
                        "change_type": "replace_summary",
                        "source_fact_ids": ["summary"],
                        "proposed_text": "Backend Engineer at Acme.",
                        "rationale": "focused summary",
                    },
                    {
                        "target_id": "exp0_b0",
                        "change_type": "rephrase",
                        "source_fact_ids": ["exp0_b0"],
                        "proposed_text": "Built Python services.",
                        "rationale": "summary must not rewrite bullets",
                    },
                ]
            }
        if role == "bullets":
            return {
                "edit_proposals": [
                    {
                        "target_id": "exp0_b0",
                        "change_type": "rephrase",
                        "source_fact_ids": ["exp0_b0"],
                        "proposed_text": "Built Python services at Acme.",
                        "rationale": "selected evidence",
                    },
                    {
                        "target_id": "proj0_b0",
                        "change_type": "rephrase",
                        "source_fact_ids": ["proj0_b0"],
                        "proposed_text": "Built a React event app.",
                        "rationale": "not selected by the strategist",
                    },
                ]
            }
        return {}

    def text(self, role: str, system: str, user: str, temperature=None) -> str:
        self.roles.append(role)
        return "cover letter"


def _cfg(tmp_path) -> dict:
    return {
        "pipeline": {
            "lite_mode": False,
            "max_iterations": 0,
            "target_match_score": 100,
            "produce_cover_letter": False,
        },
        "models": {"default": "fake/model"},
        "agent_accounts": {},
        "paths": {"output_dir": str(tmp_path)},
        "parameters": {},
    }


def test_strategist_selects_only_evidenced_targets_and_reorders_skills():
    evidence = {
        "requirements": [
            {
                "phrase": "Python",
                "importance": "must",
                "strength": 0.9,
                "fact_ids": ["exp0_b0"],
            },
            {
                "phrase": "Docker",
                "importance": "preferred",
                "strength": 0.5,
                "fact_ids": ["proj0_b0"],
            },
        ],
        "missing_must": [],
        "missing_preferred": [],
    }
    strategy = build_strategy({"role": "Backend Engineer"}, evidence, make_base())

    assert strategy["focus_terms"] == ["python"]
    assert "exp0_b0" in strategy["target_ids"]
    assert "proj0_b0" not in strategy["target_ids"]
    assert "ach_b0" in strategy["target_ids"]
    assert strategy["skills"][0]["items"] == ["Python", "JavaScript"]
    assert strategy["missing_preferred"] == ["Docker"]


def test_summary_and_bullet_writers_are_scoped_to_their_targets(tmp_path):
    client = ScriptedClient()
    pipeline = Pipeline(_cfg(tmp_path), make_base(), client, logger=lambda _message: None)
    state = {
        "jd_text": "Backend Engineer with Python.",
        "jd": {"role": "Backend Engineer"},
        "role": "Backend Engineer",
        "evidence_map": {
            "requirements": [
                {
                    "phrase": "Python",
                    "importance": "must",
                    "strength": 0.9,
                    "fact_ids": ["exp0_b0"],
                }
            ],
            "missing_must": [],
            "missing_preferred": [],
        },
        "revision_notes": [],
    }

    state.update(pipeline.strategist(state))
    summary_bits = pipeline.summary_writer(state)
    assert [item["target_id"] for item in summary_bits["edit_proposals"]] == ["summary"]
    state.update(summary_bits)

    bullet_bits = pipeline.bullet_rewriter(state)
    targets = [item["target_id"] for item in bullet_bits["edit_proposals"]]
    assert "summary" in targets
    assert "exp0_b0" in targets
    assert "proj0_b0" not in targets
    assert bullet_bits["summary"] == "Backend Engineer at Acme."
    assert client.roles == ["summary", "bullets"]
