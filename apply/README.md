# Resume Tailoring Agent — README / Model Onboarding Guide

> **Audience:** an AI model (or engineer) that must understand, modify, or operate this
> repository without reading every source file first. This document is intentionally
> exhaustive: it explains the architecture, every module, the graph, the data contracts,
> the deterministic algorithms, the configuration, the outputs, the tests, and the
> non-negotiable invariants.
>
> **Status of this file:** there was no README in the repository before this one. It was
> generated from a full read of the source tree (all `app/**`, `main.py`, `tests/**`,
> `config.yaml`, `pyproject.toml`, `scripts/ci.py`, `requirements*.txt`, `samples/**`, and
> the architecture report extracted to `data/report_extract.txt`).

---

## 0. The one-paragraph mental model

This is a **Python 3.11 CLI** that takes a **job description (JD)** plus a **master LaTeX
resume**, and produces a **tailored resume** (`resume.tex`, `resume.docx`, optional
`resume.pdf`), an optional **cover letter**, a **`report.json`** of deterministic metrics,
and a **`run_manifest.json`** for provenance. It runs a **LangGraph** state machine with a
full multi-node path and a one-LLM-call "lite" path. Its core design principle is:

> **Facts are immutable. The LLM may only *propose* edits against stable fact/bullet IDs.
> Deterministic Python decides whether edits are allowed, validates the final artifact,
> computes metrics, and blocks unsafe output.**

Everything expensive or opinion-based is minimized: JD analysis, matching, scoring,
validation, sanitization, and rendering are deterministic. Only summary writing, bullet
rewriting, and cover-letter drafting call an LLM — and only **free** OpenRouter models are
allowed (zero-cost guard). If the free quota fails, the pipeline degrades to deterministic
fallbacks instead of crashing or spending money.

---

## 1. Quick start

```bash
# 1) Install (Python 3.11+)
python -m venv .venv
# Windows: .venv\Scripts\activate    |  POSIX: source .venv/bin/activate
pip install -r requirements.txt
pip install -r requirements-dev.txt   # tests + lint + typecheck

# 2) Run fully offline with deterministic fixtures (no API key needed)
python main.py --jd samples/sample_jd.txt --mock

# 3) Run against free OpenRouter models (needs free API keys, see §5)
python main.py --jd samples/sample_jd.txt --live --base "..\resume\SharadRathore_Resume.tex"

# 4) JD from stdin, raw text, or PDF
python main.py --jd - < job.txt
python main.py --jd "Paste the entire job description here..."
python main.py --jd posting.pdf --company Acme --role "Backend Engineer"

# 5) Full CI gate (compile + pytest + ruff + mypy)
python scripts/ci.py
```

**Important path gotcha:** `config.yaml` sets
`paths.base_resume: "../resume/SharadRathore_Resume.tex"`. Relative paths in `config.yaml`
are resolved **relative to the config file's directory** (`D:\apply`), so this points at
`D:\resume\SharadRathore_Resume.tex`. Override it with `--base <path>` or edit the config.
The base resume **must** be `.tex`/`.latex`; other formats are rejected at startup.

**Exit codes (stable integration contract):** `0` completed · `1` unexpected pipeline error · `2`
input/config/base/JD/client initialisation error · `3` completed but fit gate said `SKIP`
(no tailored materials) · `4` non-recoverable provider error (`ProviderError`) · `5` completed
but verdict is `STRETCH` (or a `--force`d/lower-confidence run) · `6` completed but final
validation blocked (`DRAFT — REVIEW REQUIRED`). Completed runs also write a machine-readable
`outcome` and `exit_code` into `report.json` and `run_manifest.json`; see §10.

---

## 2. What the system does, end to end

```
                 ┌────────────────────────────────────────────────────────────┐
 argv/--jd ─────►│ main.py: load .env, config.yaml, parse base .tex, build LLM  │
                 │ client, invoke LangGraph, print summary                     │
                 └───────────────┬────────────────────────────────────────────┘
                                 │ initial state: jd_text, role, company,
                                 │ iteration=0, revision_notes=[], force
                                 ▼
   FULL GRAPH:  jd_analyst → matcher → fit_gate ──(SKIP & !force)──────────────┐
                                                └─► strategist → summary_writer │
                                                    → bullet_rewriter → score  │
                                                    → ats → humanize → verify  │
                                                    → decide ──(revise)────────┘
                                                    → sanitize → final_validate
                                                    → cover_letter → render → END

   LITE GRAPH:  lite_analyze → sanitize → final_validate → render → END

                                 │
                                 ▼
                 out/<company>_<role>_<YYYYmmdd_HHMMSS>/
                    resume.tex · resume.docx · [resume.pdf]
                    [cover_letter.txt · cover_letter.docx]
                    report.json · run_manifest.json
```

Two run modes exist independently of the mock/live switch:

| Mode | Graph | LLM calls | When |
|---|---|---|---|
| **full** (default) | 15 nodes, optional revision loop | 3 per pass (summary, bullets, cover letter) | `pipeline.lite_mode: false` |
| **lite** | 4 nodes | 1 (edit plan only) | `pipeline.lite_mode: true` |

Provider modes:

| Mode | Class | Needs key | Cost |
|---|---|---|---|
| `live` / `free` | `LLMClient` | Yes (OpenRouter) | $0 (free models only, enforced) |
| `mock` / `offline` / `fixture` | `MockLLMClient` | No | $0 |

`--mock`/`--live` override `provider.mode` from `config.yaml`.

---

## 3. Repository map

```
D:\apply\
├── main.py                     # CLI entry point, env/config loading, base parsing, graph run, summary print
├── config.yaml                 # Provider, accounts, per-agent routing, models, parameters, pipeline, paths
├── pyproject.toml              # ruff / pytest / mypy configuration
├── requirements.txt            # runtime deps
├── requirements-dev.txt        # runtime + mypy/pytest/ruff
├── .env.example                # Key template (real .env is gitignored)
├── .gitignore                  # secrets, out/, data/, runs/, caches, archives
├── README.md                   # ← this file
├── Resume_Tailoring_Agent_Architecture_Optimization_Report.pdf
│                               # External review of an earlier snapshot (extracted to data/report_extract.txt)
├── app\
│   ├── __init__.py
│   ├── config.py               # YAML config loader; resolves paths relative to the config file
│   ├── state.py                # ApplicantState TypedDict (shared graph state)
│   ├── graph.py                # LangGraph wiring for full and lite modes
│   ├── nodes.py                # Pipeline class = composition of all agent mixins
│   ├── llm.py                  # OpenRouter client: accounts, model chains, retries, budgets, error classes
│   ├── free_models.py          # Zero-cost guard: rejects paid models / non-OpenRouter hosts
│   ├── mock.py                 # Deterministic offline LLM client
│   ├── prompts.py              # System prompts (lite, summary, bullets, cover letter; unused tailor prompt)
│   ├── schemas.py              # Pydantic models: SkillGroup, EvidenceFact, Requirement, JobDescription,
│   │                           #   EditProposal, ValidationIssue, Evaluation, RunManifest + parsers
│   ├── base_resume.py          # LaTeX parser, fact/entity extraction, assembly, text renderings, bullet IDs
│   ├── jd.py                   # Deterministic JD extraction (keywords, role, company, sections, requirements)
│   ├── textutil.py             # JSON extraction, keyword coverage (simple), LaTeX escaping, slug, file text load
│   ├── validation.py           # Backward-compatible facade re-exporting matching/policy/workflow/metrics
│   ├── outcome.py              # Stable APPLY/STRETCH/SKIP/DRAFT outcome + exit-code contract
│   ├── render.py               # LaTeX + DOCX + optional PDF rendering, render validation, report + manifest
│   ├── agents\
│   │   ├── base.py             # AgentMixin: safe LLM wrappers, degradation, edit processing, heuristics
│   │   ├── analysis.py         # jd_analyst, matcher, fit_gate, score, ats, humanize, verify, decide, lite_analyze
│   │   ├── tailoring.py        # strategist, summary_writer, bullet_rewriter, tailor
│   │   ├── gates.py            # sanitize, final_validate_node
│   │   ├── letter.py           # cover_letter
│   │   └── output.py           # render (calls render.render_all)
│   ├── matching\
│   │   ├── jd_analyst.py       # JD analysis on top of jd.extract_jd: domains, blockers, normalized requirements
│   │   ├── evidence.py         # Requirement → fact evidence map with strength/tier/match_type
│   │   ├── fit.py              # Deterministic fit gate: APPLY / STRETCH / SKIP
│   │   └── keywords.py         # Weighted keyword coverage, alias/phrase/contextual matching
│   ├── policy\
│   │   ├── issues.py           # Entity-gap checks, semantic-claim checks, issue construction/dedup
│   │   ├── proposals.py        # EditProposal validation against base facts/skills
│   │   ├── resume.py           # Final resume validation (sections, contact, claims, new skills, JD claims)
│   │   └── claims.py           # Facade: final_validate, validate_resume, validate_proposals
│   ├── workflow\
│   │   ├── edits.py            # Deterministic summary, skills rebuild, sanitize_state, proposals_to_state
│   │   └── strategy.py         # Deterministic edit strategy: focus terms, target bullet IDs, skill reorder
│   ├── metrics\
│   │   └── final.py            # Final deterministic metrics + Evaluation payload
│   ├── obs\
│   │   └── logging.py          # stderr logging with stable key=value format
│   ├── ingest\
│   │   └── fact_bank.py        # YAML fact bank loader (typed contract layer; tests only, not wired to pipeline)
│   └── domain\
│       └── contracts.py        # Frozen Pydantic contracts: Fact, Requirement, Edit, Issue, Tier
├── tests\                      # 15 pytest modules (see §14)
├── scripts\ci.py               # compileall → pytest → ruff → mypy
├── samples\
│   ├── sample_jd.txt           # Messy real-world "WE ARE HIRING" AI/ML JD
│   └── new.txt
├── data\                       # gitignored: parsed base_resume.json, sample/debug run outputs, report extract
└── out\                        # gitignored: default output root
```

