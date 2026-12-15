# Controller bridge integration — Phase 1 (events outbox)

Status: **Phase 1 implemented.** Wellfound sends post-assessment events to the
WhatsApp Controller (`D:\whatsapp-controller`). The application-submission bridge
(Phase 3 in `D:\whatsapp-controller\INTEGRATION_AUDIT.md`) is **not** implemented;
no application can be submitted via WhatsApp yet, and nothing in this phase
approves or submits anything.

## What flows

```text
node src/index.js generate-resume --job-id N [--mode mock|live]
  → D:\apply subprocess (unchanged) → verdict APPLY|STRETCH|SKIP (+ blocked/failed outcomes)
  → store.upsertResumeArtifact / application state (unchanged)
  → emitAssessmentEvent()  [src/controllerBridge/emit.js]
      → controller_outbox row (durable, SQLite)
      → immediate bounded flush attempt
POST {controllerBaseUrl}/api/v1/events/wellfound   (default http://127.0.0.1:4310)
  Authorization: Bearer <token>   envelope: {schemaVersion:"1.0", eventId, eventType:"job.assessed", occurredAt, source:"wellfound-auto-apply", data}
```

Event `data`: `jobId, company, role, url, verdict, outcome, assessmentStatus
(completed|blocked|failed), blocked, error, reasons, fitScore (LangGraph
keyword coverage), matchScore (Wellfound matcher score), jdHash, preparedJdHash,
resumeVerification (verified|unknown), resumeSource,
artifactAvailability{resume,resumeFormat,coverLetter,report,manifest}`.
SKIP assessments emit `verdict:"SKIP"` with `applicationStatus:"blocked"`.
Blocked (DRAFT) and failed assessments emit `verdict:null` with
`assessmentStatus:"blocked"|"failed"` and the reason — never a fabricated verdict.

Delivery is at-least-once: rows stay in `controller_outbox` with `attempts`,
exponential backoff (5s → 300s cap), `delivered_at` on success, and a stop at
20 attempts (row kept for inspection, `last_error` records the failure category).
The controller dedupes by `eventId`, so retries/duplicates yield exactly one
notification per recipient.

Flush triggers: immediately after each emit, and every `flushIntervalMs`
(default 5s) while `node src/index.js dashboard` is running. Pending rows
survive process restarts (SQLite) and flush on the next trigger.

## Enable (one time)

1. In `config.json`, set `"controllerBridge": { "enabled": true, … }`
   (shipped disabled; `controllerBaseUrl` defaults to `http://127.0.0.1:4310`).
2. Set the token env var (name configurable via `controllerBridge.tokenEnv`,
   default `CONTROLLER_BRIDGE_TOKEN`). Its value **must equal** the WhatsApp
   Controller’s `WELLFOUND_API_KEY` in `D:\whatsapp-controller\.env`.
   PowerShell (machine-wide, then reopen shells): `setx CONTROLLER_BRIDGE_TOKEN "<value>"`
   — never commit the value; `.env.example` has a placeholder only.
3. Restart the processes that must flush: dashboard (`node src/index.js dashboard`)
   and any new `generate-resume` invocations read config/env at process start.

With the bridge disabled or token missing, assessment/events behavior is
unchanged; emits are skipped (disabled) or queued durably (missing token).

## Operator queries (no secrets involved)

```powershell
# Pending/failed events in the outbox (counts only):
node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('data/wellfound.sqlite',{readOnly:true});console.log(db.prepare('SELECT delivered_at IS NULL AS pending, COUNT(*) c FROM controller_outbox GROUP BY pending').all())"
```

## Troubleshooting

- **401 from controller** — token mismatch: `CONTROLLER_BRIDGE_TOKEN` ≠ controller
  `WELLFOUND_API_KEY`. Fix the env value (both sides), restart Wellfound processes.
  (Controller logs only `HTTP 401` — values are never printed.)
- **Controller down** — events queue in the outbox and flush after recovery
  (next dashboard interval tick or next assessment emit).
- **No events at all** — check `controllerBridge.enabled` in `config.json` and
  that assessments actually ran (`generate-resume`; discovery/matching alone emit nothing by design).

## Not in Phase 1

Submission bridge (`POST /api/v1/applications/:id/submit`), bridge read API,
candidate-answer delivery, employer-signal events. See
`D:\whatsapp-controller\INTEGRATION_AUDIT.md` §9 for the phased plan.
`D:\apply` is never modified or called by this integration directly.
