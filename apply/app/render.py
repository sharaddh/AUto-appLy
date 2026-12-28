"""Render the tailored resume to LaTeX, DOCX, and (optionally) PDF."""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

import yaml
from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_TAB_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt

from .base_resume import resume_to_text
from .free_models import free_model_summary
from .outcome import classify_outcome
from .textutil import escape_latex, slug

# --------------------------------------------------------------------------- #
# LaTeX
# --------------------------------------------------------------------------- #

_PREAMBLE = r"""%-------------------------
% Tailored Resume (generated)
% Single-page, ATS-friendly layout
%-------------------------

\documentclass[letterpaper,10pt]{article}

\usepackage[
    left=0.35in,
    right=0.35in,
    top=0.3in,
    bottom=0.3in
]{geometry}

\usepackage[T1]{fontenc}
\usepackage{titlesec}
\usepackage{enumitem}
\usepackage[hidelinks]{hyperref}
\usepackage[english]{babel}
\usepackage{helvet}
\usepackage{newtxtext}

\input{glyphtounicode}

\renewcommand{\familydefault}{\sfdefault}

\pagestyle{empty}
\urlstyle{same}
\raggedbottom
\raggedright
\sloppy

\setlength{\tabcolsep}{0in}
\setlength{\parindent}{0pt}
\setlength{\parskip}{0pt}
\linespread{0.97}

\titleformat{\section}
    {\bfseries\raggedright\fontsize{9.8}{11}\selectfont}
    {}{0em}{}
    [\titlerule]

\titlespacing*{\section}
    {0pt}
    {4pt}
    {1.5pt}

\pdfgentounicode=1

\newcommand{\resumeItemListStart}{%
    \begin{itemize}[
        leftmargin=0.18in,
        label=\textbullet,
        itemsep=1pt,
        topsep=1pt,
        parsep=0pt,
        partopsep=0pt
    ]
}

\newcommand{\resumeItemListEnd}{%
    \end{itemize}
    \vspace{0pt}
}

\newcommand{\resumeItem}[1]{%
    \item \small{#1}
}

\newcommand{\experienceHeading}[3]{%
    \vspace{1pt}
    \textbf{#1}\if\relax\detokenize{#2}\relax\else\ --- \textbf{#2}\fi\hfill\textbf{#3}\par
}

\newcommand{\projectHeading}[2]{%
    \vspace{1pt}
    \textbf{#1}\hfill #2\par
}

\newcommand{\educationHeading}[4]{%
    \textbf{#3}\hfill\textbf{#4}\\
    \textit{#1}\hfill\textit{#2}\par
}

%-------------------------------------------
\begin{document}
\fontsize{8.8}{10.5}\selectfont
"""


def _latex_contact(resume: dict) -> str:
    h = resume.get("header", {})
    parts: list[str] = []
    if h.get("phone"):
        parts.append(escape_latex(h["phone"]))
    if h.get("email"):
        parts.append(r"\href{mailto:" + h["email"] + "}{" + escape_latex(h["email"]) + "}")
    for ln in h.get("links", []):
        url = ln.get("url", "")
        text = escape_latex(ln.get("text") or ln.get("label") or url)
        parts.append(r"\href{" + url + "}{" + text + "}")
    return " $|$\n    ".join(parts)


