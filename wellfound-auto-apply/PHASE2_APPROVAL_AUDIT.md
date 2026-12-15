# Phase 2 — WhatsApp Approval Bridge: Audit & Proposal

Date: 2026-12-11 · Scope: read-only audit of `D:\wellfound-auto-apply` and
`D:\whatsapp-controller`; `D:\apply` read-only and untouched. No applications
submitted; `autoSubmit=false` preserved throughout this proposal’s defaults.

## 1. Current architecture

```
Wellfound (Playwright, persistent profile)
  discover → match (local rank) → D:\apply assessments (fit authority)
  → prepareApplication (fill only) → submitPreparedApplication (clicks Submit
     only if assisted + autoSubmit=true + unconditional human confirm)
        │  job.assessed events (Phase 1, implemented)
        ▼  controller_outbox → POST 127.0.0.1:4310/api/v1/events/wellfound
WhatsApp Controller (Fastify :4310)
  event ingest → jobs/applications store → WhatsApp notifications
  admin commands (PENDING / DETAILS / APPROVE <id> / REJECT <id> / PAUSE…)
  APPROVE → re-fetch snapshot → gates → audit → atomic claim
          → adapter.submitApproval() ──► Wellfound submit bridge (MISSING)
```

Phase 1 (Wellfound → Controller events) is implemented and verified:
`src/controllerBridge/emit.js` (`emitAssessmentEvent` from the three
`cmdGenerateResume` outcome sites in `src/index.js:282/337/450`), durable
`controller_outbox`, bounded retries. Phase 2 is the reverse direction:
Controller → Wellfound approval/submit, which exists **only on the
Controller side today** (see §3).

## 2. Existing APPROVE implementation (Controller)

- Parsing/authorization: `src/services/commandService.ts` — commands are
  admin-only (`store.isAdmin(senderE164)`, §2.1, line 138); `APPROVE <id>`
  parses to exactly one application (`src/domain/commands.ts:116-120`);
  `APPROVE ALL` is explicitly rejected and audited (`commandService.ts:255-257`).
  No bulk approval path exists.
- Flow (`src/services/approvalService.ts:35-203`, `ApprovalService.approve`):
  1. Local lookup; unknown ID → audit + `NOT_FOUND`, nothing submitted.
  2. Terminal/duplicate states (`SUBMITTED|SUBMITTING|APPROVED`, and
     `REJECTED|EXPIRED|CANCELLED`) → audited, ignored as duplicates.
  3. **Re-fetch authoritative snapshot** via the configured adapter; failure
     or absence fails closed (audited `wellfound_unavailable` /
     `not_found_in_wellfound`).
  4. **Gate revalidation** (`src/domain/gates.ts:31-150`,
     `evaluateApprovalGates`): status must be `pending_manual|prepared`;
     verdict APPLY or STRETCH (SKIP/missing blocks); `jdHash ===
     preparedJdHash`; resume present **and** `verification==='verified'`;
     no critical blockers; not already submitted; automation/wellfound not
     paused; approval TTL (`approvalTtlMinutes`, default 30) not expired.
     Session-invalid blocks; session-unknown is a recorded warning deferred
     to the submit bridge.
  5. Audit row with full validation snapshot (`insertApprovalAudit`).
  6. **Atomic single-winner claim** (`claimApproval`, `store.ts:589-597`:
     `UPDATE … SET approval_status='SUBMITTING' WHERE … IN ('PENDING','APPROVED')`)
     — racing/duplicate APPROVEs lose and are ignored.
  7. `wellfound.submitApproval({applicationId, approvedBy, approvedAt,
     approvalMessageId, idempotencyKey: approval-<id>-<auditId>})`; result
     mapped to `submitted|blocked|failed`; `BridgeNotConfiguredError`
     restores `PENDING` (retryable) and honestly reports “not submitted”.
