"""Small text helpers: JSON extraction from LLM output, keyword coverage, LaTeX escaping."""
from __future__ import annotations

import json
import re


def extract_json(raw: str) -> dict | list:
    """Parse the first JSON object/array found in an LLM response.

    Tolerates markdown code fences, leading prose, and trailing commas.
    """
    if isinstance(raw, list):  # some providers return content parts
        raw = "".join(str(x) for x in raw)
    s = str(raw).strip()

    # strip ```json ... ``` fences
    s = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", s)
    s = re.sub(r"\s*```$", "", s)

    start = s.find("{")
    end = s.rfind("}")
    if start == -1 or end == -1 or end < start:
        start = s.find("[")
        end = s.rfind("]")
    if start == -1 or end == -1 or end < start:
        raise ValueError(f"No JSON found in model output:\n{s[:500]}")

    candidate = s[start : end + 1]
    try:
        return json.loads(candidate)
    except json.JSONDecodeError:
        repaired = re.sub(r",\s*([}\]])", r"\1", candidate)
        return json.loads(repaired)


def _normalize(text: str) -> str:
    text = text.lower()
    text = text.replace("&", " and ")
    text = re.sub(r"[^a-z0-9+#. ]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def keyword_coverage(keywords: list[str], text: str) -> dict:
    """Deterministic keyword coverage: how many JD keywords appear in the resume text."""
    haystack = " " + _normalize(text) + " "
    covered: list[str] = []
    missing: list[str] = []
    seen: set[str] = set()

    for kw in keywords:
        if not kw:
            continue
        nk = _normalize(kw)
        if not nk or nk in seen:
            continue
        seen.add(nk)

        # exact phrase match first, then all-token match
        if f" {nk} " in haystack:
            covered.append(kw)
            continue
        tokens = [t for t in nk.split() if t]
        if tokens and all(f" {t} " in haystack for t in tokens):
            covered.append(kw)
        else:
            missing.append(kw)

    total = len(covered) + len(missing)
    percent = round(100 * len(covered) / total) if total else 0
    return {
        "percent": percent,
        "covered": covered,
        "missing": missing,
        "total": total,
    }


_LATEX_SPECIAL = {
    "\\": r"\textbackslash{}",
    "&": r"\&",
    "%": r"\%",
    "$": r"\$",
    "#": r"\#",
    "_": r"\_",
    "{": r"\{",
    "}": r"\}",
    "~": r"\textasciitilde{}",
    "^": r"\textasciicircum{}",
    "\u2014": "---",  # em dash
    "\u2013": "--",   # en dash
    "\u2019": "'",    # right single quote
    "\u2018": "`",    # left single quote
    "\u201c": "``",   # left double quote
    "\u201d": "''",   # right double quote
    "\u2026": r"\ldots{}",
    "\u00b7": r"\textperiodcentered{}",
}


def escape_latex(text: str) -> str:
    return "".join(_LATEX_SPECIAL.get(ch, ch) for ch in str(text))


def slug(text: str, default: str = "output") -> str:
    text = _normalize(text)
    text = re.sub(r"[^a-z0-9]+", "_", text).strip("_")
    return text[:60] or default


def load_text(path) -> str:
    """Read .txt/.md/.tex directly, or extract text from a .pdf."""
    from pathlib import Path

    p = Path(path)
    suffix = p.suffix.lower()
    if suffix == ".pdf":
        from pypdf import PdfReader

        reader = PdfReader(str(p))
        return "\n".join((page.extract_text() or "") for page in reader.pages).strip()
    return p.read_text(encoding="utf-8", errors="ignore")