def render_latex(resume: dict) -> str:
    h = resume.get("header", {})
    out: list[str] = [_PREAMBLE]

    # header
    name = escape_latex(h.get("name", "")).upper()
    out.append(r"\begin{center}")
    out.append(r"    {\fontsize{20}{22}\selectfont\bfseries " + name + "}")
    out.append(r"    \\[2pt]")
    out.append(r"    \small")
    out.append("    " + _latex_contact(resume))
    out.append(r"\end{center}")
    out.append(r"\vspace{-2pt}")
    out.append("")

    # summary
    if resume.get("summary"):
        out.append(r"\section{Summary}")
        out.append(r"{\small " + escape_latex(resume["summary"]) + r"\par}")
        out.append("")

    # education
    if resume["education"]:
        out.append(r"\section{Education}")
        for e in resume["education"]:
            out.append(
                r"\educationHeading{"
                + escape_latex(e["institution"])
                + "}{"
                + escape_latex(e.get("location", ""))
                + "}{"
                + escape_latex(e["degree"])
                + "}{"
                + escape_latex(e["dates"])
                + "}"
            )
        out.append("")

    # experience
    if resume["experience"]:
        out.append(r"\section{Work Experience}")
        for e in resume["experience"]:
            out.append(
                r"\experienceHeading{"
                + escape_latex(e["title"])
                + "}{"
                + escape_latex(e["company"])
                + "}{"
                + escape_latex(e["dates"])
                + "}"
            )
            if e["bullets"]:
                out.append(r"\resumeItemListStart")
                for b in e["bullets"]:
                    out.append(r"    \resumeItem{" + escape_latex(b["text"]) + "}")
                out.append(r"\resumeItemListEnd")
        out.append("")

    # projects
    if resume["projects"]:
        out.append(r"\section{Projects}")
        for p in resume["projects"]:
            head = escape_latex(p["name"])
            if p.get("tech"):
                head += r" $|$ \emph{" + escape_latex(p["tech"]) + "}"
            links = " $|$ ".join(
                r"\href{" + ln.get("url", "") + "}{" + escape_latex(ln.get("label", "Link")) + "}"
                for ln in p.get("links", [])
            )
            out.append(r"\projectHeading{" + head + "}{" + links + "}")
            if p["bullets"]:
                out.append(r"\resumeItemListStart")
                for b in p["bullets"]:
                    out.append(r"    \resumeItem{" + escape_latex(b["text"]) + "}")
                out.append(r"\resumeItemListEnd")
        out.append("")

    # skills
    if resume["skills"]:
        out.append(r"\section{Technical Skills}")
        out.append(r"\small")
        for s in resume["skills"]:
            items = ", ".join(escape_latex(i) for i in s["items"])
            out.append(r"\textbf{" + escape_latex(s["category"]) + ":} " + items + r"\par")
            out.append(r"\vspace{1pt}")
        out.append("")

    # achievements
    if resume["achievements"]:
        out.append(r"\section{Achievements}")
        out.append(r"\resumeItemListStart")
        for a in resume["achievements"]:
            out.append(r"    \resumeItem{" + escape_latex(a["text"]) + "}")
        out.append(r"\resumeItemListEnd")
        out.append("")

    out.append(r"\end{document}")
    return "\n".join(out)


# --------------------------------------------------------------------------- #
# DOCX (ATS-friendly, single column, no tables)
# --------------------------------------------------------------------------- #

_BODY_PT = 8.8
_SMALL_PT = 8.2
_HEADING_PT = 9.8
_NAME_PT = 16.5
_TEXT_WIDTH_IN = 7.8


def _para(
    doc,
    text="",
    bold=False,
    size=None,
    center=False,
    space_after=1,
    space_before=0,
    italic=False,
    font_name=None,
    keep_with_next=False,
):
    p = doc.add_paragraph()
    if center:
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    if text:
        r = p.add_run(text)
        r.bold = bold
        r.italic = italic
        if size:
            r.font.size = Pt(size)
        if font_name:
            r.font.name = font_name
    pf = p.paragraph_format
    pf.space_after = Pt(space_after)
    pf.space_before = Pt(space_before)
    pf.line_spacing = 1.0
    pf.keep_with_next = keep_with_next
    return p


def _section(doc, title):
    p = _para(
        doc,
        title.upper(),
        bold=True,
        size=_HEADING_PT,
        space_before=5,
        space_after=1,
        keep_with_next=True,
    )
    pPr = p._p.get_or_add_pPr()
    pBdr = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), "4")
    bottom.set(qn("w:space"), "1")
    bottom.set(qn("w:color"), "000000")
    pBdr.append(bottom)
    pPr.insert_element_before(
        pBdr,
        "w:shd",
        "w:tabs",
        "w:suppressAutoHyphens",
        "w:kinsoku",
        "w:wordWrap",
        "w:overflowPunct",
        "w:topLinePunct",
        "w:autoSpaceDE",
        "w:autoSpaceDN",
        "w:bidi",
        "w:adjustRightInd",
        "w:snapToGrid",
        "w:spacing",
        "w:ind",
        "w:contextualSpacing",
        "w:mirrorIndents",
        "w:suppressOverlap",
        "w:jc",
        "w:textDirection",
        "w:textAlignment",
        "w:textboxTightWrap",
        "w:outlineLvl",
        "w:divId",
        "w:cnfStyle",
        "w:rPr",
        "w:sectPr",
        "w:pPrChange",
    )


