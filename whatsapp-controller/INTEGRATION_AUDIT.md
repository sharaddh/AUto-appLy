# Integration Audit — Wellfound × LangGraph (`D:\apply`) × WhatsApp Controller

**Status: AUDIT ONLY.** No code in any of the three projects was changed for this report.
**Date:** 2026-12-11 · **Method:** read-only inspection of READMEs, package scripts, entry points,
route registrations, config loaders, and integration docs in all three trees (see §10 for the file list).

**Topology verdict (unchanged boundaries):**

```text
                    subprocess + artifact files (EXISTING, keep as-is)
  D:\wellfound-auto-apply  ───────────────────────────────►  D:\apply (LangGraph CLI)
  jobs/applications truth       resume.tex/docx/pdf,          fit verdict, resume,
  Playwright submit flow        cover_letter, report.json     cover letter, metrics
        ▲   │
        │   │  PROPOSED (this audit): authenticated localhost bridge + event outbox
        │   ▼
  D:\whatsapp-controller  ◄── WAHA (Docker, pinned) ──► WhatsApp (admins)
  notifications, commands, per-application human approval + audit
```

- Wellfound = source of truth for jobs/application state. LangGraph = sole owner of verdicts/documents.
  Controller = orchestration/approval layer only. **The controller never calls `D:\apply`**
  (verified: zero references in controller `src/`), and `D:\apply` is never modified.
- Existing interfaces are reused wherever they exist; the only new surface proposed is one small
  authenticated bridge inside Wellfound (§6), because Wellfound today has **no event emitter and no action API**.

---

## 1. Existing surfaces (verified, nothing invented)

### 1.1 Wellfound — `D:\wellfound-auto-apply` (Node ESM JavaScript, `node:sqlite`, Playwright)

Entry point `src/index.js`; DB `data/wellfound.sqlite`. Package scripts map 1:1 to
`node src/index.js <command>` (`start`, `discover`, `apply`, `dashboard`, `login`, `match`,
`prepare`, `run`; plus direct-only commands `generate-resume`, `session-check`, `whatsapp`, `stats`).

| Surface | Port / invocation | Auth today | Notes |
|---|---|---|---|
| Dashboard `src/dashboard/server.js` (`startDashboard`) | **3141** (`config.dashboard.port`), `node src/index.js dashboard` | **none** (loopback bind) | GET-only: `/api/stats`, `/api/jobs`, `/api/applications`, `/api/artifacts`, `/api/events`, `/api/config`, static UI. Server-side caps: `limit` ≤ 500. `/api/jobs` additionally computes `current_jd_hash = sha256(description.trim())` + `artifact_jd_hash` match flag per row. |
| WhatsApp knowledge server `src/whatsapp/server.js` | **3142** (`config.whatsapp.port`), `node src/index.js whatsapp` | `x-whatsapp-token` header; **fails closed (401) when token unset** | **Separate legacy feature — do not reuse/confuse.** `config.whatsapp.enabled=false`, `mode="mock"` by default. Mock or Playwright-DOM WhatsApp Web client + learned-answer KB (`data/whatsapp-knowledge.json`). Routes: `GET /health`, `POST /api/whatsapp/questions`, `GET /api/whatsapp/pending`, `POST /api/whatsapp/reply`, `GET /api/whatsapp/knowledge`. The WAHA controller is unrelated to this server. |
| CLI workflow | `login` (manual browser), `discover`, `match`, `generate-resume --job-id N [--mode mock\|live] [--force]`, `prepare` (= dry-run apply), `apply`, `run` (discover→match→assess batch→prepare APPLY/STRETCH only), `session-check`, `stats` | n/a | Persistent Playwright profile `profiles/wellfound` (`config.browser`). |
| DB (`src/db/store.js`) | `data/wellfound.sqlite` | — | Tables: `jobs` (unique `job_key`), `job_scores`, `applications` (unique `job_id`; PK `id` is independent), `application_events`, `resume_artifacts` (unique `(job_id, jd_hash)`), `runs`. Application statuses: `pending_manual`, `prepared`, `submitted`, `blocked`, `failed`, `dry_run`, `skipped`, `rejected`… |

