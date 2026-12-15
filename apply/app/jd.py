from __future__ import annotations

import re

from .base_resume import TECH_VOCAB

_CANONICAL = {
    "node": "node.js",
    "postgres": "postgresql",
    "restful": "rest api",
    "rest apis": "rest api",
    "llms": "llm",
    "sklearn": "scikit-learn",
    "gcp": "google cloud",
    "cv": "computer vision",
    "dl": "deep learning",
    "js": "javascript",
    "k8s": "kubernetes",
    "ai": "artificial intelligence",
}

_ALIASES = {
    "javascript": ["js"],
    "js": ["javascript"],
    "kubernetes": ["k8s"],
    "k8s": ["kubernetes"],
    "postgresql": ["postgres"],
    "postgres": ["postgresql"],
    "node.js": ["node js", "node"],
    "rest api": ["rest apis", "restful api"],
    "ci/cd": ["ci cd"],
    "machine learning": ["ml"],
    "ml": ["machine learning"],
    "deep learning": ["dl"],
    "computer vision": ["cv"],
    "nlp": ["natural language processing"],
    "natural language processing": ["nlp"],
    "artificial intelligence": ["ai"],
    "ai": ["artificial intelligence"],
    "scikit-learn": ["sklearn"],
    "sklearn": ["scikit-learn"],
    "google cloud": ["gcp"],
    "gcp": ["google cloud"],
}

_ROLE_WORDS = (
    "engineer", "developer", "scientist", "analyst", "architect", "manager", "consultant",
    "intern", "lead", "specialist", "researcher", "designer",
)

_REQUIRED_HINTS = (
    "must", "required", "require ", "experience with", "proficient", "strong ", "hands-on",
)

_PREFERRED_HINTS = ("nice to have", "preferred", "bonus", "plus", "desired", "a plus")

_RESPONSIBILITY_VERBS = (
    "build", "design", "develop", "lead", "own", "implement", "create", "work", "collaborate",
    "analyze", "deploy", "maintain", "deliver", "optimize", "research", "manage", "coordinate",
    "monitor", "identify", "handle", "support", "track", "plan", "review", "ensure",
)

_SECTION_PATTERNS = (
    (
        "languages",
        re.compile(
            r"^(?:mandatory\s+|required\s+)?(?:programming\s+)?languages?"
            r"(?:\s+(?:requirements?|skills?))?$",
            re.IGNORECASE,
        ),
    ),
    (
        "skills",
        re.compile(
            r"^(?:key\s+|technical\s+|required\s+|core\s+)?skills?"
            r"(?:\s+(?:required|needed|&\s*experience|and\s+experience))?$",
            re.IGNORECASE,
        ),
    ),
    (
        "responsibilities",
        re.compile(
            r"^(?:key\s+|main\s+|core\s+)?(?:responsibilit(?:y|ies)|duties|"
            r"what\s+you(?:'| wi)ll\s+do)$",
            re.IGNORECASE,
        ),
    ),
    (
        "requirements",
        re.compile(
            r"^(?:key\s+|minimum\s+|required\s+|basic\s+)?(?:requirements?|qualifications?)$"
            r"|^(?:ideal\s+candidate|who\s+you\s+are|about\s+you)$",
            re.IGNORECASE,
        ),
    ),
)

_NOISE_HINTS = (
    "we are hiring", "open positions", "budget", "work locations", "contact:", "contact :",
    "share your updated cv", "proficiency in the respective language",
    "looking for candidates with the following", "apply now", "job description",
)


def _sentences(text: str) -> list[str]:
    parts = re.split(r"(?<=[.!?])\s+|\n+", text)
    return [part.strip() for part in parts if part.strip()]


def _canonical(term: str) -> str:
    return _CANONICAL.get(term, term)


def _clean_markdown(value: str) -> str:
    value = re.sub(r"[*_`#>]+", " ", value)
    value = re.sub(r"[^\x00-\x7F]+", " ", value)
    return re.sub(r"\s+", " ", value).strip(" -|:.,")


