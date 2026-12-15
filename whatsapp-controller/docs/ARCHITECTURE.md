# Architecture

## Logical topology
```text
Existing Wellfound app (discovery, D:\apply, preparation)
          | authenticated versioned events
          v
+-------------------- WhatsApp Controller --------------------+
| Event API -> Event processor -> SQLite / queues              |
|                         |                                    |
|                         v                                    |
|                  Notification service -> WAHA REST           |
|                                                              |
| WAHA webhook -> auth -> command parser -> authorization      |
|                                      |                       |
|                         reports / approval / questions       |
|                                      |                       |
|                              Wellfound adapter               |
+--------------------------------------------------------------+
                                   |
                                   v
                         Existing Wellfound app

WAHA Docker session <---- REST + webhooks ----> Controller
```

## Local deployment
Windows 11 PC:
- Docker Desktop: WAHA container + persistent session volume.
- Node.js process: controller API, command processing, approval policy, notification queue.
- SQLite: local data directory.
- Existing Wellfound project: separate; emits events and exposes narrow read/action bridge after audit.

## Outbound flow
Trusted event -> validate -> persist -> update state -> render template -> enqueue -> WAHA REST -> persist delivery result. Retry transient errors with bounded exponential backoff.

## Inbound flow
WhatsApp DM -> WAHA webhook -> validate secret/schema -> normalize sender/message ID -> deduplicate -> allowlist -> parse known command -> policy check -> execute narrow handler -> audit -> send response.

## Approval flow
Prepared application -> controller fetches current Wellfound state -> validates verdict/JD hash/resume/blockers/status -> WhatsApp asks `APPROVE <id>` -> admin authorization -> re-fetch/revalidate -> Wellfound revalidates at final action -> submit exactly one -> persist receipt -> notify.

## Trust boundaries
- Sender untrusted until allowlisted.
- Webhook untrusted until authenticated and schema-validated.
- Wellfound events untrusted until authenticated and validated.
- Application ID/commands are untrusted input.
- Wellfound is authority for current status and final submit.
- Controller's local DB alone never authorizes a submission.

## Failure handling
- WAHA offline: queue notifications and retry.
- Logged out: require QR re-pair.
- Duplicate webhook: acknowledge without re-execution.
- Wellfound unavailable/stale: block approval.
- DB unavailable: fail closed.
- Unknown resume/SKIP: block.
- PC off: no operation until restart.
- Employer status not observable: mark feature unsupported, do not simulate.

## Remote access
No Cloudflare Tunnel is needed for core WhatsApp commands. WAHA already receives WhatsApp messages and posts to the local controller. A tunnel is optional for a future dashboard only and must be secured.
