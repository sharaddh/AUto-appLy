# WhatsApp Controller — Specification Pack

A standalone, self-hosted WhatsApp command centre for the existing Wellfound Auto-Apply workflow.

## Included
- `docs/PRD.md` — product vision, scope, user journeys, notifications and reports.
- `docs/SRD.md` — functional/non-functional requirements, safety, state models and acceptance criteria.
- `docs/TRD.md` — technical stack, API contracts, data model, commands, deployment and testing.
- `docs/ARCHITECTURE.md` — system topology, message flows, approval flow and failure behavior.
- `docs/IMPLEMENTATION_PLAN.md` — phased build plan and definition of done.
- `docs/OPEN_CODE_MASTER_PROMPT.md` — paste this into OpenCode to build the product.

## Fixed decisions
- WhatsApp transport: self-hosted WAHA Core.
- Backend: Node.js + TypeScript.
- Database: SQLite.
- Runtime: user's Windows PC + Docker Desktop.
- No paid APIs, paid messaging provider, paid hosting, or paid LLM in the core path.
- One WhatsApp account is paired to WAHA as the automation sender; the user's other number(s) are administrator/notification recipients.
- The controller is separate from `D:\wellfound-auto-apply` and `D:\apply`.
- Wellfound remains the authority for fit verdicts, resume/document preparation, application state and final submission.
- Every application requires explicit per-application WhatsApp approval.
- Never submit SKIP, bypass CAPTCHA, invent candidate facts, or execute arbitrary commands from WhatsApp.

## Cost and risk
WAHA's current documentation describes its self-hosted Core distribution as free/open source with REST, webhooks, multiple sessions and a dashboard. It uses an unofficial WhatsApp Web integration, not the official Meta Cloud API. WhatsApp may restrict accounts or change its protocol. Prefer a dedicated/secondary number for the WAHA session. Do not use bulk or unsolicited messaging.

## Setup
1. Create `D:\whatsapp-controller`.
2. Extract this pack there.
3. Open that directory in OpenCode.
4. Paste `docs/OPEN_CODE_MASTER_PROMPT.md`.
5. Keep real application submission disabled until supervised live verification.