---

## 4. Configuration reference (`config.yaml`)

### 4.1 `provider`

| Key | Meaning |
|---|---|
| `mode` | `live` (default), `free`, `mock`, `offline`, `fixture`. Mock modes need no keys. |
| `base_url` | Must be an OpenRouter host in live mode (`https://openrouter.ai/api/v1`). |
| `api_key_env` | Legacy single-key env var (`OPENROUTER_API_KEY`). |
| `headers` | Sent to every request: `HTTP-Referer`, `X-Title`. |

### 4.2 `accounts`

A list of `{name, key_env, base_url}`. Each account is only usable if its env var is set.
Configured accounts are `acc1`/`acc2`/`acc3` using `OPENROUTER_API_KEY_1..3`, all pointing at
OpenRouter. If none of the numbered keys exist, the legacy `OPENROUTER_API_KEY` is added as
account `legacy`. If nothing is configured the client raises at startup.

### 4.3 `agent_accounts`

Preferred account per LLM role: `tailor`, `summary`, `bullets`, `cover_letter`, `lite`.
`LLMClient._accounts_for(role)` puts the preferred account first, then tries every other
account (deduplicated).

### 4.4 `models`

Per-role model IDs plus `default` and `fallback_chain`. All must be free
(`openrouter/free` or a `*:free` ID) or configuration is rejected by `free_models.py`.
`LLMClient._models_for(role)` builds the de-duplicated chain:
`model_for(role)` → `default` → each `fallback_chain` entry.

### 4.5 `parameters`

| Key | Default | Meaning |
|---|---|---|
| `temperature` | 0.2 | Passed to every call unless a call overrides it. |
| `max_tokens` | 4096 | `max_completion_tokens`. |
| `attempts_per_model` | 1 (code default 2) | Attempts per model before moving to the next. |
| `backoff_base_seconds` | 2 | Exponential backoff base for rate limits. |
| `max_backoff_seconds` | 60 | Cap; also the "retry-after too large → stop" threshold. |
| `min_interval_seconds` | 1 | Minimum spacing between LLM calls (throttle). |
| `max_calls_per_run` | 10 | Hard per-run call budget (`CallBudgetExhausted` when hit). |
| `max_run_seconds` | 300 | Hard per-run wall-clock budget. |
| `request_timeout_seconds` | 60 | Per-request HTTP timeout. |
| `extra_body` | `{reasoning: {enabled: false, exclude: true}}` | Disables provider reasoning output. |

### 4.6 `pipeline`

| Key | Default | Used? | Meaning |
|---|---|---|---|
| `lite_mode` | `false` | Yes (`graph.py`) | Use the 1-call graph. |
| `max_iterations` | `1` | Yes (`decide`) | Max revision passes. |
| `target_match_score` | `82` | Yes (`decide`) | Revision triggers below this weighted coverage. |
| `max_ai_likeness` | `45` | **No** | Declared but unused; AI-likeness is diagnostic only. |
| `max_hallucinations` | `0` | **No** | Declared but unused; validation gates on deterministic issues instead. |
| `produce_cover_letter` | `true` | Yes (`letter.py`) | Skip cover letter when false or when output is blocked. |

### 4.7 `paths`

| Key | Meaning |
|---|---|
| `base_resume` | Master `.tex` path; relative to the config file's directory. |
| `output_dir` | Output root; relative to config directory. Each run gets a timestamped subfolder. |

`app/config.py` resolves every non-empty string under `paths` to an absolute path. `--out`
overrides `output_dir` at runtime; `--base` overrides `base_resume`.

### 4.8 Environment / `.env` resolution order (`main.py`)

1. `APPLY_ENV_FILE` if set,
2. `~/.apply/.env`,
3. `<repo>/.env`.

`load_dotenv` is called explicitly so the CLI works from any CWD. `config.load_config` also
calls `load_dotenv()` (CWD-relative) as a fallback for library use.

---

## 5. CLI reference (`main.py`)

| Flag | Required | Meaning |
|---|---|---|
| `--jd` | **yes** | Path to `.txt`/`.md`/`.pdf`, `-` for stdin, or raw JD text. |
| `--company` | no | Override company (output folder + prompts + report). |
| `--role` | no | Override job title. |
| `--base` | no | Override base `.tex` resume. |
| `--out` | no | Override output directory. |
| `--config` | no | Path to config YAML (default `<repo>/config.yaml`). |
| `--no-cover-letter` | no | Sets `pipeline.produce_cover_letter = false`. |
| `--force` | no | Tailor even when the fit gate verdict is `SKIP`. |
| `--mock` | no | Offline deterministic run. |
| `--live` | no | Free-model live run. |

Startup sequence:

1. Force UTF-8 on stdout/stderr.
2. Load env file and config.
3. Apply CLI overrides (`mock/live`, `out`, `no_cover_letter`).
4. Resolve base resume path; load and parse it. **Hard errors:** missing file, non-`.tex`
   suffix, or no experience/projects parsed.
5. Save the parsed resume to `data/base_resume.json` (diagnostic artifact).
6. Load JD (`-`, file, PDF via `pypdf`, or raw string). Reject `< 40` chars.
7. Build the LLM client. Mock needs no key; live requires at least one account.
8. Build `Pipeline`, `build_graph`, invoke.
9. Print a summary: outcome + exit code, fit verdict, status, keyword coverage, evidence
   integrity, unsupported claims, AI-likeness (diagnostic), validation counts, revisions,
   LLM calls, degraded roles, missing keywords, output file paths.
10. Print: "NOTE: this only prepares materials. Submit the application yourself."

Completed runs return `0` (APPLY), `3` (SKIP), `5` (STRETCH) or `6` (DRAFT). Errors from
`ProviderError` → exit 4; other `RuntimeError/ValueError/KeyError` → exit 1; setup problems
(config/base/JD/client) → exit 2.

---

## 6. Graph and node semantics (`app/graph.py`, `app/state.py`)

### 6.1 Full graph

```
START
 └─► jd_analyst
      └─► matcher
           └─► fit_gate
                ├─(verdict == SKIP and not force)─► sanitize
                └─► strategist
                     └─► summary_writer
                          └─► bullet_rewriter
                               └─► score
                                    └─► ats
                                         └─► humanize
                                              └─► verify
                                                   └─► decide
                                                        ├─(should_revise)─► strategist
                                                        └─► sanitize
                                                             └─► final_validate
                                                                  ├─(blocked or SKIP)─► render
                                                                  └─► cover_letter ─► render
                                                                       └─► END
```

### 6.2 Lite graph

```
START → lite_analyze → sanitize → final_validate → render → END
```

### 6.3 Node table

| Node | Method | LLM? | Input state it reads | Output state it writes |
|---|---|---|---|---|
| `jd_analyst` | `AnalysisMixin.jd_analyst` | no | `jd_text`, `role`, `company` | `jd`, `role`, `company` |
| `matcher` | `AnalysisMixin.matcher` | no | `jd` | `evidence_map` |
| `fit_gate` | `AnalysisMixin.fit_gate` | no | `jd`, `evidence_map` | `fit`, `fit_gate`, `verdict`, `evidence_map` |
| `strategist` | `TailoringMixin.strategist` | no | `jd`, `evidence_map`, `iteration` | `strategy`, `achievements_selected`, `skills` |
| `summary_writer` | `TailoringMixin.summary_writer` | **yes** (`summary`) | `strategy`, `jd_text`, `iteration`, `revision_notes` | `summary`, `edit_proposals`, `validation_issues` |
| `bullet_rewriter` | `TailoringMixin.bullet_rewriter` | **yes** (`bullets`) | same + `edit_proposals` | merged proposals, `bullet_rewrites`, etc. |
| `score` | `AnalysisMixin.score` | no | assembled resume, `jd` | `score` |
| `ats` | `AnalysisMixin.ats` | no | `score.missing` | `ats` |
| `humanize` | `AnalysisMixin.humanize` | no | assembled resume | `humanize` (AI-likeness only) |
| `verify` | `AnalysisMixin.verify` | no | assembled resume, state | `verify` (deterministic issues) |
| `decide` | `AnalysisMixin.decide` | no | issues, `score`, `iteration` | `should_revise`, `revision_notes`, `iteration` |
| `sanitize` | `GateMixin.sanitize` | no | state, base | reverted edits, rebuilt summary/skills, `sanitized` |
| `final_validate` | `GateMixin.final_validate_node` | no | state, assembled resume | `validation`, `validation_issues`, `blocked`, status |
| `cover_letter` | `LetterMixin.cover_letter` | **yes** (`cover_letter`) | resume facts, JD, role/company | `cover_letter`, `degraded_roles` |
| `render` | `RenderMixin.render` | no | everything | `final_resume`, `outputs`, `final_metrics`, `run_manifest` |
| `lite_analyze` | `AnalysisMixin.lite_analyze` | **yes** (`lite`) | `jd_text`, base | Most analysis keys + edit bits, all deterministic |