def _clean_bullet(value: str) -> str:
    clean = _clean_markdown(value)
    clean = re.sub(r"^\d+\s*[\.\)]\s*", "", clean)
    clean = re.sub(r"^\d+\s+candidate\s*[:\-]\s*", "", clean, flags=re.IGNORECASE)
    clean = re.sub(r"^candidate\s*[:\-]\s*", "", clean, flags=re.IGNORECASE)
    clean = re.sub(r"^[-+*]\s*", "", clean)
    return clean.strip(" -|:.,")


def _section_heading(value: str) -> str:
    clean = _clean_bullet(value)
    low = clean.lower()
    if not clean or len(clean) > 90 or len(clean.split()) > 6 or clean.endswith("."):
        return ""
    if _PROSE_SKILL_START.match(clean):
        return ""
    for section, pattern in _SECTION_PATTERNS:
        if pattern.match(low):
            return section
    return ""


def _is_noise(value: str) -> bool:
    low = value.lower()
    if len(value) < 2 or len(value) > 160:
        return True
    if "@" in value or "http" in low or re.search(r"#\w+", value):
        return True
    return bool(any(hint in low for hint in _NOISE_HINTS))


def _role_candidate(value: str) -> str:
    clean = _clean_markdown(value)
    clean = re.sub(r"^(we are hiring|hiring|job opening|opening)\s*[|:\-]?\s*", "", clean, flags=re.IGNORECASE)
    for part in re.split(r"[|–—]", clean):
        candidate = part.strip(" -|:.,")
        if 4 <= len(candidate) <= 100 and any(word in candidate.lower() for word in _ROLE_WORDS):
            return candidate[:100]
    return ""


def _find_role(text: str) -> str:
    explicit = re.search(
        r"(?:job title|position|role)\s*[:\-]\s*([^\n]+)",
        text,
        re.IGNORECASE,
    )
    if explicit:
        candidate = _role_candidate(explicit.group(1))
        if candidate:
            return candidate
    for line in _sentences(text):
        candidate = _role_candidate(line)
        if candidate:
            return candidate
    return ""


def _find_company(text: str) -> str:
    match = re.search(r"\b(?:company|organization)\s*[:\-]\s*([^\n,;]{2,80})", text, re.IGNORECASE)
    if match:
        return match.group(1).strip()
    match = re.search(
        r"\b(?:at|join)\s+([A-Z][A-Za-z0-9&.\-]*(?:\s+[A-Z][A-Za-z0-9&.\-]*){0,3})",
        text,
    )
    if match:
        value = match.group(1).strip()
        if not any(word in value.lower() for word in _ROLE_WORDS):
            return value
    return ""


def _find_seniority(text: str) -> str:
    lower = text.lower()
    for word in ("intern", "junior", "senior", "staff", "lead", "principal"):
        if re.search(rf"\b{word}\b", lower):
            return word.capitalize()
    return "Unknown"


_PROSE_SKILL_START = re.compile(
    r"^(?:strong|solid|excellent|good|proven|hands[- ]on|experience|proficien\w*|"
    r"knowledge|familiar\w*|understanding|ability|must|required|require\b|"
    r"develop\w*|design\w*|build\w*|implement\w*|work\w*|collaborat\w*|lead\w*|"
    r"manage\w*|coordinat\w*|ensure\w*)\b",
    re.IGNORECASE,
)


def _is_prose_skill_line(value: str) -> bool:
    """True when a 'skills' line is really a sentence, not a list of skills.

    JD authors frequently write bullets such as
    "Strong experience in Artificial Intelligence, Machine Learning and Deep Learning".
    Treating the whole sentence as one atomic requirement makes the fit gate fail every
    evidence match, so only short list-style lines are kept verbatim.
    """
    words = value.split()
    return (
        len(value) > 60
        or len(words) > 8
        or bool(re.search(r"[.!?]\s*$", value))
        or bool(_PROSE_SKILL_START.match(value))
    )


def _add_skill_line(value: str, add_keyword) -> None:
    if not _is_prose_skill_line(value):
        add_keyword(value, value, required=True, category="skill")
        return
    # Prose bullet: keep only the concrete technologies named inside it.  The global
    # TECH_VOCAB scan has already discovered these; marking them required here is what
    # makes an inline "Python / PyTorch / Keras" mention count as a must-have.
    low = value.lower()
    for term in sorted(TECH_VOCAB, key=len, reverse=True):
        pattern = r"(?<![a-z0-9])" + re.escape(term) + r"(?![a-z0-9])"
        if re.search(pattern, low):
            add_keyword(_canonical(term), value, required=True, category="skill")


