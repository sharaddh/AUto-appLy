from __future__ import annotations

from app.jd import extract_jd
from app.validation import keyword_coverage_weighted


def test_deterministic_jd_extraction_and_matching():
    text = (
        "Senior Backend Engineer\n"
        "Company: Acme\n"
        "Required experience with Python, Docker and REST APIs.\n"
        "Nice to have Kubernetes.\n"
    )
    jd = extract_jd(text)
    assert jd["source"] == "deterministic"
    assert jd["role"] == "Senior Backend Engineer"
    assert jd["company"] == "Acme"
    assert "python" in jd["ats_keywords"]
    assert "docker" in jd["ats_keywords"]
    assert any(
        requirement["importance"] == "must_have"
        for requirement in jd["requirements"]
        if requirement["phrase"] == "python"
    )

    coverage = keyword_coverage_weighted(jd, "Built services in Python with Docker and REST APIs")
    assert coverage["percent"] > 0
    assert "python" in coverage["covered"]


def test_markdown_role_line_is_cleaned():
    text = "🚀 **WE ARE HIRING | AI/ML Engineer – Healthcare**\n💼 **Role:** AI/ML Engineer\n"
    assert extract_jd(text)["role"] == "AI/ML Engineer"


def test_non_technical_bullets_and_mandatory_languages_are_extracted():
    text = (
        "WE ARE HIRING | Trade Operations Specialist\n"
        "Work Locations: Bangalore / Mumbai\n"
        "Mandatory Language Requirements\n"
        "1 Candidate: Korean language\n"
        "1 Candidate: Japanese language\n"
        "Key Skills Required\n"
        "✅ Import & Export Operations\n"
        "✅ Customs Clearance and Shipping\n"
        "✅ KPI Tracking, Data Analysis & Reporting\n"
        "Key Responsibilities\n"
        "Coordinate customs clearance, shipping and delivery.\n"
        "Monitor vendor performance, KPIs and operational dashboards.\n"
    )
    jd = extract_jd(text)

    assert jd["role"] == "Trade Operations Specialist"
    assert jd["location"] == "Bangalore / Mumbai"
    keywords = {item.lower() for item in jd["ats_keywords"]}
    assert "import & export operations" in keywords
    assert "customs clearance and shipping" in keywords
    assert "kpi tracking, data analysis & reporting" in keywords
    required = {item.lower() for item in jd["must_have_skills"]}
    assert "korean language" in required
    assert "japanese language" in required
    assert any("customs clearance" in item.lower() for item in jd["responsibilities"])