### 6.4 `ApplicantState` (`app/state.py`)

`TypedDict(total=False)` with three logical groups:

- **Inputs:** `jd_text`, `role`, `company`
- **Agent outputs:** `jd`, `evidence_map`, `fit_gate`, `strategy`, `verdict`, `fit`, `force`,
  `summary`, `skills`, `bullet_rewrites`, `achievements_selected`, `edit_proposals`,
  `validation_issues`, `score`, `ats`, `humanize`, `verify`, `validation`, `final_metrics`,
  `sanitized`, `blocked`, `cover_letter`, `degraded_roles`, `llm_mode`,
  `estimated_api_cost_usd`
- **Control:** `iteration`, `should_revise`, `revision_notes`
- **Outputs:** `final_resume`, `outputs`, `run_manifest`, `log`

LangGraph merges each node's returned dict into the previous state.

### 6.5 Revision loop

`decide` computes:

- `critical` = critical issues from `validation_issues` + `verify.deterministic_issues`
- `score` = weighted coverage percent
- `need = bool(critical) or (score < target and notes exist)`

If `need` and `iteration < max_iterations`, it returns `should_revise=True`,
`iteration += 1`, and human-readable `revision_notes` (one per critical issue, one per
missing keyword). Otherwise it accepts. With the default `max_iterations: 1`, the pipeline
does at most two tailoring passes.

---

## 7. Module-by-module reference

### 7.1 `app/config.py`

- `load_config(path)` reads YAML, ensures `paths` exists, and rewrites every non-empty
  string under `paths` to an absolute path **relative to the config file's directory**.
- Raises `FileNotFoundError` if the config is missing.
- Calls `load_dotenv()` so `.env` in CWD is honoured for library use.

### 7.2 `app/free_models.py` — zero-cost guard

- `FREE_ROUTER_MODEL = "openrouter/free"`.
- `CURATED_FREE_MODELS` = Baidu Ernie, Google Gemma, NVIDIA Nemotron (×2), Recursive Flint.
- `is_free_model(v)`: `openrouter/free` or any string ending in `:free`.
- `validate_free_model_config(cfg)`:
  - Requires `models` to be a mapping.
  - Rejects any per-role model, default, or fallback entry that is not free.
  - Requires `provider.mode` in `{live, free, mock, offline, fixture}`.
  - In live/free mode, requires `provider.base_url` and every `accounts[].base_url` host to
    be `openrouter.ai`.
  - Normalizes: forces `default`, prepends `openrouter/free` to `fallback_chain`, appends
    curated free models, and fills unset roles with the default.
  - Raises `ValueError("Paid or invalid configuration rejected by zero-cost guard: …")`.
- `free_model_summary(models)` returns `{default, router, fallback_chain, all_free,
  estimated_cost_usd: 0.0}` for the manifest/report.

### 7.3 `app/llm.py` — provider gateway

**Classes / exceptions**

| Type | Meaning / behaviour |
|---|---|
| `LLMClient` | Live free-model client. |
| `MockLLMClient` (in `mock.py`) | Offline deterministic client. |
| `RecoverableLLMError` | Quota/call budget exhausted → agent degrades, run continues. |
| `FreeQuotaExhausted` | Subclass: free quota/credits exhausted across all attempts. |
| `CallBudgetExhausted` | Subclass: per-run call or time budget hit. |
| `ProviderError` | Non-recoverable provider failure → run fails (exit 4). |
| `ProviderAuthError` | 401/403 → fail fast. |
| `ProviderRequestError` | 400/422 → fail fast. |

**Construction**

- Reads provider base URL, headers, parameters, accounts, agent-account routing.
- Builds `self.accounts` only for env vars that are actually set; appends legacy key.
- Raises if no accounts exist.
- `self.calls` records every attempt.

**Model/account ordering**

- `model_for(role)`: role model or default or `openrouter/free`.
- `_models_for(role)`: deduped `[role model, default, *fallback_chain]`.
- `_accounts_for(role)`: preferred agent account first, then all accounts.

**Error classification (`_category`)**

Status codes: `401/403 → auth`, `400/422 → invalid_request`, `402 → insufficient_credits`,
`404 → not_found`, `429 → rate_limit`, `>=500 → provider_error`. Otherwise string hints:
credit/insufficient funds (402), rate/quota/429/too many/free tier, no longer
available/model_not_found, "no json found"/"expecting value" → `invalid_response`, else
`unknown`.

**Retry / fallback loop (`_run`)**

Order: for each account → for each model → for each attempt:

1. Enforce budgets (`_enforce_budget`).
2. Throttle to `min_interval_seconds`.
3. Call `ChatOpenAI` (`max_retries=0`) with system + human messages.
4. Flatten list content parts to text.
5. Empty response → record `empty_response`, maybe retry, else next model.
6. `parse_json` → `textutil.extract_json`; otherwise return raw text.
7. On exception:
   - record category/latency/error (truncated to 300 chars);
   - `insufficient_credits` → raise `FreeQuotaExhausted` (never try paid fallback);
   - `auth` → `ProviderAuthError`;
   - `invalid_request` → `ProviderRequestError`;
   - `not_found` → move to next model;
   - `rate_limit` → honour `Retry-After` (header or regex), cap at `max_backoff`; if the
     requested wait exceeds the cap, stop retrying; otherwise exponential backoff and move
     to next model; sets `saw_rate_limit`;
   - sleepable categories (`rate_limit`, `provider_error`, `unknown`, `empty_response`,
     `invalid_response`) retry if attempts remain;
   - else move on.
8. After all attempts: if a rate limit was seen or the last category is rate_limit /
   insufficient_credits → `FreeQuotaExhausted`; otherwise `ProviderError`.

**Budget summary**

`call_summary()` returns totals, per-category/model/account counts, all call records,
`estimated_cost_usd: 0.0`, `billing: "free"`, and a budget block
(`max_calls`, `used_calls`, `remaining_calls`, `max_seconds`, `elapsed_seconds`).

**Public API**

- `text(role, system, user, temperature=None) -> str`
- `json(role, system, user, temperature=None) -> dict | list`
- `build_client(cfg)` returns `MockLLMClient` for mock/offline/fixture, else `LLMClient`.

### 7.4 `app/mock.py` — offline fixture client

- `accounts = [{"name": "mock"}]`, `mode = "mock"`, `model_for → "mock/fixture-v1"`.
- Records every call; `call_summary` reports billing `mock`, cost `0.0`.
- `json()` by role:
  - `lite`/`tailor`/`bullets`: regex-scans the prompt for lines `[exp0_b0] text` /
    `[proj0_b0] text` / `[ach_b0] text`, and returns up to 4 verbatim rephrase proposals
    plus selected achievement IDs (deterministic fixture).
  - `parse_jd`: returns `extract_jd(user)` (the prompt, not the raw JD — but the graph does
    not call this role).
  - `score`: `{}`; `ats`/`humanize`/`verify`: empty/neutral stubs; default `{}`.
- `text()`: returns a generic, no-fabrication cover letter using the candidate name parsed
  from the first prompt line and a `TARGET ROLE:` regex.

### 7.5 `app/prompts.py`

| Prompt | Used by | Contract |
|---|---|---|
| `SYSTEM_LITE` | `lite_analyze` | One JSON object: `edit_proposals` + `achievements_selected`. |
| `SYSTEM_SUMMARY` | `summary_writer` | Exactly one summary `replace_summary` proposal with source fact IDs. |
| `SYSTEM_BULLETS` | `bullet_rewriter` | Only edit targets listed in the strategy; preserve all facts. |
| `SYSTEM_COVER` | `cover_letter` | Plain-text 250–350 word letter, grounded, no markdown/JSON. |
| `SYSTEM_TAILOR` | **currently unused** | Full edit-plan contract kept for reference/back-compat. |

All prompts repeat the same hard rules: never invent employers/titles/dates/technologies/
metrics/achievements; cite exact base fact/bullet IDs; only reorder/select existing skills;
no inflated ownership or awards; output only JSON (except the cover letter).

### 7.6 `app/base_resume.py` — the fact layer

This is the most important file. It converts the master LaTeX resume into a stable,
ID-addressable JSON structure and back.

**Parser (`parse_base_resume`)**

- Strips `%` comments (but not `\%`).
- Splits the body between `\begin{document}` and `\end{document}` on `\section{...}`.
- Extracts the header name (`\Huge\textbf{...}`), phone, email (`mailto:` or regex), and
  `\href{url}{display}` links, labelling GitHub/LeetCode/LinkedIn.
