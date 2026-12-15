# Wellfound Bridge — Proposal (approval required before any Wellfound change)

Status: **NOT implemented. No files in `D:\wellfound-auto-apply` or `D:\apply` have been modified.**
Per the specification pack ("show exact files/changes before modifying Wellfound; wait for user approval"),
this document is the exact proposal. Nothing below is applied automatically.

## Why a bridge is needed (audit evidence)

- Wellfound has **no** event emitter/outbox and **no** action API. Its dashboard server
  (`src/dashboard/server.js`, port 3141) is GET-only and unauthenticated; its WhatsApp server
  (`src/whatsapp/server.js`, port 3142) is an unrelated mock/web Q&A service.
- Submission is a **Playwright browser flow** (`applyToJob` → `prepareApplication` →
  `submitPreparedApplication` in `src/application/apply.js`) that requires a logged-in page and
  currently ends with a TTY `confirmPrompt`. There is no headless "submit job N" function.
- `submitPreparedApplication` currently **blocks STRETCH** (`gate.verdict !== 'APPLY'`) and
  requires `config.application.autoSubmit === true` to click Submit at all, in addition to the
  unconditional TTY confirmation.
- The controller already implements its side completely (event endpoint, revalidation reads via the
  dashboard adapter, approval audit, idempotency). With `WELLFOUND_MODE=dashboard`, `APPROVE`
  revalidates + audits, then fails closed with "submit bridge not configured". With
  `WELLFOUND_MODE=http`, the controller calls this bridge.

## Proposed files (all inside `D:\wellfound-auto-apply`, additive only)

### 1. NEW `src/controllerBridge/server.js`
A small `node:http` server following the exact patterns of `src/dashboard/server.js` /
`src/whatsapp/server.js` (JSON helpers, socket tracking, `close()` promise):

- Bind `127.0.0.1`, port from `config.controllerBridge.port` (default **3143**).
- Auth: `Authorization: Bearer <token>` where token = `process.env[config.controllerBridge.tokenEnv]`
  (default `CONTROLLER_BRIDGE_TOKEN`); constant-time compare; **fail closed (401) when unset**.
  This token must equal the controller's `WELLFOUND_API_KEY` when `WELLFOUND_MODE=http`.
- Body limit 1 MB, JSON only.
- Routes:
  - `GET /api/v1/status` → `{ ok, automation, counts }` (controller RESUME health check).
  - `GET /api/v1/applications/:id` → current snapshot in the controller's
    `ApplicationSnapshotSchema` shape, built from `Store` rows:
    `applications` + latest `resume_artifacts` + current JD hash
    (`sha256Text(job.description.trim())`, already used in `prepareApplication`) +
    `answers.report.blockers` + `sessionValid` probed on a live page only when a browser
    session is managed by the bridge (otherwise `null` = unknown, controller treats as warning).
  - `POST /api/v1/applications/:id/submit` → see §3 orchestration. Body:
    `{ applicationId, approvedBy, approvedAt, approvalMessageId, idempotencyKey }`.
    Response: `{ status: 'submitted'|'blocked'|'failed', reason?, submittedAt? }`.
  - `POST /api/v1/candidate-answers` → store `{ questionId, answer, factType, confirmedBy,
    confirmedAt, provenance }` and return `{ ok: true }`. Storage: new additive table
    `controller_answers` (migration in §2) — Wellfound form-filling reads it in a follow-up step.
  - `POST /internal/events/flush` (optional, localhost-only convenience): push queued outbox
    events to the controller immediately instead of waiting for the interval timer.

### 2. NEW `src/controllerBridge/outbox.js` + additive Store migration
- `emitControllerEvent(store, eventType, data)`: inserts into a new `controller_outbox`
  table (`event_id` UUID, `event_type`, `payload_json`, `occurred_at`, `delivered_at`, `attempts`)
  using `store.db` directly (additive `CREATE TABLE IF NOT EXISTS` in `Store._migrate()`,
  same pattern as existing additive migrations in `src/db/store.js`).
- The bridge server flushes undelivered rows every 5 s to
  `POST {controllerBaseUrl}/api/v1/events/wellfound` (default `http://127.0.0.1:4310`,
  config `controllerBridge.controllerBaseUrl`, token = same bridge token). At-least-once
  delivery is safe: the controller deduplicates by `eventId`. Rows are marked delivered on 200.
- Event call sites (exact functions, existing log points — no behavior change when bridge disabled):
  - `cmdDiscover` `onJob` → `jobs.discovered` (batch per run is also acceptable; per-job shown for simplicity).
  - `cmdMatch` → `job.assessed` per scored job.
  - `cmdGenerateResume` SKIP/APPLY/STRETCH outcomes → `job.assessed` (+ `application.blocked` for SKIP).
  - `prepareApplication` results → `application.prepared`; when status becomes
    `pending_manual`/`prepared` with `confirmationRequired` → `application.approval_required`
    with the TRD §4 payload (verdict, `jdHash` + `preparedJdHash`, resume name/source,
    cover letter presence, `report.blockers`).
  - `submitPreparedApplication` results → `application.submitted` / `application.blocked` / `application.failed`.
  - Candidate questions: when Wellfound needs a candidate fact it cannot supply (future
    form-filler unknown-field path) → `candidate.question_required`.
  - Employer reply/shortlist/interview: **only if/when** Wellfound gains a verified observable
    source (inbox scraping already exists? — audit found none). Until then emit nothing;
    the controller labels unverified signals honestly and never fabricates employer updates.
  - Automation pause/resume hooks → `automation.state_changed` (only if Wellfound gains such state).

