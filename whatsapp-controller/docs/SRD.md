# System Requirements Document (SRD)
Version 1.0

## 1. Context
Standalone local controller integrating with WAHA and the existing Wellfound app. It must not directly call or modify `D:\apply`.

## 2. Environment
Windows 11, Docker Desktop/WSL2, Node.js 24.x (verify actual compatibility), internet, local filesystem. Timezone defaults to `Asia/Kolkata`.

## 3. Functional requirements

### FR-01 WAHA lifecycle
Check health/session; expose QR pairing instructions; distinguish STOPPED, STARTING, SCAN_QR, WORKING, FAILED and UNKNOWN. Never log session secrets or QR payloads.

### FR-02 Inbound webhook
Validate webhook secret; normalize sender to E.164; accept direct messages only by default; reject unauthorized numbers; deduplicate by provider message ID; validate schema and body size; ignore unsupported media/groups.

### FR-03 Outbound messaging
Send only to configured recipients; persist queue and attempts; bounded exponential retry; idempotency; suppress repeated connection-error spam.

### FR-04 Authorization
All privileged commands require allowlisted sender. No `APPROVE ALL`, shell, SQL, eval, arbitrary URL or code execution. If sender identity is missing, reject. Record authorization result.

### FR-05 Approval gates
Before approval, fetch current Wellfound state and verify:
- application exists and is `pending_manual`;
- verdict is APPLY or STRETCH; SKIP is always blocked;
- current JD hash matches prepared JD hash;
- documents exist;
- resume source/verification is acceptable and verified;
- no critical blockers;
- not already submitted;
- Wellfound session/form is valid;
- automation is not paused.
STRETCH must be visibly labelled and manually judged. On `APPROVE <id>`, re-fetch and revalidate. Wellfound must revalidate again at the final action boundary. Record sender, timestamp, message ID and validation snapshot.

### FR-06 Reject
`REJECT <id>` rejects only that pending approval and never submits.

### FR-07 Candidate Q&A
Questions have unique IDs, context, type, expiry and status. Ambiguous replies require clarification. Store answer, source, confirmer and timestamp. Separate knowledge from project/professional experience. Never infer years, credentials or employment from a bare YES.

### FR-08 Commands
`HELP`, `PING`, `STATUS`, `REPORT [YYYY-MM-DD]`, `TODAY`, `PENDING`, `JOBS [N]`, `DETAILS <id>`, `APPROVE <id>`, `REJECT <id>`, `PAUSE`, `RESUME`, `QUESTIONS`, `ANSWER <qid> <text>`. Case-insensitive; strict argument validation.

### FR-09 Wellfound events
Authenticated, versioned, idempotent events with unique event ID and source timestamp. Unknown types are rejected or recorded unsupported; never treated as actions.

### FR-10 Reports
Generated from persisted records. Distinguish discovery, assessment, preparation, approval and submission. No duplicate counting.

### FR-11 Employer updates
Accept reply/shortlist/interview events only from trusted adapter. Include evidence reference and confidence. Use `unverified_signal` if not proven. No automatic employer reply.

### FR-12 Pause/resume
Pause blocks new non-read-only actions at safe checkpoints. Resume requires health checks.

## 4. Non-functional requirements
- Best effort while PC, Docker, network and services are on; no 24/7 guarantee.
- Local command acknowledgement target <3 seconds excluding WhatsApp latency.
- SQLite transactions, WAL, migrations, graceful shutdown and persistent queue.
- TypeScript strict mode, runtime schemas, modular adapters, structured logs.
- Bind API to localhost/private Docker network; never expose WAHA dashboard publicly.
- Secrets in `.env`; ignore `.env`, session data, DB, logs and backups in Git.
- Mask phone numbers and redact secrets.
- Store minimal message content; no full WhatsApp chat archive.
- Core path has no paid API, hosted DB, queue, LLM or messaging provider.

## 5. States
Approval: NOT_REQUESTED → PENDING → APPROVED → SUBMITTING → SUBMITTED; alternatives REJECTED, EXPIRED, BLOCKED, FAILED, CANCELLED.
Question: OPEN → ANSWERED → APPLIED; alternatives EXPIRED, CANCELLED, NEEDS_CLARIFICATION.
Notification: QUEUED → SENDING → SENT; alternatives RETRYING, FAILED, DEAD_LETTER.
Automation: RUNNING, PAUSED, DEGRADED, STOPPED.

## 6. Fail-safe behavior
WAHA offline: queue outbound messages. Invalid webhook: reject. Unauthorized sender: no action. Stale JD: block. Unknown resume: block. SKIP: block. Wellfound unavailable: do not submit. Duplicate event: acknowledge without repeat. DB unavailable: fail closed. PC off: resume after restart.

## 7. Acceptance criteria
1. QR-paired session sends a test message.
2. Allowlisted STATUS works; unauthorized STATUS causes no action.
3. Duplicate webhook executes once.
4. SKIP, stale JD, unknown resume and critical blockers cannot be approved.
5. Duplicate approval cannot submit twice.
6. REJECT never submits.
7. PAUSE blocks approval execution.
8. Candidate answer retains provenance and does not fabricate experience.
9. Report reconciles with DB.
10. WAHA restart preserves pending notifications.
11. No real application is submitted by automated tests.
12. No paid service is required for local test path.