- Persistence: controller `applications` (unique `application_id`,
  `approval_status` default `NOT_REQUESTED`, `approval_requested_at`,
  hashes, resume/blockers snapshot columns — `src/db/store.ts:76-101`) and
  append-only `approval_audit` (`store.ts:104-113`). `PENDING` is entered
  only via the `application.approval_required` event handler
  (`eventService.ts:297-324`), which also stamps TTL/pause gate notes.

## 3. Wellfound state, schema, and submit boundary

- Schema (`src/db/store.js`): `jobs` (unique `job_key`), `job_scores`,
  `applications` (unique `job_id`; status, `answers_json`, `resume_path`,
  `error`, confirmation flags, prepared/submitted timestamps),
  `resume_artifacts` (unique `(job_id, jd_hash)`; `fit_verdict`,
  `fit_reasons/metrics/report_json`, `source_type`, `selected_resume_path/
  format`, manifest/report paths), `controller_outbox`. **There is no
  approvals table and no HTTP action API**: `src/dashboard/server.js` is
  GET/HEAD-only (405 otherwise; `/api/stats|jobs|applications|artifacts|
  events|config`), unauthenticated, loopback dashboard reads.
- Job/JD-hash/resume/blocker storage: current JD hash =
  `sha256Text(description.trim())`; artifact `jd_hash` compared at prep and
  submit time in `_isArtifactUsableForJob` (`src/application/apply.js:62`:
  hash match, valid verdict, selected PDF/DOCX exists, manifest+report
  exist; SKIP short-circuits). Blockers live in
  `applications.answers_json.report.blockers` (plus `resumeSelection`
  source/verification from the profile-resume work); statuses include
  `pending_manual|prepared|blocked|dry_run|failed|submitted`.
- Submit boundary (`submitPreparedApplication`, `apply.js:198-272`):
  assisted mode **and** `autoSubmit=true` required (today `false`, so CLI
  flows stop at `pending_manual`); `report.canSubmit`; artifact/verdict
  revalidation; **`gate.verdict !== 'APPLY'` blocks STRETCH** (line 226);
  logged-in check; **unconditional human confirmation** via `confirmFn`
  (TTY prompt by default, injectable — line 242); only then `clickSubmit`.
- Controller read adapters (`src/adapters/wellfound.ts`):
  `DashboardWellfoundAdapter` (default) reads the dashboard API and maps
  rows to `ApplicationSnapshot` (verdict, current vs prepared JD hash from
  `/api/jobs.current_jd_hash`, resume presence+verification heuristic,
  blockers from `answers.report`); its `submitApproval` throws
  `BridgeNotConfiguredError` (fail-closed). `HttpWellfoundAdapter` already
  implements the target contract (§6) with `Authorization: Bearer
  WELLFOUND_API_KEY`, 10 s timeout, 404 → bridge-not-configured.
  `StubWellfoundAdapter` is test-only. Mode selection/validation:
  `src/config.ts:53-55,111-113` (`dashboard` default; `http` requires the key).

## 4. Reusable components (no rebuild needed)

| Piece | Location | Reuse for Phase 2 |
|---|---|---|
| APPROVE parsing, admin auth, APPROVE_ALL rejection | Controller `commandService.ts`, `commands.ts` | As-is |
| Gate revalidation + TTL + pause checks | Controller `domain/gates.ts` | As-is |
| Audit trail + atomic claim + duplicate handling | Controller `db/store.ts`, `approvalService.ts` | As-is |
| `HttpWellfoundAdapter` (snapshot/submit/status contract) | Controller `adapters/wellfound.ts:87-151` | Target contract; flip `WELLFOUND_MODE=http` only after bridge exists |
| Dashboard snapshot mapping (hashes, verdict, blockers, resume) | Controller `DashboardWellfoundAdapter` | Bridge snapshot builder should mirror it from `Store` directly |
| Wellfound artifact gate `_isArtifactUsableForJob`, prep duplicate/JD-change guards | Wellfound `apply.js`, `formFiller.js` resume-mechanism detection | Re-run inside bridge submit; export the gate |
| Browser session/login, `applyToJob` fill pipeline, submission-confirmation detection | Wellfound `browser.js`, `apply.js`, `formFiller.js` | Bridge submit orchestrates these; never re-implement form logic |
| Outbox emitter + token/config patterns (incl. the `controllerBridge` schema fix) | Wellfound `controllerBridge/emit.js`, `config.js` | Same server/auth patterns for the bridge; emit `application.prepared/approval_required` from prep outcomes |
| Event ingest + `PENDING` creation | Controller `api/server.ts:131`, `eventService.ts` | Wellfound emits approval-required events (§6) |

