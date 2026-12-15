# WhatsApp Controller

A standalone, self-hosted WhatsApp command centre for the existing Wellfound Auto-Apply
workflow (`D:\wellfound-auto-apply`). Monitor and safely operate your job automation from
WhatsApp — without sitting at the PC, and without any paid service.

- **Transport:** self-hosted [WAHA Core](https://waha.devlike.pro/) in Docker (pinned image, localhost only)
- **Backend:** Node.js 24 + TypeScript (strict), Fastify, SQLite (built-in `node:sqlite`, WAL)
- **Cost:** €0 core path — no paid APIs, hosting, messaging provider, or LLM
- **Authority:** Wellfound stays the source of truth for fit verdicts, documents and final submission.
  Every application needs your explicit per-application `APPROVE <id>` on WhatsApp first.

> Spec pack: [`docs/PRD.md`](docs/PRD.md), [`docs/SRD.md`](docs/SRD.md), [`docs/TRD.md`](docs/TRD.md),
> [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md).
> Audit evidence: [`AUDIT_REPORT.md`](AUDIT_REPORT.md). Wellfound submit bridge (approval-gated):
> [`docs/WELLFOUND_BRIDGE.md`](docs/WELLFOUND_BRIDGE.md).

## Quickstart (PowerShell, Windows)

```powershell
cd D:\whatsapp-controller
# 1) Interactive setup: asks which number is paired to WAHA vs your admin number(s),
#    generates all secrets locally into .env (never printed), installs + builds.
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1

# 2) Start WAHA (Docker Desktop must be running)
docker compose up -d

# 3) Create the WAHA session with our webhook + start it
npm run waha:setup

# 4) Pair WhatsApp: open http://127.0.0.1:3000/dashboard  (user: waha,
#    password: WAHA_DASHBOARD_PASSWORD from .env) and scan the QR code with
#    the WAHA SENDER number (prefer a dedicated/secondary number).

# 5) Start the controller (later: scripts\start.ps1 does steps 2+5 together)
npm start

# 6) Verify, then from your ADMIN number WhatsApp the WAHA sender number:  PING
npm run doctor
```

Non-interactive setup is also supported (`-AdminNumbers`, `-WahaSenderNumber`,
`-NotificationNumbers`, `-Force`) — see `scripts\setup.ps1` header.

## Number roles (you assign them — nothing is assumed)

| Role | Meaning | Config |
|---|---|---|
| **WAHA sender** | The one WhatsApp account paired to WAHA via QR. Sends/receives all controller messages. Prefer a dedicated/secondary number. | Paired in WAHA dashboard; optionally recorded as `WAHA_SENDER_PHONE_E164` (informational, never auto-allowlisted) |
| **Admins** | Your number(s) allowed to send commands. The controller rejects everyone else silently. | `ADMIN_PHONE_NUMBERS` (E.164, comma-separated) |
| **Recipients** | Numbers receiving notifications. Defaults to admins. | `NOTIFICATION_PHONE_NUMBERS` |

## WhatsApp commands

`HELP` · `PING` · `STATUS` · `REPORT [YYYY-MM-DD]` · `TODAY` · `PENDING` · `JOBS [N]` ·
`DETAILS <id>` · `APPROVE <id>` · `REJECT <id>` · `PAUSE` · `RESUME` · `QUESTIONS` ·
`ANSWER <question-id> <answer>`

`APPROVE ALL` is always rejected. One approval = one application, revalidated against current
Wellfound state (status, verdict, JD hash, verified resume, blockers, expiry, pause state)
before anything is submitted. `PAUSE` blocks submissions; reports keep working.

Notifications: WAHA connected/disconnected, jobs discovered, verdicts, prepared/approval-required
(with STRETCH labelled; SKIP never offered), submitted/blocked/failed receipts, candidate questions,
employer reply/shortlist/interview **only with verified evidence** (otherwise labelled
`unverified_signal`), and a scheduled daily report (`DAILY_REPORT_TIME`, default 20:30 Asia/Kolkata).

## How it fits together

```
Wellfound (existing app)                WhatsApp Controller (this project)          WAHA (Docker, pinned)
  discovery/fit/prep/submit  ──events──►  Event API ─► SQLite ─► notifications ──REST──►  WAHA session
  dashboard read API (GET)   ◄──reads──   approvals/Q&A/commands/reports                │ QR paired sender
  bridge submit (proposed)   ◄──action─   allowlist, gates, audit, queue               └──webhook (HMAC)──► commands
```

Wellfound integration modes (`WELLFOUND_MODE`):

- `dashboard` **(default, works today)** — read-only revalidation via Wellfound's existing
  localhost dashboard API. `APPROVE` audits + revalidates, then honestly reports
  "submit bridge not configured" until the bridge in `docs/WELLFOUND_BRIDGE.md` is approved/built.
- `http` — versioned bridge API (`GET /api/v1/applications/:id`, `POST …/submit`,
  `POST /api/v1/candidate-answers`). Controller side is complete and contract-tested.
- `stub` — in-memory synthetic Wellfound for tests/offline demo. **Never submits real applications.**

Phase 1 events (implemented): when Wellfound’s `controllerBridge` is enabled, it emits
`job.assessed` events (verdict/fit score/JD hash/resume verification — SKIP and blocked/failed
represented accurately) via a durable outbox to `POST /api/v1/events/wellfound`, so discovery→
assessment outcomes appear here as WhatsApp notifications and in reports without manual polling.
See `D:\wellfound-auto-apply\docs\controller-bridge.md` to enable; submission actions remain disabled
until the Phase 3 bridge.

## Configuration

Copy `.env.example` → `.env` (or run `scripts\setup.ps1`). All keys are documented in
`.env.example`. Highlights: `PORT=4310` (controller), `WAHA_BASE_URL`, `WAHA_API_KEY`,
`WAHA_WEBHOOK_SECRET`, `ADMIN_PHONE_NUMBERS`, `WELLFOUND_MODE/BASE_URL/API_KEY`, `TIMEZONE`,
`DAILY_REPORT_TIME`, `APPROVAL_TTL_MINUTES`. **Never commit `.env`** (gitignored).

> ⚠️ The shared `.env` also feeds the WAHA container. WAHA adopts `PORT` in preference to
> `WHATSAPP_API_PORT` — `docker-compose.yml` therefore overrides `PORT=3000` for WAHA explicitly
> (verified live). Don't remove those overrides.

## Day-to-day operations (PowerShell)

```powershell
docker compose up -d              # start WAHA        docker compose down   # stop WAHA (sessions kept)
npm start                         # controller (after npm run build; scripts\start.ps1 does both)
npm run doctor                    # environment/config/connectivity checks
npm run cli -- status             # counts + WAHA/Wellfound reachability
npm run cli -- db:backup          # -> backups\controller-<timestamp>.sqlite (also copy ./sessions!)
# restore (stop controller first):
npm run cli -- db:restore backups\controller-<timestamp>.sqlite --force
npm run waha:setup                # (re)create/update WAHA session webhook + start
npm run cli -- waha-send-test +919876543210   # one explicit test message via WAHA
```

Backups: the SQLite file alone is **not** sufficient — also copy the `./sessions` directory
(WAHA pairing). Both are gitignored. Restore swaps the DB file; re-run `waha:setup` after
changing secrets.

## Development / verification

```powershell
npm ci                 # or npm install
npm run typecheck      # tsc --noEmit (strict)
npm run lint           # eslint
npm test               # vitest — 60 tests, WAHA+Wellfound stubbed, ZERO real submissions
npm run build          # -> dist/
npm run dev            # tsx watch (dev server)
```

Endpoints: `GET /health`, `GET /ready`, `GET /api/v1/status` (Bearer),
`POST /api/v1/events/wellfound` (Bearer, versioned, idempotent), `POST /webhooks/waha` (HMAC-SHA512).

## Troubleshooting

- **`docker compose ps` unhealthy / `doctor` WAHA unreachable** — Docker Desktop isn't running.
  Start it, wait for the whale 🐳, then `docker compose up -d` and `npm run waha:setup`.
- **WAHA returns 401 / `waha:setup` says API key rejected** — the `.env` `WAHA_API_KEY` doesn't match
  the key the running WAHA container started with (classic cause: re-running `setup.ps1`/editing
  `.env` while WAHA was already up). WAHA expects header `X-Api-Key: <plain WAHA_API_KEY>`; the
  **dashboard password is a different credential and is never the API key**. Diagnose safely
  (fingerprints only, no secrets printed): `npm run cli -- waha-diagnose`, then sync the container:
  `docker compose up -d --force-recreate waha` followed by `npm run waha:setup`. `scripts\start.ps1`
  already force-recreates for exactly this reason (sessions volume/pairing is preserved).
- **Session stuck at `SCAN_QR_CODE`** — normal before pairing: dashboard → scan QR with the
  WAHA sender number. If it later shows `FAILED`, restart the session in WAHA or re-run `waha:setup`.
- **Commands get no reply (but you are an admin)** — WhatsApp may send the sender as a **LID**
  (`…@lid`) instead of a phone number. The controller resolves it authoritatively via WAHA's
  Lids API (`GET /api/{session}/lids/{lid}` → `pn`, Contacts API fallback, DB-cached thereafter)
  and only then checks the admin allowlist. Resolution needs the NOWEB store enabled with
  `fullSync` — `npm run waha:setup` sets this; after first enabling, sync can take ~1–2 minutes
  and mappings also improve as new messages arrive. Check `npm run cli -- waha-diagnose`
  (LIDs API line + known-mapping count). If a LID stays unresolved (sender not a known contact /
  sync incomplete), the message is rejected safely with a masked-LID diagnostic in the log —
  never trust a number typed in the message body. Adding the admin number to the WAHA sender's
  contacts helps WAHA learn the mapping.
- **`doctor` flags placeholder secrets** — you copied `.env.example` without generating secrets.
  Re-run `scripts\setup.ps1 -Force`.
- **Wellfound (dashboard) unreachable** — only affects read revalidation. Start Wellfound's
  dashboard (`node src/index.js dashboard` in `D:\wellfound-auto-apply`, port 3141) or use
  `WELLFOUND_MODE=stub` for offline demo.
- **Approval says "bridge not configured"** — expected in `dashboard` mode. See
  `docs/WELLFOUND_BRIDGE.md` for the approval-gated Wellfound changes that enable real submission.

## Security & safety (minimums enforced in code)

- Localhost-only everywhere (controller `127.0.0.1:4310`, WAHA `127.0.0.1:3000`); never expose WAHA publicly.
- Webhook HMAC-SHA512 + shared-secret header; Wellfound API Bearer token; constant-time compares.
- Admin allowlist (E.164) — unauthorized senders get no action and no reply; all attempts audited.
- Per-application approval only; gates re-run at approval time (and again inside Wellfound's bridge);
  SKIP/stale-JD/unverified-resume/blockers/paused/expired always block. Duplicate messages/events/approvals execute once.
- No shell/SQL/eval/URL execution from WhatsApp; deterministic parser only. No auto-reply to employers.
- Candidate answers keep provenance; a bare "Yes" never becomes claimed experience.
- Secrets/phones redacted in logs; `.env`, DB, sessions, backups gitignored.

## Known limitations (honest list)

1. **Live QR pairing + two-way WhatsApp exchange are pending your phone** — WAHA boot, pinned image,
   session creation and webhook config are verified live; scanning the QR needs the WAHA sender number.
2. **Real submission needs the Wellfound bridge** (`docs/WELLFOUND_BRIDGE.md`, your approval required).
   Until then approvals fail closed after audit — by design, not by omission.
3. **Employer reply/shortlist/interview alerts** fire only when Wellfound provides verified evidence;
   Wellfound currently has no verified inbox signal, so this stays honestly `unverified_signal`/absent.
4. WAHA is an **unofficial** WhatsApp Web integration — WhatsApp may restrict accounts or change protocol.
   Prefer a dedicated/secondary number; never bulk-message. PC + Docker + controller must be on (no 24/7 guarantee).
5. Optional local Ollama natural-language layer is a disabled-by-default P2 idea (`ENABLE_LLM` must stay `false` in this build).

## Project tree

```
whatsapp-controller/
  docker-compose.yml        WAHA Core (pinned image@digest, localhost-only)
  .env.example              config template (placeholders only)
  scripts/setup.ps1         guided setup (roles + secrets + install + build)
  scripts/start.ps1         start WAHA + controller
  src/
    index.ts  cli.ts        server entry (workers, daily report) / CLI (status, doctor, db:*, waha-*)
    config.ts logger.ts env.ts
    api/server.ts           Fastify: /health /ready /api/v1/* /webhooks/waha
    adapters/               waha.ts (REST+webhook normalize), wellfound.ts (stub/http/dashboard)
    db/store.ts             SQLite schema+migrations, queues, audit (node:sqlite, WAL)
    domain/                 phone, time, schemas, commands, gates, templates, report
    services/               notification, event, command, approval, question
    util/crypto.ts          HMAC-SHA512, constant-time compare
  tests/                    60 tests (parser, gates, approvals, Q&A, webhooks, adapters, reports, queues)
  docs/                     spec pack + WELLFOUND_BRIDGE.md proposal
  data/ sessions/ backups/  runtime state (gitignored)
```