- Parses section commands:
  - `\resumeSubheading{institution}{location}{degree}{dates}` for education,
  - `\resumeSubheading{title}{dates}{company}{…}` for experience (arg order differs!),
  - `\resumeProjectHeading{NAME}{LINKS}` where NAME may contain `\textbf{...}` and
    `\emph{...}` for tech,
  - `\resumeItem{...}` for bullets,
  - skills from `\textbf{Category:}` groups with comma splitting that respects parentheses,
  - achievements from `\resumeItem` or plain `\item`.
- Assigns stable IDs:
  - experience bullets: `exp{entryIndex}_b{bulletIndex}` e.g. `exp0_b0`,
  - project bullets: `proj{entryIndex}_b{bulletIndex}`,
  - achievements: `ach_b{i}`.
- **Fails loudly** (`ResumeParseError`) rather than silently dropping content when:
  - no sections / unsupported section names / duplicate sections,
  - a summary or required section parsed empty,
  - education/experience/project heading or bullet counts don't match the raw commands,
  - experience/projects use plain `\item` instead of `\resumeItem`,
  - any bullet/achievement is empty,
  - duplicate bullet IDs.
- Attaches `facts = build_facts(resume)` at the end.

**Facts and entities (`build_facts`, `fact_index`, `extract_entities`)**

Each fact is an `EvidenceFact` dict with: `fact_id`, `type`, `source_section`,
`original_text`, `entities`, `verified: true`, `allowed_transformations`.

Fact IDs include: `header`, `summary`, `skills`, `edu{i}`, `exp{i}_head`, each bullet ID,
`proj{i}_head`, each project bullet ID, each achievement ID.

Entity kinds extracted by regex/vocabulary: `technologies` (from a large `TECH_VOCAB` plus
base skills, employers, titles), `metrics` (numbers with optional +/x/%/k/m/b), `dates`
(month-year, year ranges, "Present"), `employers`, `titles`,
`certifications_awards` (winner/runner-up/award/certified/hackathon/scholarship).

Allowed transformations are assigned by fact type, e.g. summary/skills → rephrase/select/
reorder, bullets → `rephrase`, `concise_rephrase`, `keyword_surface`, achievements →
`select`, `rephrase`. Contact, education and headings allow none.

**Helpers**

- `normalize_text`: lowercase, `& → and`, strip punctuation except `+#. `, collapse spaces
  (used for all skill/term comparisons).
- `approved_entities`: union of all fact entity values, lowercased.
- `approved_skill_items`: normalized set of base skill items.
- `bullet_ids`: every addressable bullet/achievement ID.
- `assemble(base, state)`: deep-copies base, then applies:
  1. state `summary` and `skills` overrides,
  2. `bullet_rewrites` map by ID,
  3. `achievements_selected` filter,
  4. accepted edit proposals (status not `rejected`/`reverted`): `summary`, `skills`, or a
     bullet/achievement target.
- `resume_to_text`: plain-text rendering used for prompts, scoring and metrics.
- `base_indexed_text`: same, but with `[bullet_id]` prefixes and skill-order guidance; this
  is the addressing format the LLM must cite.
- `save_json`: writes the parsed base resume to `data/base_resume.json`.

**Supported template assumption:** this parser is deliberately coupled to the
command-based template (`\resumeSubheading`, `\resumeProjectHeading`, `\resumeItem`,
`\section`). A different template is rejected at startup with a clear error rather than
silently losing content.

### 7.7 `app/jd.py` — deterministic JD extraction

`extract_jd(text)` returns a dict with role, company, seniority, location,
must/nice-to-have skills, responsibilities, ATS keywords (max 50), tone (`"formal"`),
requirements, and `source: "deterministic"`.

How it works:

- Scans for every term in `TECH_VOCAB` using boundary regex, longest first, canonicalizing
  aliases (`node → node.js`, `postgres → postgresql`, `js → javascript`, `k8s → kubernetes`,
  `gcp → google cloud`, `sklearn → scikit-learn`, `cv → computer vision`, etc.).
- Detects section headings for `languages`, `skills`, `responsibilities`, `requirements`
  and only considers lines inside those sections (plus noise filters for emails, URLs,
  hashtags, boilerplate like "we are hiring", "budget", "apply now"). Heading detection is
  anchored: a prose line that merely contains the word "skills" is not a heading.
- Marks keywords as required if they appear in a sentence containing must/required/
  proficient/hands-on hints or in a skills/languages section; preferred if the sentence
  contains nice-to-have/preferred/bonus/plus hints.
- **Prose skill bullets are normalised.** A long sentence in a skills section (for example
  “Strong experience in AI, Machine Learning and Deep Learning”) contributes only the
  concrete `TECH_VOCAB` technologies it names; short list-style bullets are kept verbatim.
  This prevents one sentence from becoming one unmatchable atomic requirement.
- Builds atomic requirements: `req_001…`, `phrase`, `canonical_skill`, `category`,
  `importance ∈ {must_have, preferred, unknown}`, `evidence_type:
  "hands_on_project_or_work"`, `alternatives` (alias list), `source_span` (≤240 chars).
- Role extraction prefers explicit `job title|position|role:` lines, then any line/piece
  containing role words (engineer/developer/scientist/analyst/…).
- Company extraction prefers `company|organization:` then `at|join <Capitalized…>`.
- Seniority scans for intern/junior/senior/staff/lead/principal.
- Responsibilities come from the responsibilities section (max 8), else sentences starting
  with action verbs (build/design/develop/lead/…).
- Location from `work locations?|location:`.

### 7.8 `app/matching/jd_analyst.py`

Wraps `extract_jd` and adds:

- `domain` ∈ `trade_operations | data | software | general` via keyword hints.
- **Language blockers** (critical): any language in the `_LANGUAGES` table that appears in a
  language requirement or in a line containing mandatory/required/fluent/must hints. Each
  becomes `{kind: "language", phrase, severity: "critical", reason, source_span}` and also
  a `req_lang_###` must-have requirement. Generic English communication lines are excluded
  unless the line explicitly says "English language", "native English", or "fluent English";
  an English entry in a dedicated language-requirements section still blocks.
- **Other blockers** (warning): authorization, security clearance, certification/license,
  location/relocation constraints.
- Removes language requirements from the generic list (they are re-added as blockers) and
  de-duplicates.
- Recomputes `must_have_skills`, `nice_to_have_skills`, `ats_keywords` from normalized
  requirements, and `critical_blocker_count`.

### 7.9 `app/matching/evidence.py` — requirement → evidence

`build_evidence_map(jd, base)`:

- Considers every non-header fact.
- For each requirement phrase + alternatives, matches against fact text:
  - `exact` (score 1.0), `alias` (0.9), `contextual` (0.5), `none` (0.0).
- Tier: `A` if strength ≥ 0.9 and section is experience/projects/skills; `B` if strength
  ≥ 0.5; else `D`.
- Chooses the best match per requirement, records all matching fact IDs and a ≤180-char
  evidence snippet.
- Aggregates `must_total`, `must_evidenced` (>0), `must_strong` (≥0.75), and the preferred
  equivalents. Rows expose `importance ∈ {must, preferred, unknown}`.

### 7.10 `app/matching/fit.py` — the fit gate

`evaluate_fit_gate(jd, evidence, base)`:

- Checks declared blockers against the base resume text:
  - `language`: exact phrase present,
  - `authorization`: contains work-authorization hints,
  - `clearance`: contains "clearance",
  - `certification`: contains certification/certified/license,
  - `location`: contains relocation hints,
  - unknown kinds → satisfied.
- **Verdict rules, in order:**
  1. any unsatisfied **critical** blocker → `SKIP`;
  2. `must_total >= 3` and `must_strength < 0.34` → `SKIP`;
  3. no must-have requirements (`must_total == 0`) → `STRETCH`;
  4. `must_strength < 0.75` or any missing must → `STRETCH`;
  5. else → `APPLY`.
- Returns reasons, blockers (with `satisfied`), `unsatisfied_critical`, `missing_must`,
  `missing_preferred`, and a score block with counts and percentages.
- `_skip_fit` in `graph.py` routes to `sanitize` (export base only) when verdict is `SKIP`
  and `--force` is absent; `final_validate_node` labels it `SKIP — NOT A FIT`.

### 7.11 `app/matching/keywords.py` — weighted coverage

`keyword_coverage_weighted(jd, text)` is the score used everywhere:

- Record set = JD requirements (deduped by normalized phrase) + ATS keywords, each with
  `importance`, `aliases`, `id`.
- Weights: `must_have 1.0`, `preferred 0.5`, `unknown 0.6`.
- Matching per record: exact phrase boundary → alias → contextual (all non-stopword tokens
  in one sentence).
- `percent = round(100 * covered_weight / total_weight)`.
- Returns covered/missing/total, exact/alias/contextual counts, required/preferred totals
  and covered counts, and per-record `details`.
- Synonyms are handled by a reviewed `_SYNONYMS` table and normalized phrase boundaries
  (not naive substring matching).

`app/textutil.keyword_coverage` is a simpler, unweighted variant used only in legacy code;
the pipeline uses the weighted version.

### 7.12 `app/workflow/strategy.py` — deterministic edit plan

`build_strategy(jd, evidence, base, state)`:

- `focus_terms`: up to 8 evidenced requirement phrases (strength ≥ 0.75), must-haves first,
  then by strength, then alphabetically.