## 5. Missing components

1. **Wellfound bridge server (the core gap):** no authenticated
   `GET /api/v1/status`, `GET /api/v1/applications/:id`,
   `POST /api/v1/applications/:id/submit` exists in Wellfound today
   (dashboard is GET-only). Until built, every Controller APPROVE that
   passes gates ends in `SUBMIT_UNAVAILABLE` (dashboard mode) — by design.
2. **Approval-request events:** only `job.assessed` is emitted today.
   `application.prepared` and `application.approval_required` (which put
   Controller applications into `PENDING`) are **not emitted yet**, so most
   prepared applications never become approvable in WhatsApp.
3. **Wellfound-side approval persistence/idempotency:** no
   `controller_approvals` record; `idempotencyKey` from the Controller is
   currently unobservable/unrecorded in Wellfound. Duplicate submit calls
   rely solely on application status (submitted) — insufficient for
   in-flight duplicates.
4. **Submit authorization path:** `submitPreparedApplication` requires
   global `autoSubmit=true` and blocks STRETCH. A WhatsApp approval must be
   able to serve as the per-application human confirmation **without**
   flipping global `autoSubmit` (see decision D2, §8) — that wiring does
   not exist (`confirmFn` injection exists and is the seam).
5. **Session validity in snapshots:** dashboard reads set `sessionValid:
   null` (unknown). The bridge must probe the live browser session at
   submit time (Wellfound must re-check, per gates.ts:118-126).
6. **Candidate-answers bridge route** (`POST /api/v1/candidate-answers`,
   adapter exists in http mode): Wellfound endpoint + storage missing —
   deferrable to Phase 3; not required for approval.

## 6. Proposed API contract (Wellfound bridge, loopback, Bearer-authenticated)

Base `http://127.0.0.1:3143` (`config.controllerBridge.port`, already in schema), token `process.env[tokenEnv]` **must equal** Controller `WELLFOUND_API_KEY`; fail closed (401) when unset or mismatched (constant-time compare); 1 MB JSON body limit; never log the token or full phone numbers.

| Route | Request | Response / notes |
|---|---|---|
| `GET /api/v1/status` | Bearer | `{ok, automation:'running'\|'paused', counts}` — Controller `ping()`/RESUME health check |
| `GET /api/v1/applications/:id` | Bearer; `:id` = Wellfound `job_id` (Controller canonical `applicationId`) | `{application: ApplicationSnapshot}` exactly per Controller `ApplicationSnapshotSchema`: `applicationId, jobId, company, role, jobUrl, fitVerdict, jdHash (current), preparedJdHash, resume{name,path,source,verification}, coverLetter{present,name}, blockers[], applicationStatus, submittedAt, preparedAt, sessionValid (live probe or null)`; 404 `{ok:false}` when unknown |
| `POST /api/v1/applications/:id/submit` | Bearer; body `SubmitRequest {applicationId, approvedBy, approvedAt, approvalMessageId, idempotencyKey}` | `{status:'submitted'|'blocked'|'failed', reason?, submittedAt?}` per `SubmitResultSchema`. Idempotent: replayed `idempotencyKey` returns the recorded result without touching the browser |
| `POST /api/v1/events/wellfound` (existing, reverse direction) | Bearer (existing outbox) | Unchanged Phase-1 ingest |
| `POST /api/v1/candidate-answers` | Bearer | Phase 3; omit initially (adapter then fails closed on use) |

Wellfound must additionally emit (existing outbox, Phase-1 envelope):
`application.prepared` after each successful prep, and
`application.approval_required` when an application lands in
`prepared|pending_manual` with `confirmationRequired` (payload = snapshot
fields above, including verdict, both JD hashes, resume name/source/
verification, cover-letter presence, `report.blockers`). No other event
types in Phase 2.

