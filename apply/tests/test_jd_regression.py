from __future__ import annotations

from app.jd import extract_jd
from app.matching.jd_analyst import analyze_jd


def test_prose_skill_bullets_become_atomic_requirements():
    jd = analyze_jd(
        "AI/ML Engineer\n"
        "### Key Skills & Experience Required\n"
        "✅ Strong experience in Artificial Intelligence, Machine Learning and Deep Learning\n"
        "✅ Proficiency in Python and AI/ML frameworks such as TensorFlow, PyTorch or Keras\n"
        "✅ Experience developing and implementing ML/DL algorithms\n"
    )
    phrases = {row["phrase"].lower() for row in jd["requirements"]}

    # The whole sentence must never be a single requirement.
    assert not any(len(phrase.split()) > 6 for phrase in phrases)
    assert {"artificial intelligence", "machine learning", "deep learning"} <= phrases
    assert {"python", "tensorflow", "pytorch", "keras"} <= phrases


def test_english_communication_is_not_a_critical_blocker():
    jd = analyze_jd(
        "Senior Backend Engineer\n"
        "Required: Python, Docker and REST APIs.\n"
        "Excellent English communication skills required.\n"
        "Nice to have Kubernetes.\n"
    )

    assert [b for b in jd["blockers"] if b["kind"] == "language"] == []
    assert "Nice to have Kubernetes" not in {
        row["phrase"] for row in jd["requirements"]
    }


def test_language_section_still_produces_critical_blockers():
    jd = analyze_jd(
        "Trade Operations Specialist\n"
        "Mandatory Language Requirements\n"
        "1 Candidate: Korean language\n"
        "1 Candidate: Japanese language\n"
    )
    languages = {
        b["phrase"]
        for b in jd["blockers"]
        if b["kind"] == "language" and b["severity"] == "critical"
    }
    assert {"Korean", "Japanese"} <= languages


def test_sentence_containing_skills_is_not_treated_as_a_heading():
    jd = extract_jd(
        "Backend Engineer\n"
        "Excellent English communication skills required.\n"
        "Nice to have Kubernetes.\n"
    )
    assert "nice to have kubernetes" not in {
        row["phrase"].lower() for row in jd["requirements"]
    }
    assert "nice to have kubernetes" not in {
        keyword.lower() for keyword in jd["ats_keywords"]
    }
