from __future__ import annotations

import json
from pathlib import Path

from test_pipeline import FakeClient, make_base

from app.graph import build_graph
from app.nodes import Pipeline
from app.outcome import classify_outcome


def _cfg(tmp_path: Path) -> dict:
    return {
        "pipeline": {
            "lite_mode": False,
            "max_iterations": 0,
            "target_match_score": 0,
            "produce_cover_letter": True,
        },
        "models": {"default": "fake/model"},
        "agent_accounts": {},
        "paths": {"output_dir": str(tmp_path)},
        "parameters": {},
    }


def _run(tmp_path: Path, jd_text: str) -> dict:
    pipeline = Pipeline(_cfg(tmp_path), make_base(), FakeClient(), logger=lambda _m: None)
    return build_graph(pipeline).invoke(
        {
            "jd_text": jd_text,
            "role": "",
            "company": "",
            "iteration": 0,
            "revision_notes": [],
        }
    )


def test_outcome_classification_covers_all_completed_states():
    assert classify_outcome("APPLY", "READY FOR HUMAN REVIEW") == {
        "outcome": "APPLY",
        "exit_code": 0,
    }
    assert classify_outcome("STRETCH", "READY FOR HUMAN REVIEW")["exit_code"] == 5
    assert classify_outcome("SKIP", "SKIP — NOT A FIT", skip=True) == {
        "outcome": "SKIP",
        "exit_code": 3,
    }
    assert classify_outcome("APPLY", "DRAFT — REVIEW REQUIRED", blocked=True) == {
        "outcome": "DRAFT",
        "exit_code": 6,
    }
    assert classify_outcome("APPLY", "LOW MATCH — REVIEW REQUIRED", low_match=True) == {
        "outcome": "STRETCH",
        "exit_code": 5,
    }
    # --force turns a SKIP gate into a tailored run; it is not reported as skipped.
    assert classify_outcome("SKIP", "READY FOR HUMAN REVIEW") == {
        "outcome": "STRETCH",
        "exit_code": 5,
    }


def test_report_json_exposes_machine_readable_outcome_for_apply(tmp_path: Path):
    final = _run(
        tmp_path,
        "Backend Engineer. Required experience with Python and REST APIs.",
    )

    assert final["verdict"] == "APPLY"
    report = json.loads(Path(final["outputs"]["report"]).read_text(encoding="utf-8"))
    assert report["schema_version"] == "1.0"
    assert report["outcome"] == "APPLY"
    assert report["exit_code"] == 0
    assert report["skip"] is False
    assert report["blocked"] is False
    assert final["final_metrics"]["outcome"] == "APPLY"


def test_report_json_exposes_skip_outcome_and_omits_cover_letter(tmp_path: Path):
    final = _run(
        tmp_path,
        "Trade Operations Specialist\n"
        "Mandatory Language Requirements\n"
        "1 Candidate: Korean language\n"
        "Key Skills Required\n"
        "- Import & Export Operations\n",
    )

    assert final["verdict"] == "SKIP"
    assert not final["outputs"]["cover_letter"]
    report = json.loads(Path(final["outputs"]["report"]).read_text(encoding="utf-8"))
    assert report["outcome"] == "SKIP"
    assert report["exit_code"] == 3
    assert report["skip"] is True
    assert report["status"] == "SKIP — NOT A FIT"
    assert not Path(final["outputs"]["dir"], "cover_letter.txt").exists()


def test_render_failure_marks_report_and_metrics_draft(tmp_path: Path, monkeypatch):
    import app.render as render

    monkeypatch.setattr(
        render,
        "validate_rendered",
        lambda *_args, **_kwargs: [
            {
                "code": "OUTPUT_MISSING",
                "severity": "critical",
                "target_id": "resume.docx",
                "reason": "simulated missing output",
            }
        ],
    )
    final = _run(
        tmp_path,
        "Backend Engineer. Required experience with Python and REST APIs.",
    )

    report = json.loads(Path(final["outputs"]["report"]).read_text(encoding="utf-8"))
    assert report["outcome"] == "DRAFT"
    assert report["exit_code"] == 6
    assert report["blocked"] is True
    assert report["validation"]["blocked"] is True
    assert report["validation"]["status"] == "DRAFT — REVIEW REQUIRED"
    assert final["final_metrics"]["outcome"] == "DRAFT"


def test_manifest_carries_outcome_and_both_base_hashes(tmp_path: Path):
    final = _run(
        tmp_path,
        "Backend Engineer. Required experience with Python and REST APIs.",
    )
    manifest = json.loads(
        Path(final["outputs"]["manifest_path"]).read_text(encoding="utf-8")
    )
    assert manifest["outcome"] == "APPLY"
    assert manifest["exit_code"] == 0
    assert manifest["fit_verdict"] == "APPLY"
    assert manifest["input_hashes"]["base_resume_sha256"]
    assert "base_resume_file_sha256" in manifest["input_hashes"]
