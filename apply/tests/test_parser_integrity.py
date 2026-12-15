from __future__ import annotations

import pytest

from app.base_resume import ResumeParseError, parse_base_resume

RESUME = r"""
\documentclass{article}
\begin{document}
\begin{center}
{\Huge \textbf{Test User}}\\
test@example.com
\end{center}
\section{Education}
\resumeSubheading{Test University}{City}{B.Tech}{2020 -- 2024}
\section{Experience}
\resumeSubheading{Engineer}{Jan 2024 -- Present}{Acme}{}
\resumeItem{Built APIs in Python}
\section{Projects}
\resumeProjectHeading{\textbf{Test Project} $|$ \emph{React}}{}
\resumeItem{Built a dashboard}
\section{Technical Skills}
\textbf{Languages:} Python, SQL
\section{Achievements}
\resumeItem{Won a hackathon}
\end{document}
"""


def test_parser_keeps_every_section_and_bullet():
    resume = parse_base_resume(RESUME)

    assert resume["header"]["name"] == "Test User"
    assert len(resume["education"]) == 1
    assert len(resume["experience"]) == 1
    assert resume["experience"][0]["bullets"][0]["id"] == "exp0_b0"
    assert len(resume["projects"]) == 1
    assert resume["projects"][0]["bullets"][0]["id"] == "proj0_b0"
    assert len(resume["skills"]) == 1
    assert len(resume["achievements"]) == 1
    assert resume["achievements"][0]["id"] == "ach_b0"


def test_parser_fails_loudly_on_unknown_section():
    tex = RESUME.replace(
        r"\section{Achievements}",
        r"\section{Certifications}" + "\n" + r"\resumeItem{AWS Certified}",
    )

    with pytest.raises(ResumeParseError, match="Unsupported section"):
        parse_base_resume(tex)


def test_parser_fails_loudly_on_duplicate_section():
    tex = RESUME.replace(
        r"\section{Projects}",
        r"\section{Experience}" + "\n" + r"\resumeSubheading{Other}{2023}{Beta}{}",
    )

    with pytest.raises(ResumeParseError, match="Duplicate section heading"):
        parse_base_resume(tex)


def test_parser_fails_loudly_on_unsupported_plain_bullets():
    tex = RESUME.replace(r"\resumeItem{Built APIs in Python}", r"\item{Built APIs in Python}")

    with pytest.raises(ResumeParseError, match="unsupported plain"):
        parse_base_resume(tex)


def test_parser_fails_loudly_when_no_sections_exist():
    with pytest.raises(ResumeParseError, match="No LaTeX sections"):
        parse_base_resume(r"\documentclass{article}\begin{document}No sections\end{document}")
