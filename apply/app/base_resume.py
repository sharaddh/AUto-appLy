"""Parse the master resume (.tex) into structured JSON, and rebuild a tailored version.

The parser targets the command-based LaTeX template found in
``SharadRathore_Resume.tex`` (\\resumeSubheading, \\resumeProjectHeading,
\\resumeItem, \\section{...}). If the file cannot be parsed it returns None and
the caller can fall back to raw text.
"""
from __future__ import annotations

import copy
import json
import re
from pathlib import Path

from .schemas import EvidenceFact


class ResumeParseError(ValueError):
    """The .tex source contains content the parser would silently lose."""


# --------------------------------------------------------------------------- #
# Low-level LaTeX helpers
# --------------------------------------------------------------------------- #

_CMD_RE = re.compile(r"\\(resumeSubheading|resumeProjectHeading|resumeItem)(?![a-zA-Z])")


def _parse_braced(s: str, i: int) -> tuple[list[str], int]:
    """From position i, read consecutive {...} groups (skipping [optional] groups)."""
    args: list[str] = []
    n = len(s)
    while i < n:
        while i < n and s[i] in " \t\r\n":
            i += 1
        if i < n and s[i] == "[":
            depth = 0
            while i < n:
                if s[i] == "[":
                    depth += 1
                elif s[i] == "]":
                    depth -= 1
                    if depth == 0:
                        i += 1
                        break
                i += 1
            continue
        if i < n and s[i] == "{":
            depth = 0
            buf: list[str] = []
            j = i
            while j < n:
                c = s[j]
                if c == "{":
                    depth += 1
                    if depth == 1:
                        j += 1
                        continue
                elif c == "}":
                    depth -= 1
                    if depth == 0:
                        j += 1
                        break
                buf.append(c)
                j += 1
            args.append("".join(buf))
            i = j
        else:
            break
    return args, i


def _strip_comments(tex: str) -> str:
    """Remove LaTeX % comments without touching escaped \\%."""
    return re.sub(r"(?<!\\)%.*$", "", tex, flags=re.MULTILINE)


def _split_items(value: str) -> list[str]:
    """Split a comma list but keep commas that are inside parentheses."""
    items: list[str] = []
    buf: list[str] = []
    depth = 0
    for ch in value:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        if ch == "," and depth == 0:
            items.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    if buf:
        items.append("".join(buf).strip())
    return [i for i in items if i]


def _tokens(region: str) -> list[tuple[str, list[str]]]:
    out: list[tuple[str, list[str]]] = []
    for m in _CMD_RE.finditer(region):
        args, _ = _parse_braced(region, m.end())
        out.append((m.group(1), args))
    return out


def _clean(t: str) -> str:
    """Convert a small LaTeX snippet into plain ATS text."""
    t = t.replace("\\\\", " ")
    t = re.sub(r"\\href\{[^}]*\}\{([^}]*)\}", r"\1", t)
    t = re.sub(r"\\textbf\{([^{}]*)\}", r"\1", t)
    t = re.sub(r"\\emph\{([^{}]*)\}", r"\1", t)
    t = t.replace("$|$", "|")
    t = (
        t.replace("\\&", "&")
        .replace("\\%", "%")
        .replace("\\$", "$")
        .replace("\\#", "#")
        .replace("\\_", "_")
    )
    t = re.sub(r"\\[a-zA-Z]+\*?(\[[^\]]*\])?", "", t)
    t = t.replace("{", "").replace("}", "")
    t = re.sub(r"\s+", " ", t).strip()
    return t


def _arg(args: list[str], idx: int) -> str:
    return _clean(args[idx]) if idx < len(args) else ""


