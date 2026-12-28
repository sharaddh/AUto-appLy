# Wellfound controller bridge

The Wellfound dashboard starts a separate loopback HTTP listener on port 3143 when the bridge is enabled and its secret is present. The dashboard itself remains read-only. The HTTP adapter uses the job ID as the application ID.

## Configuration

1. Set a private random token in both `wellfound-auto-apply/.env` as `CONTROLLER_BRIDGE_TOKEN` and `whatsapp-controller/.env` as `WELLFOUND_API_KEY`. Keep the controller on 127.0.0.1. Set `WELLFOUND_MODE=http` and `WELLFOUND_BASE_URL=http://127.0.0.1:3143`. Configure the gateway secrets and allowed admin numbers in the controller environment.
2. On Linux with the rootless launcher, set `WAHA_SOCKET_RELAY=1` and `CONTROLLER_WEBHOOK_URL=http://relay:4310/webhooks/waha`. The Compose relay forwards webhook traffic to a private Unix socket. The controller checks webhook authentication before processing events.
3. Start the services and run `npm run waha:setup` in the controller directory. Pair the sender phone at http://127.0.0.1:3000/dashboard. A timed-out QR can be refreshed by rerunning setup. The example environment disables delivery. Check all admin and recipient numbers first. To enable messages, set `WHATSAPP_OUTBOUND_ENABLED=true` and restart the controller. With delivery disabled the service drops new notification requests and does not send queued messages. Run `npm run doctor` and check http://127.0.0.1:4310/ready.
4. Leave `application.autoSubmit` and `controllerBridge.approvalViaWhatsApp` false for ordinary testing. Dry runs never open an approval window. Real WhatsApp approvals require both switches true, assisted mode, an authenticated Wellfound browser, a current live or Ollama APPLY artifact and a verified résumé. Use `apply --limit 1` through the Node CLI for a single review.

## Review lifecycle

The application worker holds the filled page open for up to five minutes. It stores a unique review ID and emits an approval request through the SQLite outbox. An allowed administrator can reply with `APPROVE <job ID>` for one job. Rejection prevents approval. The worker closes an unanswered review on timeout.

The dashboard accepts an authenticated decision only for a fresh, active review. The original worker rechecks the stored job description, selected résumé, browser URL, form values, session and daily limit. The browser records an attempt before clicking. A confirmation must be detected before the controller reports success. Verify any uncertain result in Wellfound before attempting anything else. The bridge cannot reconstruct a closed browser session.

## Local API

All routes require a bearer token. POST bodies must be JSON up to 64 KiB.

| Route | Purpose |
| --- | --- |
| GET /api/v1/status | Check connectivity and counts |
| GET /api/v1/applications/:id | Read the current snapshot including review ID and blockers |
| POST /api/v1/applications/:id/submit | Claim a single review with the controller's audit key and inbound message ID |
| POST /api/v1/candidate-answers | Store a confirmed answer with provenance for review |

Answers are stored locally. They are never automatically inserted into sensitive form fields. Protect the SQLite databases and back up both the controller data and paired sessions privately.