### Submit orchestration (Wellfound, in order)
1. Auth + body validation; look up `controller_approvals` by
   `idempotencyKey` → replay recorded result if present.
2. Load job/application/latest artifact; **re-run all gates** (exported
   `_isArtifactUsableForJob` + status in `pending_manual|prepared` +
   verdict/hash/resume/manifest/report/blockers/`canSubmit` + not
   submitted + daily limit). Any failure → record approval attempt, return
   `blocked` with reason; browser untouched.
3. Persist approval claim (unique `idempotency_key`) **before** browser work.
4. Launch/reuse persistent browser; `requireLogin`/logged-in check — never
   bypass CAPTCHA/login; failure → `blocked`.
5. `applyToJob(..., confirmFn)` where `confirmFn` returns true **only**
   for the already-recorded, validated WhatsApp approval (approval ID +
   key), and only under the bridge arm flag (D2). `applyToJob` re-prepares
   through existing duplicate/JD-change guards, fills, attaches the
   *selected* resume (profile-flow rules unchanged: no fabricated upload),
   and clicks Submit only inside `submitPreparedApplication`.
6. Map outcome to `{submitted|blocked|failed}` (confirmation detection
   required for `submitted`; click-without-confirmation stays
   `pending_manual` → report `blocked`/`failed` honestly), stamp the
   approval record + application, emit completion event, return JSON.

## 7. Security and validation rules

- **Wellfound is source of truth:** Controller gates are advisory; Wellfound
  revalidates everything at its action boundary (stale JD, SKIP, missing/
  TEX-only resume, missing manifest/report, critical blockers, already
  submitted, profile-resume unverified/mismatch, daily limit, paused).
- **One job per approval:** single `:id` per request; no batch/bulk field;
  `APPROVE ALL` remains rejected Controller-side.
- **Auth:** loopback bind only; Bearer token both directions (existing env
  pair); timing-safe compare; 401 fail-closed when unset; request-timeout
  and 1 MB body cap; tokens/phones never logged (Controller already masks
  phones in audit; Wellfound bridge must redact likewise).
- **Idempotency/race safety:** Controller atomic claim (`SUBMITTING`) +
  Wellfound unique `idempotency_key` + unique `(job_id, jd_hash)` artifact
  + application `job_id` uniqueness; duplicate APPROVE (retried WhatsApp
  message, bridge retry, double POST) can never click Submit twice.
- **Blocked jobs cannot proceed:** SKIP (either side), `blocked` status,
  stale/mismatched JD hash, unverified/mismatched profile resume,
  unknown resume mechanism, critical blockers, expired approval (TTL,
  Controller-side; Wellfound additionally requires `approvedAt` freshness
  within the same TTL), paused automation, logged-out/CAPTCHA — all return
  `blocked` before any browser submit click.
- **`autoSubmit=false` stays the CLI default.** Bridge submission requires
  its own explicit enablement (§8-D2) plus a recorded approval; the TTY
  confirmation remains the fallback when no WhatsApp approval is presented.
- **Auditability:** Controller `approval_audit` (decision, masked actor,
  message ID, full validation snapshot, result) mirrored by Wellfound
  `controller_approvals` + application events; both sides keep the
  `idempotencyKey`/audit ID correlation.
- **No fabrication:** snapshots derive only from stored rows/live form
  detection; unknowns stay `null/unverified` and block.

## 8. Decisions needing explicit sign-off before implementation

- **D1 — STRETCH semantics (recommendation: APPLY-only submit in v1).**
  Controller gates allow STRETCH (labelled); Wellfound
  `submitPreparedApplication` blocks all non-APPLY. Until changed,
  WhatsApp-approved STRETCH audits then returns `blocked` at Wellfound.
  Recommended v1: keep that (safest); optionally allow STRETCH submit only
  with a recorded WhatsApp approval in a later, separately-approved change.