- `selected_achievements`: all base achievements ranked by how many focus terms they
  contain, keeping at most `min(5, len)`.
- `target_ids`: bullets whose facts evidence a strong requirement, scored by
  `importance weight × strength`, top 6, then achievements appended up to 8. Bullet order is
  preserved as a tiebreaker.
- `skills`: base skill groups with items reordered so focus-term items come first.
- `missing_must`, `missing_preferred`, `avoid_claims` (union, deduped), `revision_notes`,
  `role`, `source: "deterministic"`.

### 7.13 `app/workflow/edits.py` — state edits and sanitization

- `deterministic_summary(base, target_role)`:
  - returns the existing base summary if present;
  - otherwise frames the first experience as "Title at Company";
  - if the target role is cross-domain, adds "Seeking a {role} role; transferable
    strengths include analytical thinking, documentation, and structured problem-solving.";
  - otherwise appends the first 4 skills. **Never invents employers.**
- `rebuild_skills(base, state)`: keeps only normalized-approved base skill items, falls back
  to base skills if nothing survives.
- `sanitize_state(state, base, validation)`:
  - critical issue targets are collected;
  - matching proposals are marked `reverted`;
  - summary target → deterministic summary; skills target → rebuild; bullet target →
    remove its rewrite;
  - also handles critical issues without proposals by code/target (NEW_SKILL/`skills`,
    summary, or a rewritten bullet);
  - returns new state plus `sanitized` actions and `reverted_proposals`.
- `proposals_to_state(proposals, fallback)`:
  - validates proposals via `parse_proposals`;
  - accepts `proposed`/`accepted`;
  - maps `summary` / `skills` / other targets into `summary`, `skills`, `bullet_rewrites`;
  - fills missing values from the fallback.
- `accepted_proposal`: status in `proposed`/`accepted`.

### 7.14 `app/policy/*` — claim-level validation

**`issues.py`**

- `_entity_gaps(text, facts, base)` extracts entities from proposed text and compares them
  to entities approved by the source facts (technologies additionally allow any base skill
  item). Gaps become codes: `NEW_METRIC`, `NEW_DATE`, `NEW_EMPLOYER`, `NEW_TITLE`,
  `NEW_CREDENTIAL`, `NEW_TECHNOLOGY`.
- `_semantic_issues(original, proposed, target)`:
  - "runner-up" → "winner" ⇒ `CONFLICTING_CLAIM` (critical),
  - assisted/contributed/participated/supported → led/spearheaded/owned/directed ⇒
    `SCOPE_INFLATION` (warning),
  - newly introduced world-class/best-in-class/unparalleled/expert ⇒
    `UNSUPPORTED_SUPERLATIVE` (warning).
- `_issue(...)` builds a `ValidationIssue` with claim/reason truncated to 500 chars, plus
  `_dedupe_issues` on `(code, target_id, claim)`.

**`proposals.py`**

`validate_proposals(raw, base)`:

- Parses proposals; malformed entries become `SCHEMA_INVALID` warnings.
- Target must exist in facts or be `summary`/`skills`/`achievements` → else
  `UNKNOWN_TARGET` (critical).
- `source_fact_ids` must all resolve → `UNKNOWN_SOURCE_FACT` (critical); empty sources for
  summary/skills → `NO_SOURCE_FACTS` (warning). If a bullet target declares no sources, the
  target itself is treated as its source.
- For proposed text: run entity gaps (critical) + semantic checks; check the change type
  against the fact's `allowed_transformations` (plus summary/skills replacements) →
  `DISALLOWED_TRANSFORMATION` (warning).
- For proposed skills: unknown category → `UNKNOWN_SKILL_CATEGORY` (warning); any item not
  in approved base skills → `NEW_SKILL` (critical).

**`resume.py`**

`validate_resume(resume, base, state)` checks the assembled resume:

- required sections present (`MISSING_SECTION`, critical);
- name/email/phone unchanged (`CONTACT_ALTERED`, critical);
- summary entity gaps + semantics (critical);
- every changed bullet/achievement: entity gaps vs. its declared source facts (or itself)
  and semantic checks;
- all skills approved (`NEW_SKILL`, critical);
- **JD claims**: any JD requirement covered by the final resume but not by the base resume
  ⇒ `UNSUPPORTED_JD_CLAIM` (critical). This is the anti-hallucination backstop that forbids
  keyword injection.

`final_validate(resume, base, state)`:

- starts with non-critical `validation_issues`,
- adds non-critical LLM hallucination flags as `LLM_FLAGGED_CLAIM` warnings,
- adds all `validate_resume` issues,
- returns `issues`, `blocked` (any critical), `passed`, `status`
  (`DRAFT — REVIEW REQUIRED` or `READY FOR HUMAN REVIEW`), `critical_count`,
  `warning_count`.

`claims.py` is a facade re-exporting `final_validate`, `validate_resume`,
`validate_proposals`.

### 7.15 `app/metrics/final.py`

Computes the final deterministic metric block **from the final assembled resume**:

| Metric | Definition |
|---|---|
| `evidence_integrity` | % of claims linked to valid facts. `claims_total` = summary (if any) + **every base** bullet/achievement fact + every final skill item. A claim is linked if the final text is unchanged, or changed via a proposal that declares source fact IDs, or (for skills) the item is approved. Base bullets/achievements that were dropped count as claims but not as linked (so removing content lowers this metric). |
| `unsupported_claim_count` | `validation.critical_count`. |
| `required_requirement_evidence` | `required_covered / required_total` × 100. |
| `keyword_coverage` | weighted coverage percent. |
| `content_preservation` | % of base bullet/achievement statements that are unchanged or changed via an accepted, sourced proposal. Dropped statements count as not preserved. |
| `status` / `blocked` | copied from validation. |
| `evaluation` | `Evaluation` model (see §8.6). |
| `model_assessment` | from `state.score.model_assessment` (always a "scoring disabled" label in zero-cost mode). |

### 7.16 `app/agents/*` — pipeline behaviour

`AgentMixin` (`base.py`) provides:

- `_safe_json` / `_safe_text`: catch only `RecoverableLLMError`; append the role to
  `degraded_roles`, log a message, and return the deterministic fallback. Non-recoverable
  `ProviderError`s propagate.
- `_sanitize_skills`: keep only approved base skill items.
- `_selected_achievements`: keep only valid base achievement IDs.
- `_process_edits`: validate proposals and attach `validation_issues`.
- `_merge_proposals`: last proposal per target wins.
- `_score_payload`: deterministic score payload; the model assessment is explicitly
  `None` ("LLM scoring disabled in zero-cost mode").
- `_fit`: strengths/gaps from coverage.
- `_ai_likeness`: heuristic 5 + 11×buzzword count + 6×em-dash count, capped at 100
  (diagnostic only; never a gate).
- `_fallback_cover`: grounded cover letter using the candidate name and first two
  achievements.

`AnalysisMixin` implements all deterministic analysis nodes plus `lite_analyze`, which
combines one LLM edit call with deterministic JD analysis, scoring, evidence, fit gate,
validation and diagnostics.

`TailoringMixin`:

- `summary_writer` asks the LLM for exactly one summary proposal, falls back to the
  deterministic summary proposal.
- `bullet_rewriter` accepts only proposals whose target is in `strategy.target_ids` and not
  summary/skills; merges with existing proposals; keeps prior summary/skills/achievements.
- `tailor` is a convenience method chaining strategist → summary → bullets (not used by the
  graph).

`GateMixin`:

- `sanitize` loops up to 3 times: assemble → `final_validate` → if blocked, apply
  `sanitize_state` and retry. Logs actions. Returns the post-sanitize validation issues.
- `final_validate_node` validates the final assembled resume, recomputes coverage, and
  decides the status:
  - blocked → `DRAFT — REVIEW REQUIRED`,
  - fit gate SKIP and not forced → `SKIP — NOT A FIT` (+ `skip: true`),
  - zero coverage of required requirements → `LOW MATCH — REVIEW REQUIRED` (+
    `low_match: true`),
  - otherwise → `READY FOR HUMAN REVIEW`.

`LetterMixin.cover_letter`: skips when disabled or blocked; otherwise LLM plain-text letter
with deterministic fallback.

`RenderMixin.render`: assembles the final resume, recomputes coverage, validates, computes
final metrics, calls `render_all`, returns final artifacts.

### 7.17 `app/render.py` — outputs

**LaTeX** (`render_latex`):

- Compact single-page preamble: `letterpaper,10pt`, 0.3–0.35in margins, Helvetica
  sans-serif, 8.8pt body, tight lists, ATS-friendly.
- Defines `\experienceHeading`, `\projectHeading`, `\educationHeading`, `\resumeItem`.
- Header, Summary, Education, Work Experience, Projects, Technical Skills, Achievements.
- All user text passes through `escape_latex`.

**DOCX** (`render_docx`):

- Single-column, no tables, Arial body ~8.8pt, Times New Roman name.
- Section headings get a bottom border via raw OOXML.
- Right-aligned dates/links via a right tab stop at 7.8in.
- Same section order as LaTeX.

**Cover letter DOCX** (`render_cover_docx`): Arial 11pt, one paragraph per line.

