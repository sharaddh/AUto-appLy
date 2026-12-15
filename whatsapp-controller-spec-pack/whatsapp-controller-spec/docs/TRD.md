# Technical Requirements Document (TRD)
Version 1.0

## 1. Stack
- Node.js 24.x + TypeScript strict mode.
- WAHA Core in Docker Compose; pin tested image version, never `latest`.
- SQLite with migrations, foreign keys and WAL.
- Fastify or Express (choose one, not both).
- Zod runtime validation.
- Pino or equivalent structured logging.
- Vitest/Jest for unit and integration tests.
- Deterministic command parser.
- Optional Ollama only as future, disabled-by-default feature.
- No Cloudflare Tunnel required for core messaging. WAHA and controller communicate locally.

Verify current WAHA docs and exact version before implementation. Its current docs describe Core as free/open source with REST, webhooks, multiple sessions and dashboard. This is not the official Meta Cloud API.

## 2. Components
1. **WAHA adapter:** health, session status, QR pairing, send text, normalize inbound events.
2. **Webhook API:** `POST /webhooks/waha`, `POST /api/v1/events/wellfound`, `GET /health`, `GET /ready`, protected `GET /api/v1/status`.
3. **Command parser:** deterministic registry; no eval/shell/SQL/URL execution.
4. **Authorization service:** E.164 normalization, allowlist, role and policy checks.
5. **Approval service:** fetch current Wellfound record, validate gates, record approval, request one-app submission, persist result.
6. **Candidate knowledge service:** question lifecycle, answer provenance, fact types.
7. **Notification service:** templates, queue, retries, idempotency.
8. **Wellfound adapter:** narrow versioned event/read/action interface; audit actual project before coding.

## 3. Wellfound integration boundary
Wellfound remains source of truth for jobs/JDs, fit verdict, documents, resume verification, application status and submission. Prefer:
- Wellfound pushes versioned events to controller.
- Controller queries narrow read API for current application details.
- Controller requests one-application action through protected endpoint.
- Wellfound revalidates all gates immediately before submission.

If no API exists, propose the smallest safe local bridge (CLI wrapper or event outbox) and document exact changes first. Do not guess DB schema or write directly to Wellfound DB. Do not call `D:\apply` directly.

## 4. Event envelope
```json
{
  "schemaVersion": "1.0",
  "eventId": "evt_unique",
  "eventType": "application.approval_required",
  "occurredAt": "2026-12-11T10:00:00.000Z",
  "source": "wellfound-auto-apply",
  "data": {}
}
```

Required event types:
`jobs.discovered`, `job.assessed`, `application.prepared`, `application.approval_required`, `application.submitted`, `application.blocked`, `application.failed`, `candidate.question_required`, `employer.reply_detected`, `employer.shortlist_detected`, `employer.interview_detected`, `automation.state_changed`.

### Approval-required data
```json
{
  "applicationId": "61",
  "jobId": "61",
  "company": "SalesDuo",
  "role": "Software Engineer Intern",
  "jobUrl": "https://wellfound.com/jobs/5302717-software-engineer-intern",
  "fitVerdict": "APPLY",
  "jdHash": "sha256:...",
  "preparedJdHash": "sha256:...",
  "resume": {
    "name": "resume.pdf",
    "source": "file-upload",
    "verification": "verified"
  },
  "coverLetter": {"present": true, "name": "cover_letter.docx"},
  "blockers": [],
  "applicationStatus": "pending_manual"
}
```

### Candidate question data
```json
{
  "questionId": "q_unique",
  "question": "Have you used Kubernetes in a project?",
  "context": "A job application asks about Kubernetes.",
  "answerType": "project_experience",
  "options": ["Yes", "No", "Theoretical knowledge", "Need to clarify"],
  "expiresAt": "2026-12-12T10:00:00.000Z"
}
```

### Employer update data
Include applicationId, company, role, updateType, excerpt, detectedAt, confidence and evidenceRef. Use `verified` only with real evidence; otherwise `unverified_signal`.

### Approval action
Include applicationId, approvedBy, approvedAt, approvalMessageId and idempotencyKey. Wellfound must re-check status, verdict, JD hash, resume verification, blockers, login/session, pause state and already-submitted status.

## 5. Database tables
- `admins`: phone_e164 unique, role, active.
- `inbound_messages`: provider_message_id unique, sender, chat, type, text, received_at, processing_status.
- `outbound_notifications`: event_id, recipient, type, body, status, attempts, provider_message_id, next_attempt_at, last_error.
- `wellfound_events`: event_id unique, type, occurred_at, payload, processing_status.
- `applications`: application_id unique, job_id, company, role, URL, verdict, jd_hash, prepared_jd_hash, resume name/source/verification, cover-letter status, application/approval status, submitted_at.
- `approval_audit`: application_id, decision, admin_phone, inbound_message_id, validation_snapshot, created_at.
- `candidate_questions`: question_id unique, prompt, context, answer_type, status, expiry.
- `candidate_answers`: question_id, answer, fact_type, confirmed_by, confirmed_at, provenance.
- `system_state`: key/value.
- `audit_log`: actor, action, target, result, metadata, timestamp.

Avoid storing complete chat history.

## 6. Commands
`HELP`, `PING`, `STATUS`, `REPORT [YYYY-MM-DD]`, `TODAY`, `PENDING`, `JOBS [N]`, `DETAILS <id>`, `APPROVE <id>`, `REJECT <id>`, `PAUSE`, `RESUME`, `QUESTIONS`, `ANSWER <qid> <answer>`.
`APPROVE ALL` is always rejected.

## 7. Configuration
Provide `.env.example` with placeholders:
- `PORT=4310`
- `HOST=127.0.0.1`
- `DATABASE_PATH=./data/controller.sqlite`
- `WAHA_BASE_URL=http://127.0.0.1:3000`
- `WAHA_API_KEY=replace_me`
- `WAHA_SESSION_NAME=default`
- `WAHA_WEBHOOK_SECRET=replace_me`
- `ADMIN_PHONE_NUMBERS=+91XXXXXXXXXX,+91YYYYYYYYYY`
- `NOTIFICATION_PHONE_NUMBERS=+91XXXXXXXXXX`
- `WELLFOUND_BASE_URL=http://127.0.0.1:...`
- `WELLFOUND_API_KEY=replace_me`
- `TIMEZONE=Asia/Kolkata`
- `DAILY_REPORT_TIME=20:30`
- `APPROVAL_TTL_MINUTES=30`
- `OUTBOUND_MAX_RETRIES=5`
- `ENABLE_LLM=false`

Never commit actual credentials or phone numbers.

## 8. Deployment
WAHA runs in Docker Compose with persistent session volume and API key. Controller runs locally initially. Use private Docker network/host-gateway correctly. SQLite is local. No public ingress required. Cloudflare Tunnel is optional for a future dashboard only; do not expose WAHA publicly.

## 9. Testing
Unit: phone normalization, allowlist, parser, gates, state transitions, Q&A, report, retries.
Integration: webhook auth, duplicate events, SQLite migration/recovery, mocked WAHA and Wellfound.
E2E: QR pair secondary number, PING, STATUS, test notification, unauthorized sender, synthetic approval with submit stub. Automated tests must never submit real applications.

## 10. Observability
Structured logs with request/event/message/application IDs; `/health`, `/ready`; CLI `status`, `doctor`, `db:backup`, `db:restore`. Redact secrets and mask numbers. Pin dependencies and maintain lockfile.
