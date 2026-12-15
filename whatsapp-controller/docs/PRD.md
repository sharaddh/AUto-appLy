# Product Requirements Document (PRD)
## WhatsApp Controller for Wellfound Auto-Apply
Version 1.0 — Build specification

## 1. Vision
A personal WhatsApp command centre that lets the user monitor and safely operate the existing Wellfound Auto-Apply workflow without sitting at the PC. It sends reports and actionable alerts, accepts approvals/rejections, captures candidate answers, and supports pause/resume/status commands.

## 2. Problem
The existing automation runs on a PC and may discover jobs, assess fit, prepare documents, require approval, and detect employer updates. The user needs remote visibility and a safe, auditable control channel.

## 3. Goals
1. WhatsApp notifications for meaningful workflow events.
2. Daily and on-demand application reports.
3. Explicit one-application approval/rejection.
4. Candidate-information Q&A with answer provenance.
5. Status, pending, details, pause/resume and report commands.
6. Employer reply/shortlist/interview alerts when the Wellfound app can actually verify them.
7. Support two owner numbers through an allowlist.
8. No paid APIs, paid hosting or paid LLM in the default setup.
9. Keep Wellfound and `D:\apply` independent.

## 4. Non-goals
- Replacing Wellfound or `D:\apply`.
- Reimplementing job discovery, fit assessment or resume tailoring.
- Bulk messaging recruiters or employers.
- Automatically replying to employers.
- Bypassing login, CAPTCHA, security or platform restrictions.
- Guaranteeing 24/7 operation while the PC is off.
- Guaranteeing reply/shortlist detection without an observable source.
- General-purpose remote shell or arbitrary code execution.

## 5. Roles and number model
- **WAHA sender:** one WhatsApp account linked to WAHA, preferably a secondary/dedicated number.
- **Owner/admin numbers:** one or both of the user's personal numbers, stored as E.164 allowlist entries.
- **Notification recipients:** configurable list, defaulting to admin numbers.
- Do not assume which number is which; setup must ask the user to assign roles.

## 6. Core user journeys

### A. Daily report
Wellfound events are persisted; controller aggregates actual records; scheduled report is sent; user can request `REPORT` or `TODAY`.

### B. Application approval
1. Wellfound prepares an application as `pending_manual`.
2. Controller receives application ID, company, role, URL, verdict, JD hash, resume source/verification, cover-letter status and blockers.
3. Controller validates gates and sends a review notification.
4. User replies `APPROVE <id>` or `REJECT <id>`.
5. On approval, controller re-fetches current Wellfound state and revalidates.
6. It asks Wellfound to submit exactly that application.
7. It records and reports the result.

One explicit approval per application. No bulk approvals. Casual text is not approval. Any changed/stale state blocks the action.

### C. Candidate question
Wellfound sends a question with unique ID and context. User replies `ANSWER <question-id> <answer>`. The answer is stored with source, timestamp and fact type, then returned to Wellfound. A bare YES must not become professional experience or years of experience.

### D. Employer update
If Wellfound can verify an employer reply, shortlist or interview signal, it sends an event. Controller notifies user with source evidence and confidence. It never replies to the employer automatically. Unverified signals must be labelled unverified.

### E. Pause/resume
`PAUSE` stops new workflow actions at the next safe checkpoint; read-only reports remain available. `RESUME` requires health checks.

## 7. P0 features
- WAHA QR/session pairing and health.
- Inbound webhook and outbound sender.
- Admin allowlist.
- Deterministic command parser.
- SQLite + migrations.
- Authenticated Wellfound event endpoint.
- Notifications for discovery, verdict, preparation, approval, submitted, blocked, failure and candidate question.
- Commands: `HELP`, `PING`, `STATUS`, `REPORT`, `TODAY`, `PENDING`, `JOBS [N]`, `DETAILS <id>`, `APPROVE <id>`, `REJECT <id>`, `PAUSE`, `RESUME`, `QUESTIONS`, `ANSWER <qid> <answer>`.
- Idempotency, audit logs, retry queue, tests and backup docs.

## 8. P1 features
- Employer reply/shortlist/interview alerts, conditional on verified Wellfound observability.
- Multiple admins/recipients.
- Scheduled daily report.
- Reconnect/health notifications.
- Local CLI diagnostics.

## 9. P2 features
- Optional local Ollama natural-language read-only query layer.
- Optional secure remote dashboard.
- Optional email adapter only if separately authorized.

## 10. Notifications
- system connected/disconnected;
- jobs discovered summary;
- APPLY/STRETCH/SKIP summary;
- application prepared and approval required;
- approved/submitted/blocked/failed receipt;
- candidate question;
- employer reply/shortlist/interview only with evidence;
- daily report.

Messages must show stable IDs and distinguish `prepared`, `pending approval`, `approved`, `submitted`, `blocked` and `failed`. Never claim submitted without Wellfound confirmation. Never offer approval for SKIP or unverified resume.

## 11. Daily report
Include date/timezone, discovered jobs, complete/incomplete JDs, verdict counts, prepared, pending approvals, approved, submitted, blocked/failed, employer updates, open questions, WAHA status and automation state. Counts come from persisted data, not guessed logs.

## 12. Success metrics
- 100% unauthorized commands rejected.
- 100% submissions have explicit approval audit records.
- Zero SKIP submissions.
- Zero stale-JD or unresolved-resume submissions.
- Duplicate messages/events never execute twice.
- Report totals reconcile with stored records.
- No paid service required for the local core path.

## 13. Risks
WAHA is free/self-hosted according to current docs but unofficial. Pairing may expire. PC, Docker, internet and app must be running. Employer reply detection depends on Wellfound's actual accessible UI/data. If unsupported, say so; do not simulate it.
