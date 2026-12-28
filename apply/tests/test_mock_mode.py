from __future__ import annotations

import json
from pathlib import Path

from test_pipeline import make_base

from app.graph import build_graph
from app.llm import build_client
from app.nodes import Pipeline


def mock_cfg(tmp_path: Path, lite: bool = False) -> dict:
    return {
        "provider": {"mode": "mock"},
        "models": {"default": "openrouter/free", "lite": "openrouter/free"},
        "agent_accounts": {},
        "paths": {"output_dir": str(tmp_path)},
        "parameters": {},
        "pipeline": {
            "lite_mode": lite,
            "max_iterations": 0,
            "target_match_score": 0,
            "produce_cover_letter": True,
        },
    }


def invoke(cfg: dict, client) -> dict:
    pipeline = Pipeline(cfg, make_base(), client, logger=lambda _message: None)
    return build_graph(pipeline).invoke(
        {
            "jd_text": "Backend Engineer with Python, REST APIs and Docker.",
            "role": "Backend Engineer",
            "company": "Acme",
            "iteration": 0,
            "revision_notes": [],
        }
    )


def test_mock_mode_runs_full_pipeline_offline(tmp_path):
    cfg = mock_cfg(tmp_path)
    client = build_client(cfg)
    final = invoke(cfg, client)

    assert final["validation"]["blocked"] is False
    assert final["final_metrics"]["unsupported_claim_count"] == 0
    summary = client.call_summary()
    assert summary["billing"] == "mock"
    assert summary["estimated_cost_usd"] == 0.0
    assert set(summary["by_model"]) == {"mock/fixture-v1"}
    assert summary["total"] <= 3

    out_dir = Path(final["outputs"]["dir"])
    report = json.loads((out_dir / "report.json").read_text(encoding="utf-8"))
    manifest = json.loads((out_dir / "run_manifest.json").read_text(encoding="utf-8"))
    assert report["estimated_api_cost_usd"] == 0.0
    assert manifest["mode"] == "mock"
    assert manifest["estimated_api_cost_usd"] == 0.0
    assert manifest["free_models"]["all_free"] is True


def test_mock_lite_mode_uses_one_llm_call(tmp_path):
    cfg = mock_cfg(tmp_path, lite=True)
    client = build_client(cfg)
    final = invoke(cfg, client)

    assert final["validation"]["blocked"] is False
    assert client.call_summary()["total"] == 1


def test_unsupported_letter_claims_use_resume_evidence(tmp_path, monkeypatch):
    cfg = mock_cfg(tmp_path)
    client = build_client(cfg)
    monkeypatch.setattr(client, "text", lambda *args, **kwargs: "I trained PyTorch models and cut cost by 79%.")
    final = invoke(cfg, client)
    assert "cover_letter" in final["degraded_roles"]
    assert "PyTorch" not in final["cover_letter"]
    assert "79%" not in final["cover_letter"]
    assert make_base()["experience"][0]["bullets"][0]["text"] in final["cover_letter"]
