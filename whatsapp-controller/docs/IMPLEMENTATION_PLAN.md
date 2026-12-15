# Implementation Plan

## Phase 0 — Audit
- Inspect directory, Node, Docker, Compose.
- Verify WAHA official docs, current image/version, API security, webhooks and session states.
- Pin tested WAHA image; never use `latest`.
- Read-only audit actual Wellfound interfaces.
- Produce `AUDIT_REPORT.md`; no cross-project edits yet.
Exit: environment and integration contract known.

## Phase 1 — Foundation
- TypeScript strict project, config validation, structured logs.
- SQLite migrations, health/readiness.
- Docker Compose for WAHA, persistent volume, API key.
- `.env.example`, `.gitignore`, README.
Exit: app starts, DB migrates, WAHA health works.

## Phase 2 — WhatsApp transport
- WAHA adapter, QR pairing, send text, inbound webhook.
- Webhook secret, direct messages only, deduplication.
Exit: real two-way test with secondary number.

## Phase 3 — Authorization and commands
- Admin allowlist, parser, HELP/PING/STATUS/PAUSE/RESUME.
- Audit log and unauthorized-sender tests.
Exit: authorized works, unauthorized does nothing.

## Phase 4 — Events and reports
- Versioned Wellfound event endpoint, idempotency.
- State tables, TODAY/REPORT/PENDING/JOBS/DETAILS.
- Daily report, notification queue and retry.
Exit: synthetic events produce correct report and notification.

## Phase 5 — Candidate Q&A
- Question IDs, QUESTIONS/ANSWER, provenance, fact types.
- Narrow answer callback to Wellfound.
Exit: synthetic Q&A round-trip works.

## Phase 6 — Approval
- Approval notification, APPROVE/REJECT one application.
- Revalidation, audit, idempotency.
- Test adapter stubs submit action.
Exit: synthetic approval works; no real submission in tests.

## Phase 7 — Employer updates
- Audit Wellfound inbox/status observability.
- Implement only evidence-backed reply/shortlist/interview signals.
- No automatic employer response.
Exit: verified signal test or documented unsupported limitation.

## Phase 8 — Hardening
- Lint, typecheck, tests, backup/restore, restart/reconnect, security review.
- Setup and troubleshooting docs.
- First supervised live run with submit disabled.

## Definition of done
P0 requirements work; WhatsApp sends and receives; two-way authorization works; reports reconcile; candidate answers retain provenance; approvals revalidate at Wellfound; no secrets committed; automated tests submit no real application; limitations are explicit.