def _heading_with_right(doc, left_parts, right_text, space_before=2, right_size=_SMALL_PT):
    p = doc.add_paragraph()
    pf = p.paragraph_format
    pf.space_before = Pt(space_before)
    pf.space_after = Pt(0)
    pf.line_spacing = 1.0
    pf.keep_with_next = True
    pf.tab_stops.add_tab_stop(Inches(_TEXT_WIDTH_IN), WD_TAB_ALIGNMENT.RIGHT)
    for text, bold, italic in left_parts:
        r = p.add_run(text)
        r.bold = bold
        r.italic = italic
        r.font.name = "Arial"
        r.font.size = Pt(_BODY_PT + 0.2)
    if right_text:
        r = p.add_run("\t" + right_text)
        r.bold = True
        r.font.name = "Arial"
        r.font.size = Pt(right_size)
    return p


def _bullet(doc, text):
    p = doc.add_paragraph(text, style="List Bullet")
    pf = p.paragraph_format
    pf.space_after = Pt(0.5)
    pf.space_before = Pt(0)
    pf.line_spacing = 1.0
    pf.left_indent = Inches(0.18)
    for r in p.runs:
        r.font.name = "Arial"
        r.font.size = Pt(_BODY_PT)


def render_docx(resume: dict, path) -> None:
    doc = Document()
    sec = doc.sections[0]
    sec.top_margin = Inches(0.3)
    sec.bottom_margin = Inches(0.3)
    sec.left_margin = Inches(0.35)
    sec.right_margin = Inches(0.35)

    normal = doc.styles["Normal"]
    normal.font.name = "Arial"
    normal.font.size = Pt(_BODY_PT)
    normal.paragraph_format.space_after = Pt(0)
    normal.paragraph_format.space_before = Pt(0)
    normal.paragraph_format.line_spacing = 1.0

    h = resume.get("header", {})
    _para(
        doc,
        h.get("name", "").upper(),
        bold=True,
        size=_NAME_PT,
        center=True,
        space_after=1,
        font_name="Times New Roman",
    )

    contact = []
    if h.get("phone"):
        contact.append(h["phone"])
    if h.get("email"):
        contact.append(h["email"])
    contact += [ln.get("text") or ln.get("url") for ln in h.get("links", [])]
    if contact:
        _para(
            doc,
            "  |  ".join(c for c in contact if c),
            size=_SMALL_PT,
            center=True,
            space_after=2,
        )

    if resume.get("summary"):
        _section(doc, "Summary")
        _para(doc, resume["summary"], size=_BODY_PT, space_after=1)

    if resume["education"]:
        _section(doc, "Education")
        for e in resume["education"]:
            _heading_with_right(
                doc,
                [(e["degree"], True, False)],
                e.get("dates", ""),
                space_before=1,
            )
            second = " — ".join(v for v in (e.get("institution", ""), e.get("location", "")) if v)
            if second:
                _para(doc, second, size=_BODY_PT, italic=True, space_after=1)

    if resume["experience"]:
        _section(doc, "Work Experience")
        for e in resume["experience"]:
            left = [(e["title"].upper(), True, False)]
            if e.get("company"):
                left.append((f" — {e['company']}", True, False))
            _heading_with_right(doc, left, e.get("dates", ""))
            for b in e["bullets"]:
                _bullet(doc, b["text"])

    if resume["projects"]:
        _section(doc, "Projects")
        for p_ in resume["projects"]:
            left = [(p_["name"], True, False)]
            if p_.get("tech"):
                left.append((" | ", False, False))
                left.append((p_["tech"], False, True))
            links = " | ".join(ln.get("label", "Link") for ln in p_.get("links", []))
            _heading_with_right(doc, left, links, right_size=8.2)
            for b in p_["bullets"]:
                _bullet(doc, b["text"])

    if resume["skills"]:
        _section(doc, "Technical Skills")
        for s in resume["skills"]:
            p = doc.add_paragraph()
            pf = p.paragraph_format
            pf.space_after = Pt(1)
            pf.space_before = Pt(0)
            pf.line_spacing = 1.0
            r = p.add_run(f"{s['category']}: ")
            r.bold = True
            r.font.name = "Arial"
            r.font.size = Pt(_BODY_PT)
            r2 = p.add_run(", ".join(s["items"]))
            r2.font.name = "Arial"
            r2.font.size = Pt(_BODY_PT)

    if resume["achievements"]:
        _section(doc, "Achievements")
        for a in resume["achievements"]:
            _bullet(doc, a["text"])

    doc.save(str(path))


