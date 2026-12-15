from __future__ import annotations

from docx import Document
from docx.shared import Inches

from app.render import _unique_dir, render_docx, render_latex, validate_rendered


def _resume() -> dict:
    return {
        "header": {
            "name": "Test Candidate",
            "phone": "+1 555 0100",
            "email": "test@example.com",
            "links": [{"text": "GitHub", "url": "https://github.com/test"}],
        },
        "summary": "Backend engineer focused on reliable APIs.",
        "education": [
            {
                "institution": "Test University",
                "location": "City",
                "degree": "B.Tech in Computer Science",
                "dates": "2020 - 2024",
            }
        ],
        "experience": [
            {
                "title": "Backend Engineer",
                "company": "Acme",
                "dates": "Jan 2024 - Present",
                "bullets": [{"id": "exp0_b0", "text": "Built REST APIs in Python."}],
            }
        ],
        "projects": [
            {
                "name": "Event App",
                "tech": "React, Node.js",
                "links": [{"label": "GitHub", "url": "https://github.com/test/app"}],
                "bullets": [{"id": "proj0_b0", "text": "Built a full-stack event app."}],
            }
        ],
        "skills": [{"category": "Languages", "items": ["Python", "JavaScript"]}],
        "achievements": [{"id": "ach_b0", "text": "Runner-Up at PUCode Hackathon 2024"}],
    }


def test_latex_uses_compact_single_page_design():
    tex = render_latex(_resume())

    assert r"\documentclass[letterpaper,10pt]{article}" in tex
    assert r"\fontsize{8.8}{10.5}\selectfont" in tex
    assert r"\section{Work Experience}" in tex
    assert r"\experienceHeading{" in tex
    assert r"\educationHeading{" in tex
    assert r"\projectHeading{" in tex
    assert r"\resumeSubheading{" not in tex
    assert r"\begin{tabularx}" not in tex


def test_docx_uses_compact_single_page_layout(tmp_path):
    resume = _resume()
    path = tmp_path / "resume.docx"
    render_docx(resume, path)
    tex_path = tmp_path / "resume.tex"
    tex_path.write_text(render_latex(resume), encoding="utf-8")

    doc = Document(str(path))
    section = doc.sections[0]
    assert section.top_margin == Inches(0.3)
    assert section.bottom_margin == Inches(0.3)
    assert section.left_margin == Inches(0.35)
    assert section.right_margin == Inches(0.35)
    assert doc.styles["Normal"].font.size.pt <= 9.0
    assert not doc.tables
    text = "\n".join(p.text for p in doc.paragraphs).upper()
    assert "TEST CANDIDATE" in text
    assert "WORK EXPERIENCE" in text
    assert "TECHNICAL SKILLS" in text
    assert "ACHIEVEMENTS" in text
    assert validate_rendered(resume, tex_path, path) == []


def test_output_directories_are_never_reused(tmp_path):
    first = _unique_dir(tmp_path, "acme_engineer_20260101_120000")
    second = _unique_dir(tmp_path, "acme_engineer_20260101_120000")

    assert first != second
    assert second.name == "acme_engineer_20260101_120000_2"