def extract_jd(text: str) -> dict:
    lower = text.lower()
    sentences = _sentences(text)
    keywords: list[str] = []
    keyword_keys: set[str] = set()
    sources: dict[str, str] = {}
    categories: dict[str, str] = {}
    required_keys: set[str] = set()
    preferred_keys: set[str] = set()

    def add_keyword(value: str, source: str = "", required: bool = False, category: str = "technical") -> None:
        clean = re.sub(r"\s+", " ", str(value or "")).strip(" -|:.,")
        if not clean:
            return
        key = clean.lower()
        if key not in keyword_keys:
            keyword_keys.add(key)
            keywords.append(clean)
            categories[key] = category
        if source:
            sources.setdefault(key, source[:240])
        if required:
            required_keys.add(key)

    for term in sorted(TECH_VOCAB, key=len, reverse=True):
        pattern = r"(?<![a-z0-9])" + re.escape(term) + r"(?![a-z0-9])"
        if re.search(pattern, lower):
            source = next((sentence for sentence in sentences if term in sentence.lower()), "")
            add_keyword(_canonical(term), source)

    section_lines: dict[str, list[str]] = {
        "skills": [],
        "languages": [],
        "responsibilities": [],
        "requirements": [],
    }
    current_section = ""
    for raw_line in text.splitlines():
        heading = _section_heading(raw_line)
        if heading:
            current_section = heading
            continue
        clean = _clean_bullet(raw_line)
        clean_low = clean.lower()
        if re.match(
            r"^(?:about us|benefits|perks|compensation|how to apply|apply now|"
            r"equal opportunity|share your updated cv)\b",
            clean_low,
        ):
            current_section = ""
            continue
        if not current_section or not clean or _is_noise(clean):
            continue
        section_lines[current_section].append(clean)

    for line in section_lines["skills"]:
        _add_skill_line(line, add_keyword)
    for line in section_lines["languages"]:
        add_keyword(line, line, required=True, category="language")

    for keyword in keywords:
        key = keyword.lower()
        if key in required_keys:
            continue
        for sentence in sentences:
            sent = sentence.lower()
            if any(hint in sent for hint in _REQUIRED_HINTS) and key in sent:
                required_keys.add(key)
                sources.setdefault(key, sentence[:240])
                break
            if any(hint in sent for hint in _PREFERRED_HINTS) and key in sent:
                preferred_keys.add(key)
                sources.setdefault(key, sentence[:240])
                break

    requirements = []
    for index, keyword in enumerate(keywords[:50], start=1):
        key = keyword.lower()
        if key in required_keys:
            importance = "must_have"
        elif key in preferred_keys:
            importance = "preferred"
        else:
            importance = "unknown"
        requirements.append(
            {
                "requirement_id": f"req_{index:03d}",
                "phrase": keyword,
                "canonical_skill": keyword,
                "category": categories.get(key, "technical"),
                "importance": importance,
                "evidence_type": "hands_on_project_or_work",
                "alternatives": list(_ALIASES.get(key, [])),
                "source_span": sources.get(key, ""),
            }
        )

    responsibilities = section_lines["responsibilities"][:8]
    if not responsibilities:
        responsibilities = [
            sentence[:240]
            for sentence in sentences
            if any(sentence.lower().startswith(verb) for verb in _RESPONSIBILITY_VERBS)
        ][:8]

    location_match = re.search(
        r"(?:work\s+locations?|location)\s*[:\-]\s*([^\n]+)",
        text,
        re.IGNORECASE,
    )
    location = _clean_markdown(location_match.group(1))[:80] if location_match else ""

    return {
        "role": _find_role(text),
        "company": _find_company(text),
        "seniority": _find_seniority(text),
        "location": location,
        "must_have_skills": [
            keyword for keyword in keywords[:50] if keyword.lower() in required_keys
        ],
        "nice_to_have_skills": [
            keyword for keyword in keywords[:50] if keyword.lower() in preferred_keys
        ],
        "responsibilities": responsibilities,
        "ats_keywords": keywords[:50],
        "tone": "formal",
        "requirements": requirements,
        "source": "deterministic",
    }