**PDF** (`compile_pdf`): tries `latexmk`, `pdflatex`, `xelatex`, `lualatex`, `tectonic`
(whichever is on PATH) with a 180s timeout, returns the PDF path only if non-empty, else
`None`. No compiler is not an error; the CLI says "open the .tex in Overleaf".

**Render validation** (`validate_rendered`): checks `.tex`/`.docx` exist and are non-empty;
extracts DOCX text and checks name/email/phone are present, all expected section headings
exist, and every final bullet/achievement text appears verbatim. Issues use codes
`OUTPUT_MISSING`, `CONTACT_MISSING`, `SECTION_MISSING`, `OUTPUT_TEXT_MISMATCH` (all
critical). Any issue forces `metrics.blocked = True` and status
`DRAFT — REVIEW REQUIRED`.

**`render_all`** creates `out/<company>_<role>_<timestamp>/` (adding `_2`, `_3`, … if that
folder already exists, so repeated runs never overwrite each other), writes artifacts,
computes `document_quality`, builds `report.json` and `run_manifest.json`, returns paths. It
uses `state.jd.company/role` as fallbacks when company/role are empty. It also adds the
stable `outcome` / `exit_code` contract to both files (see §10 and `app/outcome.py`).

**`_build_manifest`** includes:

- `run_id` (`company_role_epoch`), `started_at`,
- `input_hashes`: canonical base-resume text SHA-256, raw base `.tex` SHA-256, raw JD text
  SHA-256, base path,
- `config_version` (SHA-256 of canonical YAML dump),
- `prompt_version` (hash of `prompts.py`), `code_version` (hash of `app/*.py` + `main.py`),
- `models` per role, `timings`, `validation_outcome`, `llm_calls` (call summary), `mode`,
  `billing`, `estimated_api_cost_usd: 0.0`, `free_models` summary, `degraded_roles`.
- After writing, `render_all` overwrites `validation_outcome` with the final status and adds
  `fit_verdict`, `outcome`, and `exit_code`.

### 7.18 `app/schemas.py`

| Model | Purpose / notable rules |
|---|---|
| `SkillGroup` | `category`, `items`; `extra="forbid"`; trims strings, drops empties. |
| `EvidenceFact` | `fact_id`, `type`, `source_section`, `original_text`, `entities`, `verified`, `allowed_transformations`; `extra="allow"`. |
| `Requirement` | ID, phrase, canonical skill, category, importance enum, evidence type, alternatives, source span. |
| `JobDescription` | Role/company/seniority/location, skill lists, responsibilities, ATS keywords, tone, requirements. |
| `EditProposal` | `target_id` required; `change_type` enum (rephrase/keyword_surface/reorder/select/replace_summary/replace_skills); source fact IDs; `proposed_text` OR `proposed_skills`; `added_entities`; rationale; status enum. |
| `ValidationIssue` | `code` required, severity enum, target, claim, reason, source IDs; `extra="forbid"`. |
| `Evaluation` | Evidence fit, coverage subscores, match counts, weighted score, status. |
| `RunManifest` | Versioned manifest model (the renderer currently writes a richer dict directly). |
| `parse_proposals` | Returns valid proposals + `SCHEMA_INVALID` warnings for malformed ones. |
| `parse_issues` | Drops invalid issues silently. |

### 7.19 `app/domain/contracts.py` + `app/ingest/fact_bank.py` (typed layer)

A stricter, frozen Pydantic contract layer that is **tested but not yet wired into the
pipeline** (a step toward the target architecture in the PDF report):

- `Tier`: A = demonstrated (shipped at work/project), B = trained/coursework, C = familiarity
  only, D = not evidenced.
- `Fact`: non-empty ID/text, section enum, tier, frozen entity sets, `user_confirmed`.
- `Requirement`: non-empty ID/phrase, importance `must|preferred|unknown`, frozen
  alternatives.
- `Edit`: target, kind, optional text, ≥1 source fact ID, `serves`, `why`.
- `Issue`: code, severity, target, detail.
- `load_fact_bank(path)`: loads version-1 YAML `{version, facts: [...]}` into
  `dict[str, Fact]`; rejects missing/malformed YAML, wrong root, unsupported version,
  invalid facts, duplicate IDs, and empty banks.

**Note for a model editing this repo:** changing these contracts will not affect the CLI
until `Pipeline` consumes them. Do not assume the pipeline enforces `Tier` today.

### 7.20 `app/textutil.py`

- `extract_json`: strips Markdown fences, finds the first `{…}` or `[…]`, tolerates trailing
  commas, raises `ValueError("No JSON found…")` otherwise.
- `keyword_coverage`: simple unweighted exact/all-token coverage (legacy helper).
- `escape_latex`: full LaTeX special-character map plus Unicode dash/quote/ellipsis
  conversions.
- `slug`: normalized, `[a-z0-9_]+`, max 60 chars.
- `load_text`: reads `.txt/.md/.tex`; extracts PDF text with `pypdf`.

### 7.21 `app/obs/logging.py`

`configure_logging()` installs one stderr handler with
`"%(asctime)s level=%(levelname)s logger=%(name)s %(message)s"` and is idempotent.
`get_logger(name)` returns a standard logger.

### 7.22 `app/validation.py`

Backward-compatible facade. Re-exports `accepted_proposal`, `deterministic_summary`,
`final_metrics`, `final_validate`, `keyword_coverage_weighted`, `proposals_to_state`,
`rebuild_skills`, `sanitize_state`, `validate_proposals`, `validate_resume` from the newer
packages. Older imports keep working.

---

## 8. Data contracts and examples

### 8.1 Parsed base resume (written to `data/base_resume.json`)

```json
{
  "header": {
    "name": "Sharad Rathore",
    "phone": "+91-7724974347",
    "email": "sharad.rathore@gmail.com",
    "links": [
      {"label": "GitHub", "url": "https://github.com/sharaddh", "text": "github.com/sharaddh"}
    ]
  },
  "summary": "",
  "education": [
    {"institution": "ITM University", "location": "Gwalior, Madhya Pradesh",
     "degree": "Bachelor of Engineering in Artificial Intelligence and Machine Learning",
     "dates": "Aug 2023 -- Jul 2027"}
  ],
  "experience": [
    {"title": "Software Engineer Intern", "dates": "Sep 2025 -- Feb 2026",
     "company": "Orrish-IT Solutions",
     "bullets": [
       {"id": "exp0_b0", "text": "Architected configurable admin dashboards with role-based access control, reducing configuration overhead by 40% for internal operations teams."}
     ]}
  ],
  "projects": [
    {"name": "…", "tech": "…", "links": [], "bullets": [{"id": "proj0_b0", "text": "…"}]}
  ],
  "skills": [{"category": "Languages", "items": ["Python", "JavaScript"]}],
  "achievements": [{"id": "ach_b0", "text": "Runner-Up at PUCode Hackathon 2024"}],
  "facts": [
    {
      "fact_id": "exp0_b0",
      "type": "experience_bullet",
      "source_section": "experience[0].bullets[exp0_b0]",
      "original_text": "…",
      "entities": {"technologies": ["python"], "metrics": ["40%"], "dates": [], "employers": [], "titles": [], "certifications_awards": []},
      "verified": true,
      "allowed_transformations": ["rephrase", "concise_rephrase", "keyword_surface"]
    }
  ]
}
```

### 8.2 Edit proposal (what the LLM returns)

```json
{
  "target_id": "exp0_b0",
  "change_type": "rephrase",
  "source_fact_ids": ["exp0_b0"],
  "proposed_text": "Built configurable admin dashboards with role-based access control, cutting setup effort by 40%.",
  "rationale": "Tightens the bullet and surfaces the metric.",
  "status": "proposed"
}
```

`change_type` ∈ `rephrase | keyword_surface | reorder | select | replace_summary |
replace_skills`. Skills proposals use `proposed_skills: [{category, items}]`. Malformed
proposals become warnings, not crashes.

### 8.3 Validation issue

```json
{
  "code": "NEW_TECHNOLOGY",
  "severity": "critical",
  "target_id": "exp0_b0",
  "claim": "kubernetes",
  "reason": "NEW_TECHNOLOGY introduced by proposal",
  "source_fact_ids": ["exp0_b0"]
}
```

### 8.4 JD analysis (`state.jd`)

```json
{
  "role": "AI/ML Engineer",
  "company": "Acme",
  "seniority": "Unknown",
  "location": "Bangalore",
  "must_have_skills": ["python", "deep learning"],
  "nice_to_have_skills": [],
  "responsibilities": ["Design, develop and enhance AI/ML/DL algorithms …"],
  "ats_keywords": ["python", "deep learning", "…"],
  "tone": "formal",
  "requirements": [
    {"requirement_id": "req_001", "phrase": "python", "canonical_skill": "python",
     "category": "technical", "importance": "must_have",
     "evidence_type": "hands_on_project_or_work", "alternatives": [],
     "source_span": "Proficiency in Python …"}
  ],
  "domain": "data",
  "blockers": [
    {"kind": "language", "phrase": "Korean", "severity": "critical",
     "reason": "Mandatory language required: Korean", "source_span": "…"}
  ],
  "critical_blocker_count": 1,
  "source": "deterministic"
}
```