- **D2 — Arming bridge submit without global `autoSubmit`.**
  Recommended: dedicated `controllerBridge.allowApprovedSubmit` (default
  `false`) + recorded-approval `confirmFn`; bridge submit still requires
  assisted mode. Global `application.autoSubmit` remains `false` for all
  CLI flows. Alternative (flip global autoSubmit) is explicitly **not**
  recommended.
- **D3 — Approval TTL enforcement point:** Controller already expires by
  TTL; Wellfound should also reject `approvedAt` older than the same TTL
  (defense in depth) — confirm TTL source (Controller config wins; pass
  `approvedAt` and have Wellfound compare to its clock).

## 9. Files that would need modification (implementation phase; none now)

**Wellfound (`D:\wellfound-auto-apply`, all additive unless noted):**
- NEW `src/controllerBridge/server.js` — loopback bridge (status/snapshot/submit), auth/body-limit/socket patterns copied from `dashboard/server.js`.
- `src/controllerBridge/emit.js` — add prepared/approval-required emitters (no behavior change to existing events).
- `src/application/apply.js` — export `_isArtifactUsableForJob`; pass-through `whatsappApproval` into submit gating (D1/D2); no logic change otherwise.
- `src/application/formFiller.js` — only if snapshot needs live `sessionValid`/mechanism detail (reuse `detectResumeMechanism` output already in reports).
- `src/db/store.js` — additive `controller_approvals` table + insert/lookup methods in `_migrate()` pattern.
- `src/index.js` — `controller-bridge` command (mirror `cmdWhatsApp` lifecycle, incl. outbox flusher already present for dashboard); emit calls at prep outcome sites; snapshot builder from `Store`.
- `src/config.js` — additive `controllerBridge.allowApprovedSubmit` (default false) once D2 approved; `config.json` example stays disabled.
- Tests: `tests/controllerBridge.test.js` (new).

**Controller (`D:\whatsapp-controller`, config-level mostly):**
- No code change required for v1 (adapter/gates/audit/claim already implement the contract). Optional: surface bridge `blocked` reasons verbatim (already done via `blockedText`).
- `.env` flip after bridge verification: `WELLFOUND_MODE=http`, `WELLFOUND_BASE_URL=http://127.0.0.1:3143` (`WELLFOUND_API_KEY` already matches bridge token).

**Untouched:** `D:\apply` (no modifications, no new call sites), Wellfound form-filling/fit logic, dashboard UI.

## 10. Implementation and testing plan (proposed, not started)

1. **Snapshot/status endpoints first (read-only):** bridge `GET` routes;
   contract-test against Controller `ApplicationSnapshotSchema` fixtures
   (APPLY verified, STRETCH, SKIP, stale hash, profile-resume unverified,
   unknown mechanism, missing manifest/report) using temp stores — no browser.
2. **Events:** emit `application.prepared` + `application.approval_required`
   from prep outcomes; verify Controller creates `PENDING` approvals and
   WhatsApp `PENDING/DETAILS` render hashes/blockers. Still no submit path.
3. **Submit endpoint with stubbed page** (existing `prep-flow` fake-page
   patterns): token missing/wrong → 401; SKIP/stale/blocked/unknown-resume
   → `blocked` without browser; duplicate `idempotencyKey` → single
   recorded result, `clickSubmit` count ≤1; valid APPLY + recorded approval
   → prepared→submitted on mock page only. **No real submission in tests.**
4. **Controller integration:** point a test Controller at the stub bridge
   (`WELLFOUND_MODE=http` in test env): APPROVE happy path, duplicate
   APPROVE, REJECT, expired TTL, paused states, STRETCH per D1.
5. **Supervised live smoke (separate explicit approval):** bridge enabled
   but submit unarmed → APPROVE audits and reports unavailable; then arm
   for exactly one job with a human watching the headed browser; verify
   Wellfound revalidation log + Controller audit correlation. Rollback at
   any step: `controllerBridge.enabled=false` (Controller stays read-only,
   approvals fail closed).

*Audit stops here per instructions — no implementation performed.*