Submit gate today (`src/application/apply.js`): `_isArtifactUsableForJob` requires artifact JD hash ==
current JD hash, APPLY/STRETCH/SKIP verdict present, existing PDF/DOCX selected resume, manifest + report
files present; `submitPreparedApplication` additionally requires `application.mode === 'assisted'`,
`application.autoSubmit === true` (currently **`false`** in `config.json`), verdict **APPLY only**
(STRETCH currently cannot submit), logged-in page, and an unconditional TTY `confirmPrompt`
(already accepts an injectable `confirmFn`). Docs: `docs/wellfound-profile-resume-flow.md`,
`docs/whatsapp-integration.md`, `docs/PROGRESS.md`.

### 1.2 LangGraph — `D:\apply` (Python 3.11 CLI, **no HTTP server**)

- Entry: `main.py` (argparse CLI). Startup (standalone only): `pip install -r requirements.txt`, then
  `python main.py --jd <file|text|-> [--company X] [--role Y] [--base path.tex] [--out dir]
  [--config D:\apply\config.yaml] [--no-cover-letter] [--force] [--mock | --live] [--result-json path]`.
  CI gate: `python scripts/ci.py`. There is **no long-running service to start** — it runs per-job and exits.
- Config: `config.yaml` (`provider.mode: live`, free OpenRouter models, `max_run_seconds: 300`,
  `paths.base_resume: "../resume/SharadRathore_Resume.tex"` resolved relative to `D:\apply`);
  secrets via env file `APPLY_ENV_FILE` → `~/.apply/.env` → `D:\apply\.env` (loaded by `main.py`, cwd-independent).
- Outputs (in `--out` dir): `resume.tex/.docx/.pdf`, `cover_letter.txt/.docx`, `report.json`,
  `run_manifest.json`; stdout ends with `Output folder : <dir>` block. Optional `--result-json` writes
  `{schema_version:"1.0", outcome, exit_code, …}` atomically (Wellfound does **not** pass it today).
- **Exit-code contract (`app/outcome.py`, stable):** `0`=APPLY, `3`=SKIP, `5`=STRETCH, `6`=DRAFT
  (final validation blocked) — all *completed* runs; `1`=unexpected error, `2`=bad input/config,
  `4`=provider failure. `report.json`/`run_manifest.json` repeat `outcome` + `exit_code`.

### 1.3 WhatsApp Controller — `D:\whatsapp-controller` (Node 24 + TypeScript, Fastify, SQLite)

Entry `src/index.ts` (`npm start` = built `dist/index.js`; `npm run dev` = tsx watch) + CLI `src/cli.ts`
(`status`, `doctor`, `db:backup`, `db:restore`, `waha-setup`, `waha-diagnose`, `waha-send-test`).
Helper `scripts/start.ps1` starts WAHA (Docker) + controller.

| Route (`src/api/server.ts`) | Auth | Purpose |
|---|---|---|
| `GET /health`, `GET /ready` | none | liveness/readiness (DB, WAHA probe) |
| `GET /api/v1/status` | Bearer `WELLFOUND_API_KEY` | automation state, WAHA status, counts (also the controller-side ping target for bridges) |
| `POST /api/v1/events/wellfound` | Bearer `WELLFOUND_API_KEY` | versioned (`schemaVersion:"1.0"`), idempotent Wellfound event ingest → notifications/state |
| `POST /webhooks/waha` | HMAC-SHA512 (`x-webhook-hmac`) or `x-webhook-secret` | WAHA inbound messages + `session.status` (**do not change**) |

Env (`src/config.ts`, `.env`): `PORT=4310`, `HOST=127.0.0.1`, `WAHA_BASE_URL=http://127.0.0.1:3000`
(another project’s container — Docker Compose pins `devlikeapro/waha:latest-2026.11.1@sha256:10269d…`,
**do not change**), `WAHA_API_KEY` (header `X-Api-Key`), `ADMIN_PHONE_NUMBERS`,
`WELLFOUND_MODE=stub|http|dashboard`, `WELLFOUND_BASE_URL`, `WELLFOUND_API_KEY`.
Persistence: own SQLite (`data/controller.sqlite`) — admins, inbound dedupe, outbound queue,
Wellfound events (deduped by `event_id`), applications, approval audit, candidate Q&A, LID cache.

---

## 2. How Wellfound invokes `D:\apply` today (exact)

`runResumePipelineForJob` (`src/integrations/resumePipeline.js`), called from
`cmdGenerateResume` (`src/index.js`, CLI `generate-resume --job-id N --mode mock|live --force`):