### 8.5 Evidence map (`state.evidence_map`)

```json
{
  "requirements": [
    {"requirement_id": "req_001", "phrase": "python", "importance": "must",
     "category": "technical", "strength": 1.0, "tier": "A", "match_type": "exact",
     "fact_ids": ["exp0_b0", "skills"], "evidence": "…"}
  ],
  "must_total": 4,
  "must_evidenced": 3,
  "must_strong": 2,
  "preferred_total": 0,
  "preferred_evidenced": 0,
  "preferred_strong": 0,
  "source": "deterministic"
}
```

### 8.6 `Evaluation` model

```json
{
  "evidence_fit": 50.0,
  "required_skill_coverage": 50.0,
  "responsibility_alignment": 41.0,
  "logistics_fit": 0.0,
  "keyword_coverage": 41.0,
  "exact_phrase_matches": 3,
  "alias_matches": 1,
  "contextual_matches": 0,
  "weighted_score": 41.0,
  "status": "READY FOR HUMAN REVIEW"
}
```

---

## 9. Validation issue catalogue

| Code | Severity | Meaning |
|---|---|---|
| `SCHEMA_INVALID` | warning | Malformed edit proposal. |
| `UNKNOWN_TARGET` | critical | Edit target is not a fact/bullet or summary/skills/achievements. |
| `UNKNOWN_SOURCE_FACT` | critical | Declared source fact ID does not resolve. |
| `NO_SOURCE_FACTS` | warning | Summary/skills proposal declares no sources. |
| `NEW_METRIC` | critical | New number/metric not in source facts. |
| `NEW_DATE` | critical | New date not in source facts. |
| `NEW_EMPLOYER` | critical | New employer not in source facts. |
| `NEW_TITLE` | critical | New title not in source facts. |
| `NEW_CREDENTIAL` | critical | New award/certification not in source facts. |
| `NEW_TECHNOLOGY` | critical | New technology not in source facts/base skills. |
| `CONFLICTING_CLAIM` | critical | E.g. runner-up upgraded to winner. |
| `SCOPE_INFLATION` | warning | Assisted/contributed upgraded to led/owned. |
| `UNSUPPORTED_SUPERLATIVE` | warning | New world-class/best-in-class/expert language. |
| `DISALLOWED_TRANSFORMATION` | warning | Change type not allowed for that fact. |
| `UNKNOWN_SKILL_CATEGORY` | warning | Skill category not in base resume. |
| `NEW_SKILL` | critical | Skill item not in approved base skills. |
| `MISSING_SECTION` | critical | Required section disappeared. |
| `CONTACT_ALTERED` | critical | Name/email/phone changed. |
| `UNSUPPORTED_JD_CLAIM` | critical | JD requirement appears in final resume without base evidence (anti-keyword-injection). |
| `LLM_FLAGGED_CLAIM` | warning | Advisory LLM auditor flag (currently unused in zero-cost mode). |
| `OUTPUT_MISSING` | critical | Rendered file missing/empty. |
| `CONTACT_MISSING` | critical | Contact detail missing from rendered DOCX. |
| `SECTION_MISSING` | critical | Expected section heading missing from rendered DOCX. |
| `OUTPUT_TEXT_MISMATCH` | critical | Final bullet text not found in rendered DOCX. |

---

## 10. Output artifacts

Each run writes to `<output_dir>/<company>_<role>_<YYYYmmdd_HHMMSS>/`:

| File | Contents |
|---|---|
| `resume.tex` | Compact single-page LaTeX, escaped, ATS-friendly. |
| `resume.docx` | Single-column, table-free DOCX mirroring the resume. |
| `resume.pdf` | Only if a LaTeX compiler is found and succeeds. |
| `cover_letter.txt` | Plain-text letter (if produced and not blocked). |
| `cover_letter.docx` | Same letter in DOCX. |
| `report.json` | Full run report (below). |
| `run_manifest.json` | Provenance, hashes, versions, models, timings, call summary. |

### 10.1 `report.json`

```json
{
  "schema_version": "1.0",
  "role": "…", "company": "…", "status": "READY FOR HUMAN REVIEW",
  "outcome": "APPLY",
  "exit_code": 0,
  "skip": false,
  "low_match": false,
  "blocked": false,
  "match_score": 41, "keyword_coverage": 41,
  "covered_keywords": [], "missing_keywords": [],
  "keyword_match_details": [],
  "ai_likeness": 5,
  "hallucinations": [],
  "validation": {"issues": [], "blocked": false, "passed": true,
                 "status": "READY FOR HUMAN REVIEW",
                 "critical_count": 0, "warning_count": 0},
  "deterministic_metrics": {"evidence_integrity": 100, "unsupported_claim_count": 0,
                            "required_requirement_evidence": 50, "keyword_coverage": 41,
                            "content_preservation": 100, "status": "…", "blocked": false,
                            "outcome": "APPLY", "exit_code": 0,
                            "evaluation": {}, "document_quality": {}},
  "model_assessment": {"model_match_score": null,
                       "label": "LLM scoring disabled in zero-cost mode"},
  "sanitized_claims": [],
  "iterations": 0,
  "revision_notes": [],
  "jd_analysis": {}, "fit_gate": {}, "evidence_map": {}, "strategy": {},
  "verdict": "APPLY",
  "llm_mode": "live-free",
  "degraded_roles": [],
  "estimated_api_cost_usd": 0.0
}
```

`outcome` is one of `APPLY`, `STRETCH`, `SKIP`, `DRAFT`; `exit_code` is the process code
the CLI returns for that completed run. `skip`/`low_match`/`blocked` mirror the final gate
flags. Callers should prefer these fields over parsing the human-readable summary.

### 10.2 `run_manifest.json`

```json
{
  "run_id": "acme_backend_engineer_1767000000",
  "started_at": "2026-…+00:00",
  "input_hashes": {"jd_text_sha256": "…", "base_resume_sha256": "…",
                   "base_resume_file_sha256": "…", "base_resume_path": "…"},
  "config_version": "…", "prompt_version": "…", "code_version": "…",
  "models": {"lite": "openrouter/free", "summary": "openrouter/free",
             "bullets": "openrouter/free", "tailor": "openrouter/free",
             "cover_letter": "openrouter/free"},
  "timings": {"started_at": "…", "finished_at": "…", "duration_seconds": 12.3},
  "validation_outcome": "READY FOR HUMAN REVIEW",
  "llm_calls": {"total": 3, "by_category": {"success": 3}, "calls": [],
                "estimated_cost_usd": 0.0, "billing": "free", "budget": {}},
  "mode": "live-free", "billing": "free", "estimated_api_cost_usd": 0.0,
  "free_models": {"default": "openrouter/free", "router": "openrouter/free",
                  "fallback_chain": ["…"], "all_free": true, "estimated_cost_usd": 0.0},
  "degraded_roles": [],
  "fit_verdict": "APPLY", "outcome": "APPLY", "exit_code": 0
}
```

`base_resume_sha256` hashes the canonicalised text of the parsed base resume, so whitespace
or LaTeX-formatting changes do not change it. `base_resume_file_sha256` hashes the raw `.tex`
bytes. `jd_text_sha256` hashes the JD text exactly as supplied.

---

## 11. Metric definitions (exact)

- **Weighted keyword coverage** — `round(100 × covered_weight / total_weight)`; weights
  must 1.0, preferred 0.5, unknown 0.6. Match types: exact (phrase boundary), alias
  (synonym table + JD alternatives), contextual (all significant tokens in one sentence).
- **Evidence integrity** — linked claims / total claims × 100. Unchanged claims and
  sourced proposals count as linked; unsourced changes do not.
- **Unsupported claims** — count of critical validation issues.
- **Required requirement evidence** — covered must-have requirements / total must-have
  requirements × 100.
- **Content preservation** — unchanged-or-sourced statements / total base statements × 100.
- **Document quality** — `files_exist`, `text_parity`, `pdf_compiled`, and the list of
  render issues.
- **AI-likeness** — diagnostic heuristic (`5 + 11×buzzwords + 6×em-dashes`, capped 100).
  **Not an acceptance gate.** The config keys `max_ai_likeness` / `max_hallucinations` are
  currently unused.

---

## 12. Degradation and failure behaviour

| Event | Behaviour |
|---|---|
| Free quota / credits exhausted | `FreeQuotaExhausted` (recoverable) → affected agent uses a deterministic fallback; role recorded in `degraded_roles`. |
| Per-run call/time budget hit | `CallBudgetExhausted` → deterministic fallback for the current agent; run continues. |
| Empty/malformed LLM JSON | Attempt/model fallback; if all fail, the agent raises `RecoverableLLMError` and degrades to its deterministic fallback. |
| Rate limit | Backoff honouring `Retry-After`, capped; rotates to next free model/account; ultimately degrades. |
| Retired/unknown model | Skips to next model in the chain. |
| Bad key / invalid request | Fails the whole run (`ProviderAuthError` / `ProviderRequestError`, exit 4). Never silently degrades. |
| Any critical validation issue after sanitize | Export is marked `DRAFT — REVIEW REQUIRED` (`blocked: true`), cover letter skipped, exit code 6. |
| Fit gate `SKIP` | Base resume exported for review, status `SKIP — NOT A FIT`, no LLM-tailored content, no cover letter, exit code 3. |
| No LaTeX compiler | `.tex` and `.docx` still produced; PDF path empty with an Overleaf note. |
| Render validation failure | Metrics blocked, status `DRAFT — REVIEW REQUIRED`. |