TECH_VOCAB = {
    "python", "java", "javascript", "typescript", "react", "react native", "node.js", "node",
    "express", "django", "flask", "fastapi", "spring", "sql", "mysql", "postgresql", "postgres",
    "mongodb", "redis", "docker", "kubernetes", "aws", "azure", "gcp", "git", "github", "rest api",
    "rest apis", "restful", "graphql", "html", "css", "tailwind", "bootstrap", "pandas", "numpy",
    "scikit-learn", "sklearn", "tensorflow", "pytorch", "keras", "matplotlib", "jupyter", "excel",
    "power bi", "tableau", "linux", "unix", "figma", "jira", "agile", "scrum", "ci/cd", "jenkins",
    "terraform", "ansible", "kafka", "spark", "hadoop", "celery", "rabbitmq", "nginx", "apache",
    "llm", "llms", "generative ai", "artificial intelligence", "ai", "machine learning",
    "deep learning", "computer vision", "nlp",
    "data analysis", "data structures", "algorithms", "oop", "microservices", "multithreading",
    "networking", "cybersecurity", "blockchain", "android", "ios", "flutter", "matlab", "opencv",
    "mediapipe", "transformers", "hugging face", "langchain", "streamlit", "selenium",
}

_NUM_RE = re.compile(r"(?<![\w])(\d+(?:\.\d+)?\s?(?:\+|x|%|k|m|b)?)", re.IGNORECASE)
_DATE_RE = re.compile(
    r"(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{4}"
    r"|\b(?:19|20)\d{2}\b(?:\s*[-–—]\s*(?:(?:19|20)\d{2}|present|current))?",
    re.IGNORECASE,
)
_AWARD_RE = re.compile(
    r"(?:runner[- ]?up|winner|award|awarded|certified|certification|hackathon|scholarship)[^.,;\n]*",
    re.IGNORECASE,
)


def _find_terms(text: str, terms) -> list[str]:
    lower = str(text or "").lower()
    found: list[str] = []
    for term in sorted({str(t).strip().lower() for t in terms if str(t).strip()}):
        pattern = r"(?<![a-z0-9])" + re.escape(term) + r"(?![a-z0-9])"
        if re.search(pattern, lower):
            found.append(term)
    return found


