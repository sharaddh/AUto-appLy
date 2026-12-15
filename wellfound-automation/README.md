# Wellfound Automation — single-click launcher

One-click start / stop / status for the three-project stack. This directory only
*orchestrates processes* — it contains no application logic, merges no repositories,
and changes nothing inside the three projects.

| Project | Role | How it runs |
|---|---|---|
| `D:\wellfound-auto-apply` | Jobs + application state (source of truth), Playwright submit flow | Dashboard service on **3141** (`node src/index.js dashboard`) |
| `D:\apply` | LangGraph fit verdicts + resume/cover-letter generation | **Not a service.** CLI invoked by Wellfound per job (`python main.py --jd …`). Launcher only verifies Python ≥3.11 + `main.py` exist. |
| `D:\whatsapp-controller` | WhatsApp commands, notifications, human approval | Node service on **4310** (`node dist/index.js`) + WAHA via Docker Compose (**3000**) |

Wellfound bridge (**3143**) is **proposed but not implemented yet** — the launcher detects
`src/controllerBridge/server.js` + `config.json:controllerBridge.enabled` and starts it only
when both exist; until then it reports `skipped (not implemented)` and never invents the service.

## Usage (Windows 11)

Double-click, or from PowerShell:

```powershell
cd D:\wellfound-automation
.\START-WELLFOUND.bat            # or: powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1
.\STATUS-WELLFOUND.bat           # or: scripts\status-all.ps1
.\STOP-WELLFOUND.bat             # or: scripts\stop-all.ps1
powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1 -NoOpen   # don't auto-open dashboard browser
```

Startup order: validate (Node ≥24, Python ≥3.11, Docker daemon, project files, controller
`.env` key presence — values never printed) → WAHA `docker compose up` → wait `/ping` →
verify session (401 → one automatic `--force-recreate`; 404/STOPPED → `waha-setup`) →
Wellfound dashboard → bridge (if implemented+enabled) → WhatsApp Controller → health-verify
every service via its real endpoint → summary → open `http://127.0.0.1:3141` (unless `-NoOpen`).
Starting twice is safe: launcher-managed services are detected by PID record and skipped.

## Safety model

- **PID records** (`logs\pids\<service>.pid.json`) store pid + process start time + expected
  command-line fragment. Stop/status re-verify all three before touching anything.
- **Only launcher-started processes are ever stopped** (graceful close → `taskkill` → `taskkill /F` ladder).
  A manually started controller/dashboard is reported as `running (external)` and left alone.
- **Port conflicts** (unrelated listener) fail that service with a clear message; the foreign
  process is never killed. Status flags these plus orphaned matching processes.
- **Nothing is deleted:** stop uses `docker compose down` *without* `-v` — SQLite DBs, WAHA
  `sessions/` pairing, and backups always survive.
- **No secrets printed:** env validation reports only `ok/missing/placeholder`; logs are
  additionally filtered for secret-looking lines.
- Startup never submits applications, never approves jobs, never touches `D:\apply` code.
  Note: Node services receive a graceful-close window first, but Windows termination can
  bypass signal handlers — SQLite (WAL) recovers cleanly on next start; no data is deleted regardless.

## Logs & state

```
logs\launcher-<timestamp>.log        every launcher run (actions taken)
logs\wellfound-dashboard.out.log/.err.log
logs\wellfound-bridge.out.log/.err.log      (once bridge exists)
logs\whatsapp-controller.out.log/.err.log
logs\pids\<service>.pid.json          launcher PID records (identity-checked)
WAHA container logs:  docker compose -f D:\whatsapp-controller\docker-compose.yml logs waha
```

## Health endpoints used

WAHA `GET 127.0.0.1:3000/ping` + session probe (authenticated, status only) ·
Dashboard `GET 127.0.0.1:3141/api/stats` · Controller `GET 127.0.0.1:4310/health` ·
Bridge (future) `GET 127.0.0.1:3143/api/v1/status` with Bearer token.

## Troubleshooting

- **Docker unavailable** — start Docker Desktop, wait for healthy, re-run start. Other services still start.
- **Port conflict** — `status-all.ps1` names the occupying pid; stop that program yourself, then start again.
- **WAHA session `SCAN_QR_CODE`** — services are up; pair once in `http://127.0.0.1:3000/dashboard`.
- **WAHA 401** — launcher auto-recreates WAHA once (sessions preserved); if it persists, compare the
  controller `.env` `WAHA_API_KEY` with the container env (never print values) via
  `cd D:\whatsapp-controller; npm run cli -- waha-diagnose`.
- **Controller shows `running (external)`** — you started it manually (e.g. `npm start`).
  The launcher won’t duplicate or stop it. To hand control to the launcher: stop that window yourself, then run START.
- **Dashboard `FAILED` after a crash** — PID record shows the exit; just run START again (recovery).

## Files

```
START-WELLFOUND.bat  STOP-WELLFOUND.bat  STATUS-WELLFOUND.bat
scripts\start-all.ps1   scripts\stop-all.ps1   scripts\status-all.ps1   scripts\common.ps1
logs\                   (runtime; gitignored)
```

See `D:\whatsapp-controller\INTEGRATION_AUDIT.md` for the three-project architecture and contracts.

## Verified (test run 2026-12-11)

- **First start:** WAHA healthy/WORKING, dashboard started by launcher (health `/api/stats` OK),
  bridge skipped (not implemented), pre-existing manual controller reported `running (external)` untouched.
- **Second start (double-run):** no duplicates — same dashboard PID, exit 0.
- **Stop:** launcher dashboard stopped gracefully; external controller left running and healthy;
  WAHA `compose down` (no `-v`); both SQLite DBs and WAHA `sessions/` (1317 files) intact.
- **Occupied port:** dummy listener on 3141 → dashboard `failed: port occupied by pid …`, dummy
  process untouched, exit 1; after removing dummy, clean restart succeeded.
- **Failed dependency:** Docker removed from PATH → WAHA `failed` with clear message, other services
  unaffected, exit 1; restored PATH → healthy again.
- **Crash recovery:** killed launcher dashboard → status `FAILED` (exit 1) → start recovered with a new PID.
- **Restart survival:** WAHA pairing (`WORKING`, account present), session file count, and DB sizes
  identical across a full stop/start cycle.
- **BAT wrappers:** `STATUS-WELLFOUND.bat` smoke-tested (exit 0).