```text
spawn(python, [D:\apply\main.py, --jd <data/artifacts/job-<id>/jd-<sha256[:12]>.txt>,
               --company <company>, --role <title>, --out <data/artifacts/job-<id>/>,
               --mock | --live],
      { cwd: "D:/apply" (config.resumePipeline.dir), env: {...process.env}, windowsHide: true })
timeout: config.resumePipeline.timeoutMs (default 300000 ms) → SIGKILL on expiry
python:  config.resumePipeline.python || APPLY_PYTHON || PYTHON || "python"
mode:    CLI --mode || config.resumePipeline.mode (currently "mock" in config.json!) || mock
```

- JD text = trimmed `jobs.description`; `jdHash = sha256(JD)`. **Reuse cache:** if valid artifacts for the
  same job+JD-hash already exist under `data/artifacts/job-<id>/` (manifest `input_hashes.jd_text_sha256`
  matches, `report.json` + `run_manifest.json` parse, verdict extracts cleanly), the pipeline is **not**
  re-run unless `--force`.
- Output discovery: parse `Output folder:` from stdout, else newest subdir of the job artifact dir.
- Verdict extraction (`extractFitAssessment`): `run_manifest.json.fit_verdict` → `report.json.fit_verdict|
  verdict|fit_gate.verdict` → stdout `Fit verdict:`; then conservative precedence — `blocked`/outcome
  `DRAFT` ⇒ unusable; `skip` ⇒ SKIP; STRETCH flags ⇒ STRETCH; else APPLY. Exit codes `{0,3,5,6}` count as
  completed; anything else is a failure. Results persist to `resume_artifacts`
  (`fit_verdict/reasons/metrics/report`, selected resume choice incl. `D:/resume` reuse library after verdict),
  and SKIP also marks the application `blocked`. `cmdGenerateResume` then lets `run` proceed only for
  APPLY/STRETCH into `prepareApplication`.
- **Integration implication:** this hop already works and must not be disturbed. The controller consumes its
  *results* only indirectly, via Wellfound state (events/bridge reads) — never by calling `D:\apply`.

## 3. How the controller retrieves job/assessment info today

`WELLFOUND_MODE=dashboard` (default): `DashboardWellfoundAdapter` (`src/adapters/wellfound.ts`) does
read-only GETs against Wellfound’s existing dashboard on **3141**:

- `GET /api/applications?limit=500` → find row by `job_id` (controller-facing `applicationId`,
  matching TRD’s `applicationId == jobId` example; `applications.id` also accepted), plus joined latest
  artifact fields (`artifact_fit_verdict`, `artifact_jd_hash`, `artifact_source_type`,
  `artifact_selected_resume_path/name`, `artifact_cover_letter_path`, `artifact_status`) and
  `answers_json.report.blockers`.
- `GET /api/jobs?limit=500` → `current_jd_hash` (server-computed) for stale-JD detection.
- Mapping: resume `verification="verified"` iff selected resume present **and** artifact status ∈
  {`generated`,`reused`} (mirrors `_isArtifactUsableForJob`’s file/manifest/report existence checks as far
  as the dashboard exposes them); `sessionValid=null` (unknown — browser session not observable via dashboard).
- `submitApproval`/`sendCandidateAnswer` **fail closed** (`BridgeNotConfiguredError`) in this mode.

`WELLFOUND_MODE=http`: controller already implements the target bridge contract (below) —
`GET /api/v1/applications/:id`, `POST …/submit`, `POST /api/v1/candidate-answers`,
`GET /api/v1/status` for ping — with Bearer `WELLFOUND_API_KEY`. `WELLFOUND_MODE=stub`: in-memory fake
(tests/demo; never submits).

**Gaps today:** (a) nothing pushes events, so controller-side `JOBS`/`REPORT`/notifications stay empty
until Wellfound emits; (b) dashboard reads cap at 500 rows (no pagination) — fine for revalidation by id
via bridge later, a ceiling for bulk reads today; (c) dashboard is unauthenticated loopback (acceptable
locally, must stay loopback; `/api/config` returns config paths — treat as trusted-local only);
(d) no Wellfound-side consumer for candidate answers yet; (e) no employer-signal source exists in Wellfound
today (inbox/reply/shortlist/interview are not observable — controller correctly labels such events
`unverified_signal` and Wellfound should emit none until evidence exists).

## 4. Safest integration direction

