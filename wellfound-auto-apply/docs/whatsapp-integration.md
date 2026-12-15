# WhatsApp Web integration (no Meta Cloud API)

Status: implemented as a modular, mock-testable integration. Live WhatsApp Web
behavior is **not verified** in this environment (requires a manual QR scan with
a real account/session). Do not assume the DOM automation works unchanged on
WhatsApp Web — selectors change frequently.

## Modules

- `src/whatsapp/knowledgeBase.js` — persistent knowledge + pending questions.
  - `normalizeQuestion()` / `questionIdFor()` — stable SHA-256 question IDs from normalized text.
  - `KnowledgeBase` — JSON persistence at `config.whatsapp.knowledgePath`
    (`data/whatsapp-knowledge.json`): entries learned from operator/candidate
    replies, pending questions awaiting an answer, hit counts. No candidate
    facts are seeded or invented; answers exist only once learned via the API.
- `src/whatsapp/client.js`
  - `MockWhatsAppClient` — offline/mock mode; records sends; can fail the next
    N sends to exercise retry/recovery. Default (`config.whatsapp.mode: "mock"`).
  - `PlaywrightWhatsAppClient` — WhatsApp Web via the existing persistent
    Playwright profile pattern (`launchBrowser`/`newPage` in
    `src/browser/browser.js`), separate profile at
    `config.whatsapp.userDataDir` (`profiles/whatsapp`). Manual QR login only;
    `waitForLogin()` polls for the chat UI. Message send/poll are best-effort
    DOM automation (`pollInbound`, composer locators) and must be re-verified
    against the live WhatsApp Web DOM before reliance.
- `src/whatsapp/service.js` — `WhatsAppService`:
  - `handleInbound({from, text})` → `answered` (learned answer sent with retry),
    `pending` (stored for human/API reply), or `send_failed` (stored pending).
  - `learnAndReply({questionId|question, answer, from})` → learns the answer,
    clears the pending question, and sends it (with retry) when a recipient is known.
  - `sendWithRetry()` — up to `config.whatsapp.maxRetries` attempts.
- `src/whatsapp/server.js` — local authenticated HTTP API on
  `config.whatsapp.port` (default 3142, loopback only).

## Authentication

- Token is read from the env var named by `config.whatsapp.apiTokenEnv`
  (default `WHATSAPP_API_TOKEN`) or passed explicitly to `startWhatsAppServer`.
- Every route except `GET /health` requires header `x-whatsapp-token: <token>`.
- If no token is configured, all non-health routes fail closed with 401.

## API (for D:\apply / operators)

- `GET /health` → `{ ok, mode, authenticated }`
- `POST /api/whatsapp/questions` `{ from, text }` →
  `{ status: answered|pending|send_failed, questionId, answer?, attempts }`
- `GET /api/whatsapp/pending` → `{ pending: [...] }`
- `POST /api/whatsapp/reply` `{ questionId?, question?, answer, from? }` →
  learns + optionally sends; `{ status: learned|learned_send_failed, questionId }`
- `GET /api/whatsapp/knowledge` → `{ entries: [...] }`

## Run

```powershell
$env:WHATSAPP_API_TOKEN = "<local-token>"
node src/index.js whatsapp   # mock mode by default; set config.whatsapp.mode="web" for WhatsApp Web (manual QR)
```

## Remaining implementation / verification work

1. Manual live test: scan QR in headed browser, confirm `waitForLogin`,
   conversation opening, composer send, and inbound extraction against the
   current WhatsApp Web DOM; adjust selectors in `client.js` as needed.
2. Inbound polling is pull-based/best-effort; a production monitor loop
   (interval + dedupe of already-handled DOM nodes) is not yet wired into the
   CLI — `pollInbound(handler)` exists for that caller to drive.
3. No message-rate limiting / opt-out handling beyond retry counts; add before
   any real outbound use.
4. Knowledge answers are only what an operator/D:\apply supplies via
   `/api/whatsapp/reply`; there is intentionally no auto-generated candidate
   facts. Seeding from `data/candidate-profile.json` (e.g. location/remote
   preference) should be an explicit, reviewed step if desired.