### 3. Submit orchestration (the sensitive part — needs explicit sign-off)
`POST /api/v1/applications/:id/submit` handler, in order:

1. Validate token, body shape, `idempotencyKey` (new `controller_approvals` table or
   `answers_json.controllerApproval` stamp: if this key was already processed, return the
   recorded result without touching the browser — duplicate-proof).
2. Load job/application/artifact. **Re-run every gate** (mirror of
   `_isArtifactUsableForJob`, which must be exported from `src/application/apply.js` —
   the only change to that file besides §4): status `pending_manual|prepared`, verdict
   APPLY|STRETCH (SKIP blocked), artifact JD hash == current JD hash, selected resume
   PDF/DOCX exists, manifest+report exist, no critical `report.blockers`, not already
   `submitted`, daily limit not exceeded.
3. Launch/reuse the existing browser (`launchBrowser`/`newPage`/`requireLogin` in
   `src/browser/browser.js`); if not logged in → `{status:'blocked', reason:'Not logged in…'}`.
   Never bypass CAPTCHA/login.
4. Call `applyToJob({ page, job, profile, config, store, rootDir, logger, dryRun:false,
   confirmFn })` where `confirmFn` returns `true` **only** because a valid WhatsApp approval
   audit (applicationId + approvedBy + idempotencyKey) was presented and recorded in step 1.
   `applyToJob` re-prepares (existing duplicate-preparation guards apply) and submits.
5. Map the returned status to `{submitted|blocked|failed}`; stamp `submittedAt`;
   emit the corresponding outbox event; return JSON.

### 4. Exact changes to existing Wellfound files (minimal, reviewable diff)
- `src/application/apply.js`:
  - export `_isArtifactUsableForJob` (rename export) — no logic change;
  - `submitPreparedApplication`: accept an already-authorized WhatsApp approval:
    replace the unconditional `gate.verdict !== 'APPLY'` block with
    `gate.verdict === 'SKIP'` → blocked; `STRETCH` → allowed **only** when
    `whatsappApproval` param present (labelled in logs/audit). Keep TTY prompt as fallback
    when no WhatsApp approval is present.
  - `applyToJob`: accept/pass-through `confirmFn` (already supported by
    `submitPreparedApplication` signature).
- `src/db/store.js`: additive `controller_outbox` + `controller_answers` tables in `_migrate()`.
- `src/index.js`: new `controller-bridge` command mirroring `cmdWhatsApp`
  (construct bridge server with store/config; graceful shutdown), plus `emitControllerEvent`
  calls at the §2 sites (guarded by `config.controllerBridge.enabled`, default **false**).
- `config.json`: additive block (default disabled):
  ```json
  "controllerBridge": {
    "enabled": false,
    "port": 3143,
    "controllerBaseUrl": "http://127.0.0.1:4310",
    "tokenEnv": "CONTROLLER_BRIDGE_TOKEN"
  }
  ```
- `.env.example`: `CONTROLLER_BRIDGE_TOKEN=` (placeholder only).
- Tests: `tests/controllerBridge.test.js` against a stubbed page/store (existing
  `prep-flow.test.js` patterns) proving: SKIP blocked, stale JD blocked, duplicate
  `idempotencyKey` submits once, missing token 401, **no real submission in tests**.

### 5. Controller `.env` flip (after bridge is live in Wellfound)
```
WELLFOUND_MODE=http
WELLFOUND_BASE_URL=http://127.0.0.1:3143
WELLFOUND_API_KEY=<same value as Wellfound CONTROLLER_BRIDGE_TOKEN>
```
Then `npm start` — `APPROVE <id>` now completes the final submit through Wellfound, which
revalidates one last time at its own action boundary.

## Rollout (supervised, submit-safe)
1. You review/approve this proposal. 2. Bridge lands disabled; enable outbox events only;
verify controller receives discovery/verdict/prepared events and reports reconcile.
3. Enable approval-required events; verify WhatsApp `APPROVE` audits + **blocks** at the
bridge until submit is armed. 4. Arm submit for **one** synthetic/test job with you watching
the browser (headed). 5. First real supervised run. Rollback = set
`controllerBridge.enabled=false` (controller keeps working read-only; approvals fail closed).

## Explicit non-changes
- `D:\apply` is never modified or called by the controller/bridge additions.
- No public exposure: bridge binds `127.0.0.1` only, like the dashboard.
- No CAPTCHA/login bypass, no employer auto-reply, no candidate-fact invention.