```text
D:\apply ──(existing subprocess+files, unchanged)──► Wellfound ──(NEW: outbox events)──► Controller ──► WAHA ──► WhatsApp
                                                        ▲   │  Bearer, localhost              │
                                                        │   └─(NEW: bridge GET snapshot)──────┤ revalidate
                                                        └──(NEW: bridge POST submit)◄──────────┘ APPROVE <id> (human)
Controller ──► WAHA REST/webhook: UNCHANGED.   D:\apply: UNCHANGED.   Repos: NOT merged.
```

Rationale: events flow one way (Wellfound→controller, at-least-once + dedupe), reads/actions flow
controller→Wellfound over one authenticated localhost interface, and all verdict/document logic stays
behind Wellfound’s existing `apply.js` gates. The bridge should be a **dedicated authenticated server +
CLI command inside Wellfound** (mirroring `cmdDashboard`/`cmdWhatsApp` patterns), *not* new routes on the
unauthenticated dashboard server — privileged submit must not share a trust surface with the open GET UI API.
(Extending the dashboard was considered and rejected for that reason; the cost is one **proposed-new**
port, §6.5.)

## 5. Proposed contracts (based on actual existing shapes)

### 5.1 Wellfound → Controller events (reuse controller’s existing envelope verbatim)
`POST http://127.0.0.1:4310/api/v1/events/wellfound`, `Authorization: Bearer <token>`,

```json
{ "schemaVersion": "1.0", "eventId": "<uuid>", "eventType": "application.approval_required",
  "occurredAt": "<ISO>", "source": "wellfound-auto-apply", "data": { …per type… } }
```

| eventType | data (from actual Store rows) | Emit site (existing function) |
|---|---|---|
| `jobs.discovered` | `{jobs:[{jobId, company, role, url, fitVerdict?, jdHash}]}` from `store.upsertJob` rows | `cmdDiscover` onJob callback |
| `job.assessed` | `{jobId, company, role, verdict, jdHash}` from `saveScore` / `cmdGenerateResume` fit outcome | `cmdMatch`, `cmdGenerateResume` |
| `application.prepared` | snapshot (below) | `prepareApplication` outcomes in `apply.js` |
| `application.approval_required` | snapshot + `applicationStatus:"pending_manual"` | same, when `confirmationRequired` |
| `application.submitted` / `application.blocked` / `application.failed` | `{applicationId, submittedAt?, reason?}` | `submitPreparedApplication` outcomes |
| `candidate.question_required` | `{questionId, question, context, answerType, options?, expiresAt?}` | **future** form-filler unknown-field path (Phase 4 decision) |
| `employer.reply_detected` / `…shortlist…` / `…interview…` | `{applicationId, company, role, excerpt, confidence, evidenceRef}` | **none today** — emit only when Wellfound gains a verified inbox source |
| `automation.state_changed` | `{state:"running"\|"paused"}` | **none today** — Wellfound has no such state; omit initially |

Approval snapshot `data` (existing TRD/controller schema, sourced from `applications`+`resume_artifacts`
+ `answers.report`): `applicationId/jobId` (= `job_id`), `company`, `role`, `jobUrl`, `fitVerdict`,
`jdHash` (current), `preparedJdHash` (artifact `jd_hash`), `resume{name,path,source,verification}`,
`coverLetter{present,name}`, `blockers[]` (from `report.blockers` only — *not* the `error` column, which
also carries non-critical notes), `applicationStatus`, `preparedAt`, `submittedAt`, `sessionValid`.

### 5.2 Controller → Wellfound bridge reads (proposed-new in Wellfound; controller side exists)
`GET http://127.0.0.1:3143/api/v1/applications/:id` (Bearer) → `{…snapshot as §5.1…}` or 404.
Built from `Store` + `sha256Text(job.description)` + artifact/report fields (same mapping as today’s
dashboard adapter, minus the 500-row ceiling and with `sessionValid` probed only if a bridge-managed
page exists, else `null`). `GET /api/v1/status` → `{ok, automation, counts}` (controller `ping()` already
calls exactly this path).