def normalize_text(value) -> str:
    text = str(value or "").lower().replace("&", " and ")
    text = re.sub(r"[^a-z0-9+#. ]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _dedupe(values) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for value in values:
        v = str(value).strip()
        key = v.lower()
        if v and key not in seen:
            seen.add(key)
            out.append(v)
    return out


def extract_entities(
    text: str,
    technologies=(),
    employers=(),
    titles=(),
) -> dict[str, list[str]]:
    raw = str(text or "")
    return {
        "technologies": _find_terms(raw, set(TECH_VOCAB) | set(technologies)),
        "metrics": _dedupe(m.group(0).strip() for m in _NUM_RE.finditer(raw)),
        "dates": _dedupe(m.group(0).strip() for m in _DATE_RE.finditer(raw)),
        "employers": _find_terms(raw, employers),
        "titles": _find_terms(raw, titles),
        "certifications_awards": _dedupe(m.group(0).strip() for m in _AWARD_RE.finditer(raw)),
    }


def build_facts(resume: dict) -> list[dict]:
    skills_items = [i.strip().lower() for s in resume.get("skills", []) for i in s.get("items", [])]
    employers = [e.get("company", "").strip().lower() for e in resume.get("experience", [])]
    titles = [e.get("title", "").strip().lower() for e in resume.get("experience", [])]
    titles += [p.get("name", "").strip().lower() for p in resume.get("projects", [])]
    tech = set(skills_items) | set(TECH_VOCAB)
    common = {"technologies": tech, "employers": employers, "titles": titles}
    facts: list[EvidenceFact] = []

    def add(fact_id, fact_type, section, text, transformations, **entity_args):
        facts.append(
            EvidenceFact(
                fact_id=fact_id,
                type=fact_type,
                source_section=section,
                original_text=str(text or ""),
                entities=extract_entities(str(text or ""), **entity_args),
                verified=True,
                allowed_transformations=list(transformations),
            )
        )

    header = resume.get("header", {})
    add(
        "header",
        "contact",
        "header",
        " ".join(
            [header.get("name", ""), header.get("phone", ""), header.get("email", "")]
            + [ln.get("text", "") for ln in header.get("links", [])]
        ),
        [],
    )
    add(
        "summary",
        "summary",
        "summary",
        resume.get("summary", ""),
        ["rephrase", "keyword_surface"],
        **common,
    )
    add(
        "skills",
        "skills",
        "skills",
        ", ".join(
            f"{s.get('category', '')}: {', '.join(s.get('items', []))}"
            for s in resume.get("skills", [])
        ),
        ["select", "reorder"],
        **common,
    )
    for i, e in enumerate(resume.get("education", [])):
        text = " ".join(str(e.get(k, "")) for k in ("institution", "location", "degree", "dates"))
        add(f"edu{i}", "education", f"education[{i}]", text, [], **common)
    for i, e in enumerate(resume.get("experience", [])):
        text = " ".join(str(e.get(k, "")) for k in ("title", "company", "dates"))
        add(f"exp{i}_head", "experience_heading", f"experience[{i}]", text, [], **common)
        for b in e.get("bullets", []):
            add(
                b["id"],
                "experience_bullet",
                f"experience[{i}].bullets[{b['id']}]",
                b["text"],
                ["rephrase", "concise_rephrase", "keyword_surface"],
                **common,
            )
    for i, p in enumerate(resume.get("projects", [])):
        text = " ".join([p.get("name", ""), p.get("tech", "")])
        add(f"proj{i}_head", "project_heading", f"projects[{i}]", text, [], **common)
        for b in p.get("bullets", []):
            add(
                b["id"],
                "project_bullet",
                f"projects[{i}].bullets[{b['id']}]",
                b["text"],
                ["rephrase", "concise_rephrase", "keyword_surface"],
                **common,
            )
    for a in resume.get("achievements", []):
        add(
            a["id"],
            "achievement",
            f"achievements[{a['id']}]",
            a["text"],
            ["select", "rephrase"],
            **common,
        )
    return [f.model_dump() for f in facts]


def fact_index(resume: dict) -> dict[str, dict]:
    facts = resume.get("facts") or build_facts(resume)
    return {f["fact_id"]: f for f in facts}


def approved_entities(resume: dict) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for fact in resume.get("facts") or build_facts(resume):
        for kind, values in fact.get("entities", {}).items():
            out.setdefault(kind, set()).update(str(v).lower() for v in values)
    return out


def approved_skill_items(resume: dict) -> set[str]:
    return {
        normalize_text(item)
        for group in resume.get("skills", [])
        for item in group.get("items", [])
        if str(item).strip()
    }


# --------------------------------------------------------------------------- #
# Section splitting
# --------------------------------------------------------------------------- #

def _split_sections(tex: str) -> tuple[str, dict[str, str]]:
    start = tex.find("\\begin{document}")
    body = tex[start:] if start != -1 else tex
    end = body.find("\\end{document}")
    if end != -1:
        body = body[:end]

    headers = list(re.finditer(r"\\section\{([^}]*)\}", body))
    sections: dict[str, str] = {}
    seen: set[str] = set()
    for i, m in enumerate(headers):
        name = m.group(1).strip()
        key = name.lower()
        if key in seen:
            raise ResumeParseError(f"Duplicate section heading: {name}")
        seen.add(key)
        s = m.end()
        e = headers[i + 1].start() if i + 1 < len(headers) else len(body)
        sections[name] = body[s:e]

    pre_header = body[: headers[0].start()] if headers else body
    return pre_header, sections


# --------------------------------------------------------------------------- #
# Parser
# --------------------------------------------------------------------------- #

_SECTION_ALIASES = {
    "summary": {"summary", "profile", "objective"},
    "education": {"education"},
    "experience": {"experience", "work experience"},
    "projects": {"projects", "project"},
    "skills": {"technical skills", "skills"},
    "achievements": {"achievements", "achievements / extra-curricular activities"},
}
_KNOWN_SECTIONS = {name for names in _SECTION_ALIASES.values() for name in names}


def _count_commands(region: str, command: str) -> int:
    return sum(1 for kind, _ in _tokens(region) if kind == command)


def _count_plain_items(region: str) -> int:
    return len(re.findall(r"\\item(?![a-zA-Z])", region))


def _validate_parse(sections: dict[str, str], resume: dict) -> None:
    if not sections:
        raise ResumeParseError("No LaTeX sections found; the resume format is unsupported")

    unknown = [name for name in sections if name.strip().lower() not in _KNOWN_SECTIONS]
    if unknown:
        raise ResumeParseError(
            "Unsupported section(s) would be lost: " + ", ".join(sorted(unknown))
        )
    for canonical, aliases in _SECTION_ALIASES.items():
        present = [name for name in sections if name.strip().lower() in aliases]
        if len(present) > 1:
            raise ResumeParseError(
                f"Multiple {canonical} sections would overwrite each other: "
                + ", ".join(sorted(present))
            )

    required = {
        "education": ("Education", resume["education"]),
        "experience": ("Experience", resume["experience"]),
        "projects": ("Projects", resume["projects"]),
        "skills": ("Skills", resume["skills"]),
        "achievements": ("Achievements", resume["achievements"]),
    }
    for name, region in sections.items():
        key = name.strip().lower()
        if key in _SECTION_ALIASES["summary"] and region.strip() and not resume["summary"]:
            raise ResumeParseError("Summary section parsed as empty")
        for canonical, (label, parsed) in required.items():
            if key in _SECTION_ALIASES[canonical] and region.strip() and not parsed:
                raise ResumeParseError(f"{label} section parsed as empty")

    edu_region = _first(sections, "education")
    if edu_region and _count_commands(edu_region, "resumeSubheading") != len(resume["education"]):
        raise ResumeParseError("Education entries were lost while parsing")

    exp_region = _first(sections, "experience", "work experience")
    if exp_region:
        if _count_plain_items(exp_region):
            raise ResumeParseError("Experience section uses unsupported plain \\item bullets")
        expected_heads = _count_commands(exp_region, "resumeSubheading")
        actual_heads = len(resume["experience"])
        if expected_heads != actual_heads:
            raise ResumeParseError("Experience headings were lost while parsing")
        expected_bullets = _count_commands(exp_region, "resumeItem")
        actual_bullets = sum(len(entry["bullets"]) for entry in resume["experience"])
        if expected_bullets != actual_bullets:
            raise ResumeParseError("Experience bullets were lost while parsing")

    proj_region = _first(sections, "projects", "project")
    if proj_region:
        if _count_plain_items(proj_region):
            raise ResumeParseError("Projects section uses unsupported plain \\item bullets")
        expected_heads = _count_commands(proj_region, "resumeProjectHeading")
        actual_heads = len(resume["projects"])
        if expected_heads != actual_heads:
            raise ResumeParseError("Project headings were lost while parsing")
        expected_bullets = _count_commands(proj_region, "resumeItem")
        actual_bullets = sum(len(entry["bullets"]) for entry in resume["projects"])
        if expected_bullets != actual_bullets:
            raise ResumeParseError("Project bullets were lost while parsing")

    ach_region = _first(sections, "achievements", "achievements / extra-curricular activities")
    if ach_region:
        expected_bullets = _count_commands(ach_region, "resumeItem") + _count_plain_items(ach_region)
        actual_bullets = len(resume["achievements"])
        if expected_bullets != actual_bullets:
            raise ResumeParseError("Achievement bullets were lost while parsing")

    for entry in resume["experience"] + resume["projects"]:
        for bullet in entry["bullets"]:
            if not bullet["text"].strip():
                raise ResumeParseError(f"Bullet {bullet['id']} parsed as empty")
    for item in resume["achievements"]:
        if not item["text"].strip():
            raise ResumeParseError(f"Achievement {item['id']} parsed as empty")
    ids = [b["id"] for e in resume["experience"] + resume["projects"] for b in e["bullets"]]
    ids += [a["id"] for a in resume["achievements"]]
    if len(ids) != len(set(ids)):
        raise ResumeParseError("Duplicate bullet ids generated")


def parse_base_resume(tex: str) -> dict:
    tex = _strip_comments(tex)
    pre_header, sections = _split_sections(tex)

    # ---- header ----
    name = ""
    m = re.search(r"\\Huge\s*\\textbf\{([^}]*)\}", pre_header)
    if m:
        name = _clean(m.group(1))
    if not name:
        m = re.search(r"\\Huge\s*\{?[^\\{}]*\\textbf\{([^}]*)\}", pre_header)
        name = _clean(m.group(1)) if m else ""

    phone = ""
    m = re.search(r"Phone:\s*([+\d\-\s]+)", pre_header) or re.search(
        r"(\+?\d[\d\-\s]{7,}\d)", pre_header
    )
    if m:
        phone = m.group(1).strip()

    email = ""
    m = re.search(r"mailto:([^}]+)", pre_header) or re.search(
        r"([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})", pre_header
    )
    if m:
        email = m.group(1).strip()

    links: list[dict] = []
    for m in re.finditer(r"\\href\{(https?://[^}]+)\}\{([^}]*)\}", pre_header):
        url = m.group(1).strip()
        display = _clean(m.group(2)) or url
        if "github.com" in url:
            label = "GitHub"
        elif "leetcode.com" in url:
            label = "LeetCode"
        elif "linkedin.com" in url:
            label = "LinkedIn"
        else:
            label = display
        links.append({"label": label, "url": url, "text": display})

    resume: dict = {
        "header": {"name": name, "phone": phone, "email": email, "links": links},
        "summary": "",
        "education": [],
        "experience": [],
        "projects": [],
        "skills": [],
        "achievements": [],
    }

    # ---- summary ----
    for key in sections:
        if key.lower() in ("summary", "profile", "objective"):
            resume["summary"] = _clean(sections[key])
            break

    # ---- education ----
    edu_region = _first(sections, "education")
    if edu_region:
        for kind, args in _tokens(edu_region):
            if kind == "resumeSubheading":
                resume["education"].append(
                    {
                        "institution": _arg(args, 0),
                        "location": _arg(args, 1),
                        "degree": _arg(args, 2),
                        "dates": _arg(args, 3),
                    }
                )

    # ---- experience ----
    exp_region = _first(sections, "experience", "work experience")
    cur: dict | None = None
    if exp_region:
        cur = None
        for kind, args in _tokens(exp_region):
            if kind == "resumeSubheading":
                cur = {
                    "title": _arg(args, 0),
                    "dates": _arg(args, 1),
                    "company": _arg(args, 2),
                    "bullets": [],
                }
                resume["experience"].append(cur)
            elif kind == "resumeItem" and args:
                if cur is None:
                    cur = {"title": "", "dates": "", "company": "", "bullets": []}
                    resume["experience"].append(cur)
                cur["bullets"].append(_clean(args[0]))

    # ---- projects ----
    proj_region = _first(sections, "projects", "project")
    if proj_region:
        cur = None
        for kind, args in _tokens(proj_region):
            if kind == "resumeProjectHeading":
                raw = args[0] if args else ""
                name_m = re.search(r"\\textbf\{([^}]*)\}", raw)
                tech_m = re.search(r"\\emph\{([^}]*)\}", raw)
                proj_name = _clean(name_m.group(1)) if name_m else _clean(raw)
                tech = _clean(tech_m.group(1)) if tech_m else ""
                proj_links = []
                if len(args) > 1:
                    for lm in re.finditer(r"\\href\{([^}]+)\}\{([^}]*)\}", args[1]):
                        proj_links.append(
                            {"label": _clean(lm.group(2)) or "Link", "url": lm.group(1).strip()}
                        )
                cur = {
                    "name": proj_name,
                    "tech": tech,
                    "links": proj_links,
                    "bullets": [],
                }
                resume["projects"].append(cur)
            elif kind == "resumeItem" and args:
                if cur is None:
                    cur = {"name": "", "tech": "", "links": [], "bullets": []}
                    resume["projects"].append(cur)
                cur["bullets"].append(_clean(args[0]))

    # ---- skills ----
    skills_region = _first(sections, "technical skills", "skills")
    if skills_region:
        cut = skills_region.find("\\end{itemize}")
        if cut != -1:
            skills_region = skills_region[:cut]
        cat_matches = list(re.finditer(r"\\textbf\{([^:}]+):\}", skills_region))
        for i, m in enumerate(cat_matches):
            s = m.end()
            e = cat_matches[i + 1].start() if i + 1 < len(cat_matches) else len(skills_region)
            value = _clean(skills_region[s:e]).lstrip("& ").strip()
            items = _split_items(value)
            if items:
                resume["skills"].append(
                    {"category": _clean(m.group(1)).strip(), "items": items}
                )

    # ---- achievements ----
    ach_region = _first(sections, "achievements", "achievements / extra-curricular activities")
    if ach_region:
        # this template uses plain \item{...} in the achievements section
        for kind, args in _tokens(ach_region):
            if kind == "resumeItem" and args:
                resume["achievements"].append({"text": _clean(args[0])})
        if not resume["achievements"]:
            for m in re.finditer(r"\\item(?![a-zA-Z])", ach_region):
                args, _ = _parse_braced(ach_region, m.end())
                if args:
                    text = _clean(args[0])
                    if text:
                        resume["achievements"].append({"text": text})

    # ---- stable bullet ids for grounding / verification ----
    for i, e in enumerate(resume["experience"]):
        e["bullets"] = [
            {"id": f"exp{i}_b{j}", "text": t} for j, t in enumerate(e["bullets"])
        ]
    for i, p in enumerate(resume["projects"]):
        p["bullets"] = [
            {"id": f"proj{i}_b{j}", "text": t} for j, t in enumerate(p["bullets"])
        ]
    resume["achievements"] = [
        {"id": f"ach_b{i}", "text": a["text"]} for i, a in enumerate(resume["achievements"])
    ]
    _validate_parse(sections, resume)
    resume["facts"] = build_facts(resume)

    return resume


def _first(sections: dict[str, str], *names: str) -> str:
    lowered = {k.lower(): v for k, v in sections.items()}
    for n in names:
        if n in lowered:
            return lowered[n]
    return ""


# --------------------------------------------------------------------------- #
# Index of every grounding-allowed bullet id
# --------------------------------------------------------------------------- #

def bullet_ids(resume: dict) -> set[str]:
    ids: set[str] = set()
    for e in resume["experience"]:
        ids.update(b["id"] for b in e["bullets"])
    for p in resume["projects"]:
        ids.update(b["id"] for b in p["bullets"])
    ids.update(a["id"] for a in resume["achievements"])
    return ids


# --------------------------------------------------------------------------- #
# Build the final tailored resume from base + agent output
# --------------------------------------------------------------------------- #

def assemble(base: dict, state: dict) -> dict:
    res = copy.deepcopy(base)
    if state.get("summary"):
        res["summary"] = state["summary"]
    if state.get("skills"):
        res["skills"] = copy.deepcopy(state["skills"])

    rewrites: dict = state.get("bullet_rewrites") or {}

    for e in res["experience"]:
        for b in e["bullets"]:
            new = rewrites.get(b["id"])
            if isinstance(new, str) and new.strip():
                b["text"] = new.strip()

    for p in res["projects"]:
        for b in p["bullets"]:
            new = rewrites.get(b["id"])
            if isinstance(new, str) and new.strip():
                b["text"] = new.strip()

    selected = state.get("achievements_selected")
    if selected:
        keep = set(selected)
        res["achievements"] = [a for a in res["achievements"] if a["id"] in keep]
    for a in res["achievements"]:
        new = rewrites.get(a["id"])
        if isinstance(new, str) and new.strip():
            a["text"] = new.strip()

    for proposal in state.get("edit_proposals") or []:
        if not isinstance(proposal, dict):
            continue
        if proposal.get("status") in ("rejected", "reverted"):
            continue
        target = str(proposal.get("target_id", ""))
        text = proposal.get("proposed_text")
        if target == "summary" and isinstance(text, str) and text.strip():
            res["summary"] = text.strip()
        elif target == "skills" and isinstance(proposal.get("proposed_skills"), list):
            groups: list[dict] = []
            for group in proposal["proposed_skills"]:
                if not isinstance(group, dict):
                    continue
                items = [
                    str(item).strip()
                    for item in (group.get("items") or [])
                    if str(item).strip()
                ]
                groups.append({"category": str(group.get("category", "")).strip(), "items": items})
            if groups:
                res["skills"] = groups
        elif isinstance(text, str) and text.strip():
            for e in res["experience"]:
                for b in e["bullets"]:
                    if b["id"] == target:
                        b["text"] = text.strip()
            for p in res["projects"]:
                for b in p["bullets"]:
                    if b["id"] == target:
                        b["text"] = text.strip()
            for a in res["achievements"]:
                if a["id"] == target:
                    a["text"] = text.strip()

    return res


# --------------------------------------------------------------------------- #
# Text renderings used in prompts / scoring
# --------------------------------------------------------------------------- #

def _header_line(resume: dict) -> str:
    h = resume["header"]
    parts = [h.get("name", "")]
    contact = []
    if h.get("phone"):
        contact.append(h["phone"])
    if h.get("email"):
        contact.append(h["email"])
    contact += [ln.get("text") or ln.get("url") for ln in h.get("links", [])]
    if contact:
        parts.append(" | ".join(c for c in contact if c))
    return "\n".join(parts)


def resume_to_text(resume: dict) -> str:
    out: list[str] = [_header_line(resume), ""]

    if resume.get("summary"):
        out += ["SUMMARY", resume["summary"], ""]

    if resume["education"]:
        out.append("EDUCATION")
        for e in resume["education"]:
            out.append(
                f"{e['degree']} — {e['institution']} ({e['location']}) {e['dates']}".strip()
            )
        out.append("")

    if resume["experience"]:
        out.append("EXPERIENCE")
        for e in resume["experience"]:
            out.append(f"{e['title']} — {e['company']} ({e['dates']})")
            for b in e["bullets"]:
                out.append(f"- {b['text']}")
        out.append("")

    if resume["projects"]:
        out.append("PROJECTS")
        for p in resume["projects"]:
            out.append(f"{p['name']} | {p['tech']}")
            for b in p["bullets"]:
                out.append(f"- {b['text']}")
        out.append("")

    if resume["skills"]:
        out.append("SKILLS")
        for s in resume["skills"]:
            out.append(f"{s['category']}: {', '.join(s['items'])}")
        out.append("")

    if resume["achievements"]:
        out.append("ACHIEVEMENTS")
        for a in resume["achievements"]:
            out.append(f"- {a['text']}")
        out.append("")

    return "\n".join(out).strip()


def base_indexed_text(base: dict) -> str:
    """Like resume_to_text but with bullet IDs so the tailoring agent can target edits."""
    out: list[str] = [_header_line(base), ""]

    if base.get("summary"):
        out += ["SUMMARY", base["summary"], ""]

    if base["education"]:
        out.append("EDUCATION")
        for e in base["education"]:
            out.append(
                f"{e['degree']} — {e['institution']} ({e['location']}) {e['dates']}".strip()
            )
        out.append("")

    if base["skills"]:
        out.append("SKILLS (choose/reorder categories + items, do not invent items)")
        for s in base["skills"]:
            out.append(f"{s['category']}: {', '.join(s['items'])}")
        out.append("")

    out.append("EXPERIENCE (bullets, with IDs)")
    for e in base["experience"]:
        out.append(f"{e['title']} — {e['company']} ({e['dates']})")
        for b in e["bullets"]:
            out.append(f"  [{b['id']}] {b['text']}")
    out.append("")

    out.append("PROJECTS (bullets, with IDs)")
    for p in base["projects"]:
        out.append(f"{p['name']} | {p['tech']}")
        for b in p["bullets"]:
            out.append(f"  [{b['id']}] {b['text']}")
    out.append("")

    out.append("ACHIEVEMENTS (bullets, with IDs)")
    for a in base["achievements"]:
        out.append(f"  [{a['id']}] {a['text']}")
    out.append("")

    return "\n".join(out).strip()


# --------------------------------------------------------------------------- #
# Persistence
# --------------------------------------------------------------------------- #

def save_json(resume: dict, path: str | Path) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(resume, indent=2, ensure_ascii=False), encoding="utf-8")
