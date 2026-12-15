from __future__ import annotations

import json
from pathlib import Path

from test_pipeline import make_base

from app.graph import build_graph
from app.llm import FreeQuotaExhausted
from app.nodes import Pipeline


class QuotaExhaustedClient:
    def __init__(self):
        self.accounts = [{"name": "free"}]
        self.mode = "live-free"

    def model_for(self, role: str) -> str:
        return "openrouter/free"

    def call_summary(self) -> dict:
        return {
            "total": 0,
            "by_category": {},
            "by_model": {},
            "by_account": {},
            "calls": [],
            "estimated_cost_usd": 0.0,
            "billing": "free",
        }

    def json(self, role: str, system: str, user: str, temperature=None):
        raise FreeQuotaExhausted("free quota exhausted")

    def text(self, role: str, system: str, user: str, temperature=None) -> str:
        raise FreeQuotaExhausted("free quota exhausted")


def test_quota_exhaustion_degrades_to_deterministic_output(tmp_path):
    cfg = {
        "pipeline": {
            "lite_mode": False,
            "max_iterations": 0,
            "target_match_score": 82,
            "produce_cover_letter": True,
        },
        "models": {"default": "openrouter/free"},
        "agent_accounts": {},
        "paths": {"output_dir": str(tmp_path)},
        "parameters": {},
    }
    client = QuotaExhaustedClient()
    pipeline = Pipeline(cfg, make_base(), client, logger=lambda _message: None)
    final = build_graph(pipeline).invoke(
        {
            "jd_text": "Backend Engineer with Python, REST APIs and Docker.",
            "role": "Backend Engineer",
            "company": "Acme",
            "iteration": 0,
            "revision_notes": [],
        }
    )

    assert final["validation"]["blocked"] is False
    assert "summary" in final["degraded_roles"]
    assert "bullets" in final["degraded_roles"]
    assert "cover_letter" in final["degraded_roles"]
    out_dir = Path(final["outputs"]["dir"])
    report = json.loads((out_dir / "report.json").read_text(encoding="utf-8"))
    manifest = json.loads((out_dir / "run_manifest.json").read_text(encoding="utf-8"))
    assert report["estimated_api_cost_usd"] == 0.0
    assert manifest["estimated_api_cost_usd"] == 0.0
    assert manifest["degraded_roles"] == ["summary", "bullets", "cover_letter"]
