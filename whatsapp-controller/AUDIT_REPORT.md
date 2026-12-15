# Audit Report — WhatsApp Controller (Phase 0)

Date: 2026-12-11 · Scope: read-only audit. No files in `D:\wellfound-auto-apply` or `D:\apply` were modified.

## 1. Environment (verified)

| Item | Finding |
|---|---|
| Node.js | v24.14.0 (matches TRD target 24.x) |
| npm | 11.9.0 |
| Docker client / Compose | 29.7.2 / v5.4.0 installed; **daemon was not running at audit start** (Docker Desktop started manually afterwards) |
| Git | 2.53.0 |
| OS | Windows 11, PowerShell |

## 2. WAHA (verified against current official docs, 2026-12-11)

- Image pinned (never `latest`): `devlikeapro/waha:latest-2026.11.1@sha256:10269d02a020472ca6ed6d58a3a7c3a67cae6a551bb45ebdfe3492077121feaf`
  (Docker Hub tag list checked; this is the newest dated Core tag at audit time.)
- API security: `WAHA_API_KEY` + `X-Api-Key` header. Dashboard/Swagger credentials via env.
- Sessions: `POST /api/sessions`, `GET /api/sessions/{name}`, `POST /api/sessions/{name}/start`.
  Statuses: `STOPPED`, `STARTING`, `SCAN_QR_CODE`, `WORKING`, `FAILED` (+ passkey variants on some engines).
- Send: `POST /api/sendText` `{ chatId: "<digits>@c.us", text, session }`.
- Webhooks (per-session config at session creation): events `message`, `session.status`;
  **HMAC-SHA512** over raw body (`x-webhook-hmac`, `x-webhook-hmac-algorithm: sha512`) with `hmac.key`;
  retry policies `constant|linear|exponential`; custom headers supported.
- `message` payload: `payload.id`, `payload.from` (`@c.us` or `@lid`), `payload.fromMe`, `payload.body`, `payload.hasMedia`.
  **Risk:** with WhatsApp LID privacy IDs, `from` may be `<id>@lid` with no phone number.
  The controller therefore extracts a phone JID from `from` first, then searches payload `_data`
  for `participantPn` / `remoteJidAlt`-style fields, and **fails closed** (no action) if only a LID is available.
- QR pairing is done in the WAHA dashboard (bind `127.0.0.1:3000` only; never expose publicly).
  The controller never fetches or logs QR payloads (SRD FR-01).

## 3. Wellfound audit — `D:\wellfound-auto-apply` (read-only)

Stack: plain Node ESM JavaScript, `node:sqlite` (`DatabaseSync`), Playwright. DB: `data/wellfound.sqlite`.

Existing local HTTP surfaces:

1. **Dashboard server** (`src/dashboard/server.js`, default port **3141**, bound `127.0.0.1`):
   GET-only and **unauthenticated**: `/api/stats`, `/api/jobs`, `/api/applications`,
   `/api/artifacts`, `/api/events`, `/api/config`. No POST/action endpoints.
2. **WhatsApp server** (`src/whatsapp/server.js`, port 3142): token-gated (`x-whatsapp-token`, fails closed
   without token), endpoints `/api/whatsapp/questions|pending|reply|knowledge`.
   This is Wellfound's own mock/web Q&A knowledge service (disabled by default: `whatsapp.enabled=false`,
   `mode=mock`). It is **not** a WAHA integration and is unrelated to this controller.
3. **No event-push/outbox to external controllers exists.** No read/action API for approvals exists.

Relevant data model (audited, not guessed):

- `applications`: keyed by `job_id` (UNIQUE); PK `id` is independent. Statuses include
  `pending_manual`, `prepared`, `submitted`, `blocked`, `failed`, `dry_run`, `skipped`.
  `confirmed_by_human`, `prepared_at`, `submitted_at`, `error`, `answers_json` (contains `report.blockers`, `jdHash`).
- `resume_artifacts`: `jd_hash`, `fit_verdict` (APPLY/STRETCH/SKIP), `source_type`
  (`generated`|`reused_existing`), `selected_resume_path`, manifest/report paths.
  Wellfound's own submit gate requires: artifact JD hash == current JD hash, PDF/DOCX selected
  resume exists, manifest + report exist, verdict APPLY (STRETCH blocked in `submitPreparedApplication`),
  logged-in session, TTY confirmation. Submission is a **Playwright browser flow**
  (`applyToJob` in `src/application/apply.js`) — there is no headless "submit job N" function to call.
- Fit verdict / resume generation is owned by `D:\apply` via `src/integrations/resumePipeline.js`. Unchanged.

## 4. Integration decision (smallest safe bridge)

1. **Reads (available today, no Wellfound changes):** controller's `dashboard` Wellfound adapter reads the
   existing dashboard GET APIs (localhost) to revalidate current state at approval time.
   Controller-facing `applicationId` = Wellfound `job_id` (matches the TRD example where
   `applicationId == jobId == "61"`); the adapter also accepts `applications.id`.
2. **Events (controller side complete):** Wellfound pushes versioned events to
   `POST /api/v1/events/wellfound` once a bridge/emitter exists. Until then, synthetic events
   (tests, `stub` mode) exercise the full path. Employer updates are only forwarded with
   evidence; otherwise labelled `unverified_signal`.
3. **Submit action (pending your approval — see `docs/WELLFOUND_BRIDGE.md`):**
   `POST /api/v1/applications/{id}/submit` on a small bridge inside Wellfound that re-runs all gates
   and the existing Playwright flow for exactly one application. **Not applied automatically.**
   Until it exists, `APPROVE` revalidates + audits, then fails closed with a clear
   "submit bridge not configured" receipt. Automated tests use a stub adapter and never submit real applications.

## 5. Number roles (not assumed)

Setup asks which number is paired to WAHA (the automation sender; prefer a dedicated/secondary number)
and which number(s) are admins/recipients. Only admin E.164 numbers are allowlisted. Placeholders only in `.env.example`.

## 6. Exit criteria

- [x] Environment + WAHA version/API/webhook contract verified.
- [x] Wellfound interfaces audited read-only; exact bridge proposed (`docs/WELLFOUND_BRIDGE.md`).
- [x] No cross-project edits made.
- Pending live verification: Docker daemon + WAHA boot, QR pairing with the WAHA number, two-way PING/STATUS.