### 5.3 Controller → Wellfound one-application submit (proposed-new; controller side exists)
`POST /api/v1/applications/:id/submit` (Bearer), body
`{applicationId, approvedBy, approvedAt, approvalMessageId, idempotencyKey}` →
`{status:"submitted"|"blocked"|"failed", reason?, submittedAt?}`.
Wellfound-side orchestration (exact existing functions): load job/application/artifact →
re-run gates (export `_isArtifactUsableForJob`; status/verdict/JD-hash/resume files/blockers/
not-submitted/daily limit) → `launchBrowser`+`newPage`+`requireLogin`/`isLoggedIn` (never bypass login/CAPTCHA) →
`applyToJob(..., {confirmFn})` where `confirmFn` approves **only** against a recorded WhatsApp approval
audit + unused `idempotencyKey`; STRETCH allowed only with that approval (today’s APPLY-only/TTY block in
`submitPreparedApplication` gains a `whatsappApproval` parameter — the only logic edit), SKIP always blocked →
stamp result, emit §5.1 event, respond. Full-flow status mapping already matches controller expectations.

### 5.4 Candidate answers (proposed-new; controller side exists)
`POST /api/v1/candidate-answers` (Bearer)
`{questionId, answer, factType, confirmedBy, confirmedAt, provenance}` → persist to a new additive
`controller_answers` table in Wellfound. *Consumption* (form-filler reading answers for unknown fields)
is a separate later decision (Phase 4) — storage alone is safe. Do **not** route through the legacy
3142 knowledge-base server (different semantics: learned Q&A vs application answers).

### 5.5 Ports summary
Existing (do not change): WAHA **3000**, Wellfound dashboard **3141**, Wellfound legacy WhatsApp **3142** (unused by this integration), Controller **4310**.
**Proposed-new:** Wellfound bridge **3143** (`config.controllerBridge.port`, loopback only) — new because the privileged action surface must be separate from the unauthenticated dashboard (§4). If you prefer zero new ports, the fallback is extending the dashboard server with token-gated `/api/v1/*` routes on 3141 — viable, but mixes trust zones.

### 5.6 Wellfound → `D:\apply` (existing, unchanged — for the record)
Argv/files/exit codes exactly as §2. No HTTP, no auth (same-machine subprocess; env passthrough).
Optional future hardening (Wellfound-side only, Phase 3): pass `--result-json <path>` and prefer it over
stdout `Output folder:` parsing; keep file+exit-code validation as the authority either way.

## 6. Auth / timeout / retry / idempotency / failure handling (per hop)

| Hop | Auth | Timeout | Retry | Idempotency |
|---|---|---|---|---|
| WhatsApp→WAHA→Controller webhook | HMAC-SHA512 / shared secret (existing) | WAHA retries (existing) | WAHA-side | `provider_message_id` UNIQUE (existing) |
| Controller→WAHA REST | `X-Api-Key` (existing, unchanged) | 10 s (existing) | outbound queue, exp. backoff, dead-letter (existing) | queue dedupe keys (existing) |
| Wellfound→`D:\apply` subprocess | none (local process) | **300 s, SIGKILL** (`resumePipeline.timeoutMs`; aligns with apply `max_run_seconds: 300`) | none (reuse-cache by job+JD-hash instead) | artifact reuse keyed `(job_id, jd_hash)` (existing) |
| Controller→Wellfound dashboard reads (today) | none, loopback-only | 10 s | none (fails closed) | reads only |
| **Bridge→Controller events (new)** | Bearer token (env-named both sides, §7) | 10 s per flush attempt | outbox: 5 s interval, backoff to 5 min, cap 20 attempts → log + keep (never drop silently) | `eventId` UUID: outbox PK + controller UNIQUE; duplicates acked `{duplicate:true}` |
| **Controller→Bridge reads (new)** | Bearer | 10 s (existing) | none; approval revalidation fails closed | reads only |
| **Controller→Bridge submit (new)** | Bearer | **300 s per-call** (browser flow; exceeds today’s uniform 10 s client timeout — controller change in Phase 3) | **none automatic** (browser submit is not safely blind-retryable; human re-`APPROVE` after checking state) | `idempotencyKey` (`approval-<appId>-<auditId>`): bridge records processed keys; replay returns recorded outcome without touching the browser; plus status CAS both sides |
| **Controller→Bridge answers (new)** | Bearer | 10 s | controller stores locally first; delivery failure leaves answer `ANSWERED` (not lost) | upsert by `questionId` |

Fail-closed matrix: WAHA down → outbound queue persists/retries. Controller down → Wellfound outbox
accumulates, flushes on recovery. Bridge/dashboard down → approval revalidation fails → *blocked, nothing
submitted*. `D:\apply` fails/times out → artifact `failed`, application `blocked` (existing). Browser logged
out / CAPTCHA → submit `blocked` with reason (existing behavior, preserved). Duplicate delivery at any hop →
dedupe above. Secrets: tokens only in env vars (never `config.json`), never logged; phone/LID masked in logs (existing).

