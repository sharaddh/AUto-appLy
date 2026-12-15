from __future__ import annotations

from pathlib import Path

from test_pipeline import FakeClient, make_base

from app.graph import build_graph
from app.matching.evidence import build_evidence_map
from app.matching.fit import evaluate_fit_gate
from app.matching.jd_analyst import analyze_jd
from app.nodes import Pipeline

TRADE_JD = (
    "WE ARE HIRING | Trade Operations Specialist\n"
    "Work Locations: Bangalore / Mumbai\n"
    "Mandatory Language Requirements\n"
    "Proficiency in the respective language is mandatory.\n"
    "1 Candidate: Korean language\n"
    "1 Candidate: Japanese language\n"
    "1 Candidate: Thai language\n"
    "1 Candidate: English language\n"
    "Key Skills Required\n"
    "- Import & Export Operations\n"
    "- Customs Clearance and Shipping\n"
    "- KPI Tracking, Data Analysis & Reporting\n"
    "Key Responsibilities\n"
    "Coordinate customs clearance, shipping and delivery.\n"
    "Monitor vendor performance, KPIs and operational dashboards.\n"
)


def test_jd_analyst_detects_mandatory_language_blockers():
    jd = analyze_jd(TRADE_JD)

    languages = {
        blocker["phrase"]
        for blocker in jd["blockers"]
        if blocker["kind"] == "language" and blocker["severity"] == "critical"
    }
    assert {"Korean", "Japanese", "Thai", "English"} <= languages
    assert jd["domain"] == "trade_operations"
    assert jd["critical_blocker_count"] >= 4


def test_matcher_builds_requirement_evidence_with_fact_ids():
    jd = analyze_jd(
        "Backend Engineer. Required experience with Python, Docker and REST APIs. "
        "Nice to have Kubernetes."
    )
    evidence = build_evidence_map(jd, make_base())
    by_phrase = {row["phrase"]: row for row in evidence["requirements"]}

    assert by_phrase["python"]["strength"] == 1.0
    assert by_phrase["python"]["tier"] == "A"
    assert "exp0_b0" in by_phrase["python"]["fact_ids"]
    assert by_phrase["rest api"]["strength"] >= 0.9
    assert by_phrase["docker"]["strength"] == 0.0
    assert evidence["must_total"] >= 3


def test_fit_gate_skips_trade_ops_without_language_evidence():
    jd = analyze_jd(TRADE_JD)
    evidence = build_evidence_map(jd, make_base())
    gate = evaluate_fit_gate(jd, evidence, make_base())

    assert gate["verdict"] == "SKIP"
    assert {"Korean", "Japanese", "Thai", "English"} <= set(gate["unsatisfied_critical"])
    assert any("language" in reason.lower() for reason in gate["reasons"])


def test_fit_gate_allows_backend_jd():
    jd = analyze_jd("Backend Engineer. Required experience with Python and REST APIs.")
    evidence = build_evidence_map(jd, make_base())
    gate = evaluate_fit_gate(jd, evidence, make_base())

    assert gate["verdict"] == "APPLY"
    assert gate["unsatisfied_critical"] == []


def test_graph_skips_tailoring_on_fit_skip(tmp_path: Path):
    cfg = {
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
    client = FakeClient()
    pipeline = Pipeline(cfg, make_base(), client, logger=lambda _message: None)
    final = build_graph(pipeline).invoke(
        {
            "jd_text": TRADE_JD,
            "role": "",
            "company": "",
            "iteration": 0,
            "revision_notes": [],
        }
    )

    assert final["fit_gate"]["verdict"] == "SKIP"
    assert final["final_metrics"]["status"] == "SKIP — NOT A FIT"
    assert client.roles == []
    assert final["outputs"]["dir"]
