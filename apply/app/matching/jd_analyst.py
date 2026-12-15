from __future__ import annotations

import re

from ..jd import extract_jd

_LANGUAGES = {
    "korean": "Korean",
    "japanese": "Japanese",
    "thai": "Thai",
    "english": "English",
    "mandarin": "Mandarin",
    "chinese": "Chinese",
    "spanish": "Spanish",
    "french": "French",
    "german": "German",
    "vietnamese": "Vietnamese",
    "indonesian": "Indonesian",
    "bahasa": "Bahasa",
    "portuguese": "Portuguese",
    "arabic": "Arabic",
    "hindi": "Hindi",
    "tamil": "Tamil",
    "telugu": "Telugu",
}

_MANDATORY_HINTS = (
    "mandatory",
    "required",
    "require ",
    "proficiency",
    "proficient",
    "fluent",
    "native",
    "must ",
)

_DOMAIN_HINTS = (
    ("trade_operations", ("trade operations", "import", "export", "customs", "logistics", "supply chain")),
    ("data", ("data scientist", "data analyst", "machine learning", "data analysis", "analytics")),
    ("software", ("software", "backend", "frontend", "full-stack", "full stack", "engineer", "developer")),
)


def _norm(value: str) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip().lower()


def _languages_in(value: str) -> list[str]:
    low = _norm(value)
    found: list[str] = []
    for alias, canonical in _LANGUAGES.items():
        if re.search(rf"\b{re.escape(alias)}\b", low):
            found.append(canonical)
    return found


def _language_blockers(text: str, seed: dict) -> list[dict]:
    blockers: list[dict] = []
    seen: set[str] = set()
    for requirement in seed.get("requirements", []) or []:
        if not isinstance(requirement, dict) or requirement.get("category") != "language":
            continue
        for language in _languages_in(str(requirement.get("phrase", ""))):
            if language in seen:
                continue
            seen.add(language)
            blockers.append(
                {
                    "kind": "language",
                    "phrase": language,
                    "severity": "critical",
                    "reason": f"Mandatory language required: {language}",
                    "source_span": str(requirement.get("source_span", ""))[:240],
                }
            )

    for line in text.splitlines():
        low = _norm(line)
        if not any(hint in low for hint in _MANDATORY_HINTS):
            continue
        for language in _languages_in(line):
            if language in seen:
                continue
            # English is required by virtually every posting and is normally implied by
            # an English-language resume.  Treating "excellent English communication"
            # as a critical blocker made ordinary software JDs unapplicable.
            if language == "English" and not re.search(
                r"\benglish\s+language\b|\bnative\s+english\b|\bfluent\s+english\b", low
            ):
                continue
            seen.add(language)
            blockers.append(
                {
                    "kind": "language",
                    "phrase": language,
                    "severity": "critical",
                    "reason": f"Mandatory language required: {language}",
                    "source_span": line.strip()[:240],
                }
            )
    return blockers


def _other_blockers(text: str) -> list[dict]:
    blockers: list[dict] = []
    checks = (
        (
            "authorization",
            r"\b(?:must be (?:legally )?authorized|work authorization required|authorized to work)\b",
            "Work authorization is required",
        ),
        (
            "clearance",
            r"\b(?:must (?:have|hold) (?:an? )?(?:active )?security clearance|security clearance required)\b",
            "Security clearance is required",
        ),
        (
            "certification",
            r"\b(?:must (?:have|hold) .{0,40}(?:certification|license)|certification required|license required)\b",
            "A mandatory certification or license is required",
        ),
    )
    for kind, pattern, reason in checks:
        match = re.search(pattern, text, re.IGNORECASE | re.DOTALL)
        if match:
            blockers.append(
                {
                    "kind": kind,
                    "phrase": match.group(0)[:120],
                    "severity": "warning",
                    "reason": reason,
                    "source_span": match.group(0)[:240],
                }
            )
    if re.search(r"\b(?:on-?site only|must (?:be based|reside|relocate)|no relocation)\b", text, re.IGNORECASE):
        match = re.search(
            r"\b(?:on-?site only|must (?:be based|reside|relocate)[^.\n]*|no relocation)\b",
            text,
            re.IGNORECASE,
        )
        blockers.append(
            {
                "kind": "location",
                "phrase": (match.group(0) if match else "location constraint")[:120],
                "severity": "warning",
                "reason": "Location or relocation constraint may affect fit",
                "source_span": (match.group(0) if match else "")[:240],
            }
        )
    return blockers


def _domain(text: str, role: str) -> str:
    haystack = f"{role} {text}".lower()
    for name, hints in _DOMAIN_HINTS:
        if any(hint in haystack for hint in hints):
            return name
    return "general"


def _normalized_requirements(seed: dict, language_blockers: list[dict]) -> list[dict]:
    requirements: list[dict] = []
    seen: set[str] = set()
    for requirement in seed.get("requirements", []) or []:
        if not isinstance(requirement, dict) or requirement.get("category") == "language":
            continue
        key = _norm(requirement.get("phrase", ""))
        if not key or key in seen:
            continue
        seen.add(key)
        requirements.append(dict(requirement))

    for index, blocker in enumerate(language_blockers, start=1):
        language = blocker["phrase"]
        key = _norm(language)
        if key in seen:
            continue
        seen.add(key)
        requirements.append(
            {
                "requirement_id": f"req_lang_{index:03d}",
                "phrase": language,
                "canonical_skill": language,
                "category": "language",
                "importance": "must_have",
                "evidence_type": "language_proficiency",
                "alternatives": [f"{language} language"],
                "source_span": blocker.get("source_span", ""),
            }
        )
    return requirements


def analyze_jd(text: str, role: str = "", company: str = "") -> dict:
    seed = extract_jd(text)
    if role:
        seed["role"] = role
    if company:
        seed["company"] = company

    language_blockers = _language_blockers(text, seed)
    blockers = language_blockers + _other_blockers(text)
    requirements = _normalized_requirements(seed, language_blockers)
    must_have = [
        str(requirement["phrase"])
        for requirement in requirements
        if requirement.get("importance") == "must_have"
    ]
    nice_to_have = [
        str(requirement["phrase"])
        for requirement in requirements
        if requirement.get("importance") == "preferred"
    ]
    ats_keywords = list(dict.fromkeys(str(requirement["phrase"]) for requirement in requirements))

    return {
        **seed,
        "domain": _domain(text, str(seed.get("role", ""))),
        "requirements": requirements,
        "must_have_skills": must_have,
        "nice_to_have_skills": nice_to_have,
        "ats_keywords": ats_keywords,
        "blockers": blockers,
        "critical_blocker_count": sum(
            1 for blocker in blockers if blocker.get("severity") == "critical"
        ),
        "source": "deterministic",
    }
