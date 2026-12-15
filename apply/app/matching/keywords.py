from __future__ import annotations

import re

from ..base_resume import normalize_text

_STOPWORDS = {
    "and", "the", "for", "with", "from", "this", "that", "have", "has", "had", "are", "was",
    "were", "will", "you", "your", "our", "their", "its", "into", "using", "used", "work",
}

_SYNONYMS = {
    "js": ["javascript"],
    "javascript": ["js"],
    "ml": ["machine learning"],
    "machine learning": ["ml"],
    "k8s": ["kubernetes"],
    "kubernetes": ["k8s"],
    "postgres": ["postgresql"],
    "postgresql": ["postgres"],
    "node.js": ["node js", "node"],
    "rest api": ["rest apis", "restful api"],
    "rest apis": ["rest api", "restful api"],
    "ci/cd": ["ci cd"],
    "deep learning": ["dl"],
    "computer vision": ["cv"],
    "nlp": ["natural language processing"],
    "natural language processing": ["nlp"],
    "scikit-learn": ["sklearn"],
    "sklearn": ["scikit-learn"],
    "gcp": ["google cloud"],
    "google cloud": ["gcp"],
}

_IMPORTANCE_WEIGHT = {"must_have": 1.0, "preferred": 0.5, "unknown": 0.6}


def _norm(value) -> str:
    return normalize_text(value)


def _phrase_in(haystack: str, phrase: str) -> bool:
    needle = _norm(phrase)
    return bool(needle) and f" {needle} " in haystack


def _alias_phrases(phrase: str, extras=()) -> list[str]:
    key = _norm(phrase)
    aliases = list(_SYNONYMS.get(key, []))
    for alias in extras or []:
        aliases.append(str(alias))
    for canonical, values in _SYNONYMS.items():
        if key in [canonical] + values:
            aliases.append(canonical)
            aliases.extend(values)
    return [a for a in aliases if _norm(a) and _norm(a) != key]


def _contextual_match(text: str, phrase: str) -> bool:
    tokens = [t for t in _norm(phrase).split() if len(t) > 2 and t not in _STOPWORDS]
    if not tokens:
        return False
    sentences = re.split(r"(?<=[.;])|\n", _norm(text))
    for sentence in sentences:
        words = set(sentence.split())
        if all(token in words for token in tokens):
            return True
    return False


def keyword_coverage_weighted(jd: dict, text: str) -> dict:
    records: list[dict] = []
    seen: set[str] = set()

    def add(phrase, importance, aliases=(), record_id=""):
        key = _norm(phrase)
        if not key or key in seen:
            return
        seen.add(key)
        records.append(
            {
                "phrase": str(phrase).strip(),
                "importance": importance if importance in _IMPORTANCE_WEIGHT else "unknown",
                "aliases": [str(a).strip() for a in aliases if str(a).strip()],
                "id": record_id or f"req_{len(records) + 1:03d}",
            }
        )

    for req in jd.get("requirements") or []:
        if not isinstance(req, dict):
            continue
        phrase = req.get("phrase") or req.get("canonical_skill") or ""
        add(
            phrase,
            req.get("importance", "unknown"),
            req.get("alternatives") or [],
            str(req.get("requirement_id") or ""),
        )

    must = {_norm(x) for x in jd.get("must_have_skills") or []}
    nice = {_norm(x) for x in jd.get("nice_to_have_skills") or []}
    for kw in jd.get("ats_keywords") or []:
        key = _norm(kw)
        if not key:
            continue
        importance = "must_have" if key in must else "preferred" if key in nice else "unknown"
        add(kw, importance)

    haystack = " " + _norm(text) + " "
    covered: list[str] = []
    missing: list[str] = []
    details: list[dict] = []
    matched_counts = {"exact": 0, "alias": 0, "contextual": 0}
    required_total = required_covered = preferred_total = preferred_covered = 0
    weight_total = weight_covered = 0.0

    for record in records:
        weight = _IMPORTANCE_WEIGHT[record["importance"]]
        weight_total += weight
        if record["importance"] == "must_have":
            required_total += 1
        else:
            preferred_total += 1

        match_type = "none"
        if _phrase_in(haystack, record["phrase"]):
            match_type = "exact"
        elif any(_phrase_in(haystack, alias) for alias in _alias_phrases(record["phrase"], record["aliases"])):
            match_type = "alias"
        elif _contextual_match(text, record["phrase"]):
            match_type = "contextual"

        matched = match_type != "none"
        if matched:
            covered.append(record["phrase"])
            matched_counts[match_type] += 1
            weight_covered += weight
            if record["importance"] == "must_have":
                required_covered += 1
            else:
                preferred_covered += 1
        else:
            missing.append(record["phrase"])

        details.append(
            {
                "requirement_id": record["id"],
                "phrase": record["phrase"],
                "importance": record["importance"],
                "weight": weight,
                "match_type": match_type,
                "matched": matched,
            }
        )

    percent = round(100 * weight_covered / weight_total) if weight_total else 0
    return {
        "percent": percent,
        "covered": covered,
        "missing": missing,
        "total": len(records),
        "exact_matches": matched_counts["exact"],
        "alias_matches": matched_counts["alias"],
        "contextual_matches": matched_counts["contextual"],
        "required_total": required_total,
        "required_covered": required_covered,
        "preferred_total": preferred_total,
        "preferred_covered": preferred_covered,
        "details": details,
    }