## 7. Exact startup sequence (all three projects; `D:\apply` is *invoked*, never started)

```powershell
# 0) Prerequisites (once): Node 24 + Python 3.11 + Docker Desktop; Wellfound profile/resume files in place.
# 1) WAHA (Docker Desktop must be running first):
cd D:\whatsapp-controller; docker compose up -d; docker compose ps        # wait ~30-60s for healthy
# 2) Wellfound browser login (once per profile expiry):
cd D:\wellfound-auto-apply; node src/index.js login                          # manual Wellfound login in opened browser
# 3) Wellfound dashboard (existing reads on 3141):
cd D:\wellfound-auto-apply; node src/index.js dashboard
# 3b) Wellfound bridge (PROPOSED-NEW, Phase 1+; token env must match controller WELLFOUND_API_KEY):
$env:CONTROLLER_BRIDGE_TOKEN = "<same value as controller .env WELLFOUND_API_KEY>"
cd D:\wellfound-auto-apply; node src/index.js controller-bridge             # proposed-new command, port 3143
# 4) WhatsApp Controller:
cd D:\whatsapp-controller; scripts\start.ps1                                 # WAHA (force-recreate) + controller :4310
#    (first time / after secret changes only: npm run waha:setup, then QR-pair in WAHA dashboard if needed)
# 5) Verify chain:  curl 127.0.0.1:4310/health · 127.0.0.1:3141/api/stats · (bridge) /api/v1/status with Bearer
#    From an ADMIN WhatsApp number to the WAHA sender:  PING  →  STATUS
# 6) Run the workflow in Wellfound (each generate-resume internally invokes D:\apply):
cd D:\wellfound-auto-apply
node src/index.js discover; node src/index.js match
node src/index.js generate-resume --job-id <N> --mode live   # NOTE: choose mock vs live consciously (config default is mock)
node src/index.js prepare                                    # or: node src/index.js run --dry-run
# 7) Act in WhatsApp: PENDING → DETAILS <id> → APPROVE <id> (bridge revalidates, then submits in Wellfound's browser)
```

Standalone `D:\apply` (reference only — not used in integrated flow):
`cd D:\apply; python main.py --jd <jd.txt> --mock|--live`.

## 8. Exact files that would change in the implementation phase (none changed now)

**`D:\apply`: nothing. Ever (per rules).**

**Wellfound (`D:\wellfound-auto-apply`):**
- NEW `src/controllerBridge/server.js` — authenticated bridge HTTP server (patterns copied from
  `src/dashboard/server.js`/`src/whatsapp/server.js`): status, application GET, submit, answers, outbox flusher.
- NEW `src/controllerBridge/emit.js` — `emitControllerEvent(store, type, data)` → outbox insert (uuid `eventId`, `occurred_at`).
- `src/index.js` — `controller-bridge` command (mirror `cmdDashboard`/`cmdWhatsApp` incl. graceful shutdown,
  loads candidate profile via existing `loadCandidateProfile` for submit); emit calls in `cmdDiscover` (onJob),
  `cmdMatch`, `cmdGenerateResume` outcomes; help text.
- `src/application/apply.js` — export `_isArtifactUsableForJob`; `whatsappApproval` param through
  `applyToJob`→`submitPreparedApplication` (STRETCH + TTY-confirm only with recorded approval; SKIP still
  absolute); emit hooks on prepare/submit outcomes.
- `src/db/store.js` — additive migrations in `_migrate()`: `controller_outbox`, `controller_answers`,
  `controller_approvals` (idempotency keys). No existing schema changes.
- `config.json` — additive `controllerBridge:{enabled:false, port:3143, controllerBaseUrl:"http://127.0.0.1:4310", tokenEnv:"CONTROLLER_BRIDGE_TOKEN"}`
  (token itself env-only). `.env.example` — token placeholder line.
- NEW `tests/controllerBridge.test.js` — token 401s, snapshot parity vs dashboard fixtures, SKIP/stale-JD
  blocks, duplicate idempotency-key submits once (stubbed page; **no real submission in tests**).