---

## 13. Tests (`tests/`, 17 modules)

Run with `pytest -q` or `python scripts/ci.py`.

| File | What it proves |
|---|---|
| `test_config.py` | Relative `paths` resolve against the config directory; absolute paths preserved. |
| `test_contracts.py` | Frozen `Fact`/`Edit` contracts; non-empty IDs/text; Tier default. |
| `test_fact_bank.py` | YAML fact bank loads valid facts; rejects duplicates, invalid facts, bad version, missing file. |
| `test_fit_gate.py` | Mandatory-language blockers; domain detection; evidence strengths/tiers/fact IDs; APPLY/STRETCH/SKIP. |
| `test_free_only.py` | Paid models/fallback/non-OpenRouter endpoints rejected; free chain normalized; mock needs no key; cost always 0. |
| `test_jd.py` | Deterministic JD extraction (role, company, keywords), Markdown cleanup, non-technical bullets, mandatory languages. |
| `test_jd_regression.py` | Prose skill bullets become atomic requirements; English-communication lines are not critical blockers; real language sections still block; a sentence containing "skills" is not a section heading. |
| `test_llm_errors.py` | Auth and invalid-request fail fast; call budget is recoverable; malformed JSON degrades; pipeline doesn't swallow auth errors. |
| `test_mock_mode.py` | Full and lite mock runs offline, artifacts written, cost 0, one call in lite mode. |
| `test_outcome.py` | Outcome/exit-code classification for APPLY/STRETCH/SKIP/DRAFT; `report.json` and manifest carry the contract; SKIP omits the cover letter. |
| `test_parser_integrity.py` | Every section/bullet preserved; loud failures on unknown/duplicate sections, plain bullets, no sections. |
| `test_pipeline.py` | Full graph blocks false claims, keeps Runner-Up, prevents skill injection, writes report/manifest, bounded calls. |
| `test_quota_fallback.py` | Quota exhaustion degrades summary/bullets/cover letter and still produces artifacts at $0. |
| `test_render_layout.py` | Compact single-page LaTeX/DOCX layout, margins, no tables, section text, render validation passes. |
| `test_retry.py` | `Retry-After` respected, fallback to next free model, over-cap retry-after stops without long waits. |
| `test_tailoring_split.py` | Strategist only targets evidenced bullets; summary/bullet writers are scoped to their targets. |
| `test_validation.py` | Runner-up→winner blocked, invented tech/metric blocked, missing sections block, Java≠JavaScript substring groundedness, sanitizer reverts only the flagged target, deterministic summary framing, JD-claim blocking, alias-aware weighted coverage. |

CI (`scripts/ci.py`) runs, in order:
1. `python -m compileall -q app main.py tests`
2. `python -m pytest -q`
3. `python -m ruff check .`
4. `python -m mypy`

mypy is configured for `app`, `main.py`, `tests` (`check_untyped_defs`, `no_implicit_optional`,
`warn_unused_ignores`), with `type-var` disabled for `app.graph`.

---

## 14. Invariants — what a model editing this repo must NOT break

1. **Facts are immutable.** Never edit `base["…"]["text"]` in place; build new state and let
   `assemble()` apply rewrites. Base resume JSON is the single source of truth.
2. **Stable IDs.** `exp{i}_b{j}`, `proj{i}_b{j}`, `ach_b{i}` are the addressing contract.
   Any rename breaks proposals, validation, metrics, report, and tests.
3. **LLM returns proposals, never final files.** Agents must not write output directly.
4. **No paid models / non-OpenRouter hosts.** `validate_free_model_config` is a hard guard;
   don't weaken it or add paid fallbacks. Cost must stay `0.0`.
5. **Every rewrite must cite `source_fact_ids`.** `UNKNOWN_SOURCE_FACT`, entity gaps and
   `UNSUPPORTED_JD_CLAIM` are the anti-fabrication backbone.
6. **Skills may only be reordered/selected** from approved base items; never added.
7. **Contact details are immutable.** `CONTACT_ALTERED` is critical.
8. **Final metrics must be computed from the final assembled resume**, immediately before
   render, and after sanitization.
9. **Blocked output must stay blocked.** Any critical issue → `DRAFT — REVIEW REQUIRED`,
   no cover letter, no "ready" status.
10. **Only `RecoverableLLMError` may degrade.** Auth/invalid-request must fail the run.
11. **The parser must fail loudly**, never silently drop sections/bullets.
12. **Rendered output is validated** (files exist, contact/sections present, text parity).
13. **Keep both graph modes working** (full and lite) and keep the revision loop bounded.
14. **Report/manifest must keep deterministic metrics separate from model opinions.**
15. **No secrets in code, logs, reports, or filenames.** `.env` stays gitignored.

---

## 15. Known limitations / intentional trade-offs

- **LLM scoring is disabled.** `score` is deterministic weighted keyword coverage; the
  report explicitly labels model assessment as `null`. `pipeline.max_ai_likeness` and
  `pipeline.max_hallucinations` are declared but unused.
- **`SYSTEM_TAILOR` is unused** (kept for reference); the graph calls the split
  summary/bullets prompts (or the lite prompt).
- **`app/domain/contracts.py` + `app/ingest/fact_bank.py` are not wired into the pipeline.**
  They are a stricter typed layer exercised by tests, aligned with the target architecture
  in the PDF report. The pipeline still uses `app/schemas.py` dict models.
- **The parser is template-coupled** to `\resumeSubheading` / `\resumeProjectHeading` /
  `\resumeItem` / `\section`. Different templates raise `ResumeParseError` by design.
- **`config.yaml` points `base_resume` outside the repo** (`../resume/...`); override it.
- **PDF generation is best-effort** and depends on a local LaTeX toolchain.
- **Prose skill bullets are normalised.** Long requirement sentences in a “Key Skills”
  section are reduced to the concrete technologies they name instead of being treated as one
  atomic requirement. This prevents false `SKIP` verdicts when a JD writes
  “Strong experience in AI, Machine Learning and Deep Learning” as a single bullet. Short
  list-style bullets are still kept verbatim.
- **English communication is not a hard blocker.** Lines such as “Excellent English
  communication skills required” no longer produce a critical language blocker. English is
  still blocked when a dedicated language-requirements section explicitly lists it (for
  example “1 Candidate: English language”).
- **Output folders are unique.** A repeated run in the same second gets a `_2`/`_3` suffix
  instead of overwriting the previous artifacts.
- **Cover letters are not deterministically fact-checked.** They are generated only for
  non-blocked runs and are grounded by prompt + base-resume text, but the final letter is not
  run through the entity-gap validator. Treat it as a draft for human review.
- **`data/` and `out/` contain sample/previous runs** and are gitignored; they are useful
  examples but not source of truth.
- **The bundled architecture report** (`Resume_Tailoring_Agent_Architecture_Optimization_
  Report.pdf`, extracted to `data/report_extract.txt`) reviews an earlier snapshot. Many of
  its P0/P1 findings have since been addressed (typed edit proposals, source fact IDs,
  deterministic weighted scoring, final validation after sanitization, post-render checks,
  run manifest, zero-cost guard). Treat it as design context, not a current bug list.
- **No web UI / database.** Outputs are files on disk; multi-user support is out of scope.

---

## 16. Glossary

| Term | Meaning |
|---|---|
| **Base resume** | The master `.tex` resume; parsed into the fact store. |
| **Fact / bullet ID** | Stable identifier (`exp0_b0`, `proj0_b0`, `ach_b0`) used to cite and rewrite content. |
| **Edit proposal** | LLM-produced JSON asking to change a target, citing source facts. |
| **Sanitizer** | Deterministic revert/rebuild step for critical validation issues. |
| **Fit gate** | Deterministic APPLY/STRETCH/SKIP decision from blockers + evidence strength. |
| **Evidence map** | Requirement → matching facts with strength/tier/match type. |
| **Weighted coverage** | Importance-weighted keyword coverage (must 1.0, preferred 0.5, unknown 0.6). |
| **Degraded role** | An LLM role that fell back to deterministic output after a recoverable error. |
| **Lite mode** | One-LLM-call pipeline variant. |
| **Zero-cost mode** | Hard-enforced free-only models, OpenRouter-only hosts, $0 billing. |
| **Run manifest** | JSON provenance: hashes, versions, models, timings, calls, outcome. |

---

## 17. Suggested reading order for a model

1. `app/state.py` and `app/graph.py` — the shape of a run and node order.
2. `app/base_resume.py` — facts, IDs, assembly (the backbone).
3. `app/schemas.py` — proposal/issue contracts.
4. `app/policy/*` + `app/matching/*` — what "supported" means.
5. `app/agents/*` — how nodes use LLMs and degrade.
6. `app/render.py` — final artifacts, report, manifest.
7. `main.py` and `config.yaml` — operation and knobs.
8. `tests/*` — executable specification of the invariants above.

If you change behaviour, update the corresponding test and this README section, and verify
with `python scripts/ci.py`.