# --------------------------------------------------------------------------- #
# Cover letter DOCX
# --------------------------------------------------------------------------- #

def render_cover_docx(text: str, name: str, path) -> None:
    doc = Document()
    normal = doc.styles["Normal"]
    normal.font.name = "Arial"
    normal.font.size = Pt(11)
    for block in text.split("\n"):
        p = doc.add_paragraph(block)
        p.paragraph_format.space_after = Pt(6)
    doc.save(str(path))


# --------------------------------------------------------------------------- #
# PDF (best effort)
# --------------------------------------------------------------------------- #

def compile_pdf(tex_path: Path, out_dir: Path) -> str | None:
    candidates = [
        ("latexmk", ["-pdf", "-interaction=nonstopmode"]),
        ("pdflatex", ["-interaction=nonstopmode"]),
        ("xelatex", ["-interaction=nonstopmode"]),
        ("lualatex", ["-interaction=nonstopmode"]),
        ("tectonic", []),
    ]
    for exe, args in candidates:
        found = shutil.which(exe, path=str(Path(sys.executable).parent)) or shutil.which(exe)
        if not found:
            continue
        try:
            result = subprocess.run(
                [found] + args + [tex_path.name],
                cwd=str(out_dir),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=180,
                check=False,
            )
            pdf = out_dir / (tex_path.stem + ".pdf")
            if result.returncode == 0 and pdf.exists() and pdf.stat().st_size > 0:
                return str(pdf)
        except (OSError, subprocess.SubprocessError):
            continue
    return None


# --------------------------------------------------------------------------- #
# Orchestrate all outputs
# --------------------------------------------------------------------------- #

def _hash_text(text: str) -> str:
    return hashlib.sha256(str(text or "").encode("utf-8")).hexdigest()


def _flat(text: str) -> str:
    return re.sub(r"\s+", " ", str(text or "")).strip()


def validate_rendered(resume: dict, tex_path: Path, docx_path: Path) -> list[dict]:
    issues: list[dict] = []
    for path in (tex_path, docx_path):
        if not path.exists() or path.stat().st_size == 0:
            issues.append(
                {
                    "code": "OUTPUT_MISSING",
                    "severity": "critical",
                    "target_id": path.name,
                    "reason": "rendered file is missing or empty",
                }
            )
    if not docx_path.exists():
        return issues

    doc = Document(str(docx_path))
    docx_text = "\n".join(p.text for p in doc.paragraphs)
    flat_docx = _flat(docx_text)
    upper = docx_text.upper()
    header = resume.get("header", {})
    for key in ("name", "email", "phone"):
        value = str(header.get(key, ""))
        if value and _flat(value).lower() not in flat_docx.lower():
            issues.append(
                {
                    "code": "CONTACT_MISSING",
                    "severity": "critical",
                    "target_id": key,
                    "reason": "contact detail missing from rendered DOCX",
                }
            )
    sections = {
        "SUMMARY": bool(resume.get("summary")),
        "EDUCATION": bool(resume.get("education")),
        "EXPERIENCE": bool(resume.get("experience")),
        "PROJECTS": bool(resume.get("projects")),
        "TECHNICAL SKILLS": bool(resume.get("skills")),
        "ACHIEVEMENTS": bool(resume.get("achievements")),
    }
    for title, expected in sections.items():
        if expected and title not in upper:
            issues.append(
                {
                    "code": "SECTION_MISSING",
                    "severity": "critical",
                    "target_id": title,
                    "reason": "expected section missing from rendered DOCX",
                }
            )
    for section in ("experience", "projects", "achievements"):
        for item in resume.get(section, []):
            bullets = item.get("bullets") if "bullets" in item else [item]
            for bullet in bullets:
                text = _flat(bullet.get("text", ""))
                if text and text not in flat_docx:
                    issues.append(
                        {
                            "code": "OUTPUT_TEXT_MISMATCH",
                            "severity": "critical",
                            "target_id": bullet.get("id", ""),
                            "reason": "final bullet text not found in rendered DOCX",
                        }
                    )
    return issues