**WhatsApp Controller (`D:\whatsapp-controller`) — deliberately minimal:**
- `src/adapters/wellfound.ts` — per-call 300 s timeout for bridge submit only (reads stay 10 s).
- `.env.example` — comment for `WELLFOUND_MODE=http` (bridge URL/port example). Everything else
  (event endpoint, gates, commands, WAHA client/config) is already built and unchanged.
- `docs/WELLFOUND_BRIDGE.md` — superseded by §5–§6 of this audit (update status line in Phase 1).

**Explicitly not touched:** `D:\apply` (all files), WAHA compose/image/session config, WhatsApp command
set, Wellfound legacy WhatsApp server (3142), dashboard GET routes/UI.

## 9. Step-by-step implementation plan (for a later, separately-approved phase)

- **Phase 0 — this audit.** Exit: contracts agreed; bridge port/process decision (§5.5) confirmed by you.
- **Phase 1 — Events only (submit still disabled).** Wellfound: outbox table + `emit.js` + emit sites above;
  bridge server with `/api/v1/status` + outbox flusher (no submit route yet, or route present but returns
  `blocked: "submit not armed"`). Controller stays `dashboard` mode. Exit: discovery→verdict→prepared events
  arrive idempotently; WhatsApp notifications + `REPORT` reconcile with Wellfound DB; controller-down drill
  shows outbox catch-up. Rollback: `controllerBridge.enabled=false`.
  **Phase 1 status (implemented):** narrowed to the post-assessment event only — `job.assessed` emitted
  from `cmdGenerateResume` outcomes (APPLY/STRETCH/SKIP/blocked/failed) into a durable `controller_outbox`,
  flushed immediately after emit and on a dashboard-process interval; no bridge server/port yet (Phase 3).
  Discovery/matcher events (`jobs.discovered`, matcher-score `job.assessed`) intentionally not emitted:
  the contract is “event only after LangGraph assessment completion”. Enable via
  `config.controllerBridge.enabled=true` + `CONTROLLER_BRIDGE_TOKEN` env (see Wellfound `docs/controller-bridge.md`).
- **Phase 2 — Bridge reads.** Add `GET /api/v1/applications/:id`; switch controller to `WELLFOUND_MODE=http`
  for reads (submit still fails closed with clear receipt). Exit: `DETAILS`/approval revalidation parity
  vs dashboard-mode fixtures, incl. stale-JD and SKIP cases.
- **Phase 3 — Submit orchestration.** Gates export, `whatsappApproval` handling, idempotency table,
  300 s submit timeout (both sides), headed supervised test on **one** manually-chosen job with
  `autoSubmit` config still `false` (bridge approval is the only submit authorization). Exit: audit trail
  end-to-end (WhatsApp approval → bridge revalidation → Wellfound submit → receipt event), duplicate-`APPROVE`
  and duplicate-key drills pass in tests with stubbed page.
- **Phase 4 — Candidate Q&A delivery.** `controller_answers` storage via bridge; decide form-filler
  consumption separately (unknown-field answers) before wiring it into `inspectAndFillApplication`.
- **Phase 5 — Hardening/decisions.** Dashboard-auth decision (keep loopback-trusted vs token-gate GETs);
  >500-row pagination only if bulk reads are ever needed (bridge-by-id avoids it); employer-signal
  observability re-audit (expected: remains unsupported until Wellfound has a verified inbox source —
  do not simulate); optional `--result-json` hardening (§5.6).

## 10. Files inspected for this audit
Wellfound: `README.md`, `package.json`, `config.json` (non-secret keys), `src/index.js`,
`src/config.js` (via imports), `src/db/store.js`, `src/dashboard/server.js`, `src/whatsapp/{server,service,client,knowledgeBase}.js`,
`src/integrations/resumePipeline.js`, `src/application/apply.js`, `src/browser/browser.js` + `formFiller.js` (exports),
`docs/{whatsapp-integration,wellfound-profile-resume-flow}.md`.
LangGraph: `README.md`, `main.py`, `app/outcome.py`, `pyproject.toml`, `config.yaml` (keys), `scripts/ci.py` (listing),
full `app/` tree (HTTP-surface grep: none).
Controller: `README.md`, `package.json`, `src/index.ts`, `src/cli.ts`, `src/config.ts` (via `.env.example`),
`src/api/server.ts`, `src/adapters/{waha,wellfound}.ts`, `src/services/*`, `src/db/store.ts`, `AUDIT_REPORT.md`,
`docs/WELLFOUND_BRIDGE.md`, `docker-compose.yml`.
