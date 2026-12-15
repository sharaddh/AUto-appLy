# OpenCode Master Prompt — Build the complete WhatsApp Controller

Read every specification before coding:
- `docs/PRD.md`
- `docs/SRD.md`
- `docs/TRD.md`
- `docs/ARCHITECTURE.md`
- `docs/IMPLEMENTATION_PLAN.md`

Treat them as the product contract. Build a working, documented and tested local product, not a mock-only scaffold.

## Fixed stack and cost constraints
- WAHA Core, self-hosted via Docker Compose.
- Node.js + TypeScript strict mode.
- SQLite.
- Zod or equivalent schema validation.
- Structured logging.
- No paid APIs, hosted services, paid messaging providers, paid LLM or paid hosting in the core path.
- Deterministic commands by default. Optional local Ollama only as a later disabled feature.
- Pin an exact tested WAHA image version; never use `latest`.
- Verify current WAHA docs and version before implementation.

## Project boundaries
Existing projects:
- Wellfound: `D:\wellfound-auto-apply`
- LangGraph pipeline: `D:\apply`

Do not rewrite either. Do not modify `D:\apply`. Do not duplicate JD assessment, fit verdicts, candidate evidence, resume tailoring or job discovery. Wellfound remains source of truth for all application state and final submission.

Controller responsibilities: WhatsApp notifications, reports, inbound commands, admin authorization, candidate Q&A/provenance, per-application approval capture, and safe orchestration via a narrow Wellfound contract.

## Mandatory safety
1. Every submission requires explicit `APPROVE <applicationId>` from an allowlisted sender.
2. No bulk approval, `APPROVE ALL`, or inferred approval.
3. Revalidate current Wellfound state at approval time and again at final action boundary.
4. Never submit SKIP.
5. STRETCH must be labelled and require manual judgement.
6. Block stale JD hash, unknown/unverified resume, critical blockers, invalid session, already-submitted state or paused automation.
7. Never bypass CAPTCHA, login or platform security.
8. Never auto-reply to employers.
9. Never invent candidate experience or credentials; preserve answer provenance.
10. Never execute shell, SQL, JavaScript, arbitrary URL or code from WhatsApp.
11. Do not expose WAHA dashboard/API publicly.
12. Never commit `.env`, phone numbers, WAHA session, DB, logs or backups.
13. Automated tests must never submit a real application.

## Number model
Support one WAHA-linked automation sender and one or more owner/admin numbers and notification recipients. User has two WhatsApp numbers; do not assume their roles. Ask during setup which number is paired to WAHA and which numbers are admins/recipients. Use E.164 placeholders only.

## Step 1 — Audit first
Before coding:
- inspect this directory;
- inspect Node, Docker Desktop and Compose versions;
- verify current WAHA official setup, image, API security, webhook payloads, session states and QR flow;
- audit existing Wellfound interfaces read-only;
- identify exact event/read/action bridge;
- create `AUDIT_REPORT.md`.
Do not modify Wellfound or `D:\apply` in this phase. Do not guess ports, DB schemas, commands or undocumented APIs.

## Step 2 — Foundation
Create project docs, `.env.example`, `.gitignore`, Docker Compose, TypeScript source, migrations and scripts. Pin image/dependencies. Validate config at startup. Keep secrets out of logs.

## Step 3 — Implement by phases
Follow `docs/IMPLEMENTATION_PLAN.md`. Complete and test each phase before the next. Do not dump an unverified full implementation.

## Step 4 — Wellfound integration
Prefer versioned authenticated events, narrow read endpoint, and one-application action endpoint. If no API exists, propose the smallest local bridge and show exact files/changes before modifying Wellfound. Wait for user approval for cross-project changes. Never modify `D:\apply`.

## Step 5 — WhatsApp
Implement QR pairing, session health, send text, inbound webhook, webhook authentication, DM-only handling, allowlist, deduplication, queue/retry and reconnect state. Do not send bulk messages.

## Step 6 — Commands
Implement all commands in TRD. No AI required. Any future LLM may assist read-only natural language but may not directly perform privileged actions.

## Step 7 — Tests
Unit, integration, contract and E2E. Mock WAHA and Wellfound for automated tests. Stub final submit action. Prove no real application is submitted.

## Step 8 — Final delivery
Provide:
1. exact directory tree;
2. architecture and implemented features;
3. PowerShell setup commands;
4. Docker start/stop/restart and QR pairing;
5. required `.env` values (never ask user to paste secrets into chat);
6. how to configure both admin numbers;
7. test/lint/typecheck results;
8. SQLite and WAHA session backup/restore;
9. known limitations, unofficial WhatsApp risk and employer-reply observability;
10. exact list of anything not implemented.

## Required commands
`HELP`, `PING`, `STATUS`, `REPORT`, `TODAY`, `PENDING`, `JOBS [N]`, `DETAILS <id>`, `APPROVE <id>`, `REJECT <id>`, `PAUSE`, `RESUME`, `QUESTIONS`, `ANSWER <questionId> <answer>`.

## Required notifications
System connected/disconnected; job discovery summary; verdict summary; prepared/approval required; approved/submitted/blocked/failed; candidate question; employer reply/shortlist/interview only with verified Wellfound evidence; daily report.

## Final quality bar
If live QR pairing or Wellfound integration cannot be verified, label it pending and provide exact manual steps. Never claim live success based only on unit tests. Do not ask the user to reselect technologies already fixed here. Ask only for information genuinely unknown, especially the role of each WhatsApp number.