def _build_manifest(resume: dict, state: dict, cfg: dict, base: dict, client) -> dict:
    now = time.time()
    started = getattr(client, "_started", now) if client else now
    roles = ("lite", "summary", "bullets", "tailor", "cover_letter")
    code_dir = Path(__file__).parent
    code_files = sorted(code_dir.glob("*.py"))
    main_file = code_dir.parent / "main.py"
    if main_file.exists():
        code_files.append(main_file)
    code_version = _hash_text("".join(p.read_text(encoding="utf-8") for p in code_files))
    prompt_file = code_dir / "prompts.py"
    prompt_version = _hash_text(prompt_file.read_text(encoding="utf-8"))
    call_summary = client.call_summary() if client else {}
    base_path = str(cfg.get("paths", {}).get("base_resume", ""))
    base_file_hash = ""
    if base_path and Path(base_path).is_file():
        base_file_hash = hashlib.sha256(Path(base_path).read_bytes()).hexdigest()
    return {
        "run_id": f"{slug(state.get('company') or 'company')}_{slug(state.get('role') or 'role')}_{int(started)}",
        "started_at": datetime.fromtimestamp(started, UTC).isoformat(),
        "input_hashes": {
            "jd_text_sha256": _hash_text(state.get("jd_text", "")),
            # Canonicalised text of the parsed base resume (stable across whitespace
            # and LaTeX formatting changes); the raw file hash is kept separately.
            "base_resume_sha256": _hash_text(resume_to_text(base)),
            "base_resume_file_sha256": base_file_hash,
            "base_resume_path": base_path,
        },
        "config_version": _hash_text(yaml.safe_dump(cfg, sort_keys=True, default_flow_style=False)),
        "prompt_version": prompt_version,
        "code_version": code_version,
        "models": {role: client.model_for(role) for role in roles} if client else {},
        "timings": {
            "started_at": datetime.fromtimestamp(started, UTC).isoformat(),
            "finished_at": datetime.fromtimestamp(now, UTC).isoformat(),
            "duration_seconds": round(now - started, 3),
        },
        "validation_outcome": state.get("validation", {}).get("status", "unknown"),
        "llm_calls": call_summary,
        "mode": getattr(client, "mode", "live-free") if client else "none",
        "billing": call_summary.get("billing", "free"),
        "estimated_api_cost_usd": 0.0,
        "free_models": free_model_summary(cfg.get("models") or {}),
        "degraded_roles": list(state.get("degraded_roles") or []),
    }


def _unique_dir(out_root: Path, base_name: str) -> Path:
    """Create ``out_root/base_name`` without ever reusing an existing run folder."""
    out_root.mkdir(parents=True, exist_ok=True)
    d = out_root / base_name
    suffix = 2
    while d.exists():
        d = out_root / f"{base_name}_{suffix}"
        suffix += 1
    d.mkdir(parents=True, exist_ok=False)
    return d


def render_all(
    resume: dict,
    state: dict,
    cfg: dict,
    base: dict,
    coverage: dict,
    metrics: dict,
    client=None,
) -> dict:
    out_root = Path(cfg.get("paths", {}).get("output_dir", "out"))
    company = slug(state.get("company") or state.get("jd", {}).get("company") or "company")
    role = slug(state.get("role") or state.get("jd", {}).get("role") or "role")
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    base_name = f"{company}_{role}_{ts}"
    d = _unique_dir(out_root, base_name)

    tex_path = d / "resume.tex"
    tex_path.write_text(render_latex(resume), encoding="utf-8")

    docx_path = d / "resume.docx"
    render_docx(resume, docx_path)

    pdf_path = compile_pdf(tex_path, d)

    cl_paths: dict = {}
    cover = state.get("cover_letter") or ""
    if cover:
        cl_txt = d / "cover_letter.txt"
        cl_txt.write_text(cover, encoding="utf-8")
        cl_docx = d / "cover_letter.docx"
        render_cover_docx(cover, resume.get("header", {}).get("name", ""), cl_docx)
        cl_paths = {"txt": str(cl_txt), "docx": str(cl_docx)}

    output_issues = validate_rendered(resume, tex_path, docx_path)
    metrics = dict(metrics)
    metrics["document_quality"] = {
        "files_exist": not any(i["code"] == "OUTPUT_MISSING" for i in output_issues),
        "text_parity": not any(i["code"] == "OUTPUT_TEXT_MISMATCH" for i in output_issues),
        "issues": output_issues,
        "pdf_compiled": bool(pdf_path),
    }
    if output_issues:
        metrics["blocked"] = True
        metrics["status"] = "DRAFT — REVIEW REQUIRED"

    validation_state = state.get("validation") or {}
    outcome = classify_outcome(
        str(state.get("verdict") or ""),
        str(metrics.get("status") or ""),
        blocked=bool(metrics.get("blocked")),
        skip=bool(validation_state.get("skip")),
        low_match=bool(validation_state.get("low_match")),
    )
    metrics["outcome"] = outcome["outcome"]
    metrics["exit_code"] = outcome["exit_code"]

    deterministic = {
        key: metrics.get(key)
        for key in (
            "evidence_integrity",
            "unsupported_claim_count",
            "required_requirement_evidence",
            "keyword_coverage",
            "content_preservation",
            "status",
            "blocked",
            "outcome",
            "exit_code",
            "evaluation",
            "document_quality",
        )
    }
    report_validation = dict(state.get("validation") or {})
    if metrics.get("blocked"):
        report_validation["blocked"] = True
        report_validation["passed"] = False
        report_validation["status"] = metrics.get("status") or "DRAFT — REVIEW REQUIRED"
    report = {
        "schema_version": "1.0",
        "role": state.get("role"),
        "company": state.get("company"),
        "status": metrics.get("status"),
        "outcome": outcome["outcome"],
        "exit_code": outcome["exit_code"],
        "skip": bool(validation_state.get("skip")),
        "low_match": bool(validation_state.get("low_match")),
        "blocked": bool(metrics.get("blocked")),
        "match_score": metrics.get("keyword_coverage"),
        "keyword_coverage": coverage.get("percent"),
        "covered_keywords": coverage.get("covered", []),
        "missing_keywords": coverage.get("missing", []),
        "keyword_match_details": coverage.get("details", []),
        "ai_likeness": state.get("humanize", {}).get("ai_likeness"),
        "hallucinations": state.get("verify", {}).get("hallucinations", []),
        "validation": report_validation,
        "deterministic_metrics": deterministic,
        "model_assessment": metrics.get("model_assessment", {}),
        "sanitized_claims": state.get("sanitized", []),
        "iterations": state.get("iteration", 0),
        "revision_notes": state.get("revision_notes", []),
        "jd_analysis": state.get("jd", {}),
        "fit_gate": state.get("fit_gate", {}),
        "evidence_map": state.get("evidence_map", {}),
        "strategy": state.get("strategy", {}),
        "verdict": state.get("verdict", ""),
        "llm_mode": state.get("llm_mode", "live-free"),
        "degraded_roles": list(state.get("degraded_roles") or []),
        "estimated_api_cost_usd": 0.0,
    }
    report_path = d / "report.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    manifest = _build_manifest(resume, state, cfg, base, client)
    manifest["validation_outcome"] = metrics.get("status", manifest["validation_outcome"])
    manifest["fit_verdict"] = state.get("verdict", "")
    manifest["outcome"] = outcome["outcome"]
    manifest["exit_code"] = outcome["exit_code"]
    manifest_path = d / "run_manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")

    return {
        "dir": str(d),
        "tex": str(tex_path),
        "docx": str(docx_path),
        "pdf": pdf_path or "",
        "cover_letter": cl_paths,
        "report": str(report_path),
        "manifest": manifest,
        "manifest_path": str(manifest_path),
        "metrics": metrics,
    }

