import { z } from 'zod';
import { isLidJid, maskLid, normalizePhone, toChatId } from '../domain/phone.js';
import type { Logger } from '../logger.js';
import { sha256Hex } from '../util/crypto.js';

export type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type WahaSessionInfo = {
  name: string;
  status: string;
  reachable: boolean;
  meId?: string | null;
  /** HTTP status from WAHA when the probe got an HTTP response. */
  httpStatus?: number;
  /** True when WAHA rejected the API key (401/403) — distinct from network failure. */
  authFailed?: boolean;
  /** True when no HTTP response was received at all (DNS/refused/timeout). */
  networkError?: boolean;
};

/** Safe WAHA connectivity/auth classification for diagnostics. Never carries secret values. */
export type WahaAuthProbe = {
  baseUrl: string;
  apiKeyFingerprint: string;
  apiKeyLength: number;
  pingOk: boolean;
  sessionHttpStatus: number | null;
  sessionStatus: string | null;
  classification: 'ok' | 'auth_failed' | 'network_error' | 'session_not_found' | 'http_error';
  detail: string;
  /** Lids API reachability (NOWEB needs the session store enabled). Null when not probed. */
  lidsHttpStatus?: number | null;
  lidsCount?: number | null;
};

export function isAuthHttpStatus(status: number | null | undefined): boolean {
  return status === 401 || status === 403;
}

/** Pure classification used by probeAuth + CLI diagnostics (unit-tested). */
export function classifyWahaProbe(pingOk: boolean, sessionHttpStatus: number | null): WahaAuthProbe['classification'] {
  if (!pingOk) return 'network_error';
  if (isAuthHttpStatus(sessionHttpStatus)) return 'auth_failed';
  if (sessionHttpStatus === 404) return 'session_not_found';
  if (sessionHttpStatus === 200) return 'ok';
  return 'http_error';
}

export type NormalizedInbound = {
  providerMessageId: string;
  senderRaw: string | null;
  senderE164: string | null;
  chatId: string | null;
  text: string;
  hasMedia: boolean;
  fromMe: boolean;
  receivedAt: string;
  session: string | null;
};

export class WahaError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'WahaError';
  }
}

/**
 * WAHA rejected our API key (HTTP 401/403). This is an AUTHENTICATION mismatch,
 * not a network outage — the message says how to fix it without printing secrets.
 * Pinned WAHA (2026.11.1) expects: header `X-Api-Key: <WAHA_API_KEY plain value>`
 * where the container env WAHA_API_KEY is the plain key (or `sha512:<hash>` form
 * on the WAHA side, in which case clients still send the plain key).
 * The dashboard password is a separate credential and is NOT the API key.
 */
export class WahaAuthError extends WahaError {
  constructor(status = 401) {
    super(
      `WAHA rejected the configured API key (HTTP ${status}). ` +
        'Fix: WAHA_API_KEY in .env must exactly match the WAHA container WAHA_API_KEY. ' +
        'If secrets were regenerated (scripts/setup.ps1) while WAHA was running, recreate WAHA so it re-reads .env: ' +
        'docker compose up -d --force-recreate waha — then re-run: npm run waha:setup. ' +
        'Diagnose safely (no secrets printed): npm run cli -- waha-diagnose',
      status,
    );
    this.name = 'WahaAuthError';
  }
}

export interface WahaClient {
  /** Best-effort session probe. Never throws. Distinguishes auth failure from network failure. */
  getSession(): Promise<WahaSessionInfo>;
  /** Safe connectivity/auth diagnostic. Never throws, never exposes the API key value. */
  probeAuth(): Promise<WahaAuthProbe>;
  /**
   * Resolve a WhatsApp LID ("…@lid") to a phone number using WAHA's authoritative
   * Lids API (falling back to the Contacts API). Returns null when WAHA has no
   * mapping. Throws WahaAuthError on 401/403; other failures return null.
   * The result is WAHA-asserted identity data — never derived from message body.
   */
  resolveLidToPhone(lidJid: string): Promise<ResolvedPhone | null>;
  /** Create or update the configured session with our webhook + start it. */
  ensureSession(webhookUrl: string, webhookSecret: string): Promise<WahaSessionInfo>;
  /** Send one text message. Returns provider message id when WAHA returns one. */
  sendText(e164: string, text: string): Promise<{ providerMessageId: string | null }>;
}

const SendTextResponse = z.object({ id: z.string().nullish(), messageId: z.string().nullish() }).passthrough();
const SessionResponse = z
  .object({
    name: z.string().nullish(),
    status: z.string().nullish(),
    me: z.object({ id: z.string().nullish() }).passthrough().nullish(),
  })
  .passthrough();

export class HttpWahaClient implements WahaClient {
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private sessionName: string,
    private fetchFn: FetchFn = fetch,
    private timeoutMs = 10_000,
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { Accept: 'application/json', ...extra };
    if (this.apiKey) h['X-Api-Key'] = this.apiKey;
    return h;
  }

  private async request(pathname: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchFn(`${this.baseUrl}${pathname}`, {
        ...init,
        signal: controller.signal,
        headers: this.headers(init.headers as Record<string, string> | undefined),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async getSession(): Promise<WahaSessionInfo> {
    try {
      const res = await this.request(`/api/sessions/${encodeURIComponent(this.sessionName)}`);
      if (res.status === 404) {
        // Authenticated (WAHA answered), session simply does not exist yet.
        return { name: this.sessionName, status: 'NOT_FOUND', reachable: true, httpStatus: 404 };
      }
      if (isAuthHttpStatus(res.status)) {
        return { name: this.sessionName, status: 'UNAUTHORIZED', reachable: false, httpStatus: res.status, authFailed: true };
      }
      if (!res.ok) {
        return { name: this.sessionName, status: `HTTP_${res.status}`, reachable: false, httpStatus: res.status };
      }
      const parsed = SessionResponse.parse(await res.json());
      return {
        name: parsed.name ?? this.sessionName,
        status: parsed.status ?? 'UNKNOWN',
        reachable: true,
        httpStatus: res.status,
        meId: parsed.me?.id ?? null,
      };
    } catch {
      return { name: this.sessionName, status: 'UNREACHABLE', reachable: false, networkError: true };
    }
  }

  async probeAuth(): Promise<WahaAuthProbe> {
    const fingerprint = this.apiKey ? sha256Hex(this.apiKey).slice(0, 8) : '(empty)';
    let pingOk = false;
    try {
      const res = await this.request('/ping');
      pingOk = res.ok;
    } catch {
      pingOk = false;
    }
    let sessionHttpStatus: number | null = null;
    let sessionStatus: string | null = null;
    if (pingOk) {
      try {
        const res = await this.request(`/api/sessions/${encodeURIComponent(this.sessionName)}`);
        sessionHttpStatus = res.status;
        if (res.ok) {
          const parsed = SessionResponse.safeParse(await res.json().catch(() => ({})));
          sessionStatus = parsed.success ? (parsed.data.status ?? null) : null;
        }
      } catch {
        sessionHttpStatus = null;
      }
    }
    // Lids API health (NOWEB requires the session store; 400 = store not enabled).
    let lidsHttpStatus: number | null = null;
    let lidsCount: number | null = null;
    if (pingOk && sessionHttpStatus === 200) {
      try {
        const res = await this.request(`/api/${encodeURIComponent(this.sessionName)}/lids/count`);
        lidsHttpStatus = res.status;
        if (res.ok) {
          const parsed = z.object({ count: z.number() }).safeParse(await res.json().catch(() => ({})));
          lidsCount = parsed.success ? parsed.data.count : null;
        }
      } catch {
        lidsHttpStatus = null;
      }
    }
    const classification = classifyWahaProbe(pingOk, sessionHttpStatus);
    const details: Record<WahaAuthProbe['classification'], string> = {
      ok: `WAHA reachable and API key accepted; session "${this.sessionName}" status: ${sessionStatus ?? 'unknown'}.`,
      auth_failed: `WAHA reachable but rejected the API key (HTTP ${sessionHttpStatus}). .env WAHA_API_KEY does not match the WAHA container. Recreate WAHA after regenerating secrets: docker compose up -d --force-recreate waha`,
      network_error: `No HTTP response from WAHA at ${this.baseUrl}. Is Docker Desktop running and the waha service up (docker compose up -d)? Note WAHA takes ~20-60s to start listening after boot.`,
      session_not_found: `WAHA reachable and API key accepted, but session "${this.sessionName}" does not exist yet. Run: npm run waha:setup`,
      http_error: `WAHA answered with unexpected HTTP ${sessionHttpStatus ?? 'none'} for the session probe. Check: docker compose logs waha`,
    };
    return {
      baseUrl: this.baseUrl,
      apiKeyFingerprint: fingerprint,
      apiKeyLength: this.apiKey.length,
      pingOk,
      sessionHttpStatus,
      sessionStatus,
      classification,
      detail: details[classification],
      lidsHttpStatus,
      lidsCount,
    };
  }

  async resolveLidToPhone(lidJid: string): Promise<ResolvedPhone | null> {
    const digits = lidJid.replace(/@lid$/i, '').replace(/\D/g, '');
    if (!digits || digits.length < 7) return null;
    const lid = `${digits}@lid`;

    // 1) Authoritative Lids API: GET /api/{session}/lids/{lid} -> { lid, pn }
    try {
      const res = await this.request(`/api/${encodeURIComponent(this.sessionName)}/lids/${encodeURIComponent(lid)}`);
      if (isAuthHttpStatus(res.status)) throw new WahaAuthError(res.status);
      if (res.ok) {
        const parsed = z.object({ pn: z.string().nullish() }).passthrough().safeParse(await res.json().catch(() => ({})));
        const e164 = parsed.success ? normalizePhone(parsed.data.pn ?? null) : null;
        if (e164) return { e164, source: 'waha_lids_api' };
      }
      // pn null / 400 (store disabled) / 404: fall through to Contacts API.
    } catch (err) {
      if (err instanceof WahaAuthError) throw err;
      // network/other: fall through
    }

    // 2) Contacts API: GET /api/contacts?contactId={lid}&session={session}
    try {
      const res = await this.request(
        `/api/contacts?contactId=${encodeURIComponent(lid)}&session=${encodeURIComponent(this.sessionName)}`,
      );
      if (isAuthHttpStatus(res.status)) throw new WahaAuthError(res.status);
      if (res.ok) {
        const parsed = z
          .object({ id: z.string().nullish(), number: z.string().nullish(), pn: z.string().nullish() })
          .passthrough()
          .safeParse(await res.json().catch(() => ({})));
        if (parsed.success) {
          for (const candidate of [parsed.data.pn, parsed.data.id, parsed.data.number]) {
            const e164 = normalizePhone(candidate ?? null);
            if (e164) return { e164, source: 'waha_contacts_api' };
          }
        }
      }
    } catch (err) {
      if (err instanceof WahaAuthError) throw err;
    }
    return null;
  }

  async ensureSession(webhookUrl: string, webhookSecret: string): Promise<WahaSessionInfo> {
    const webhook = {
      url: webhookUrl,
      events: ['message', 'session.status'],
      retries: { policy: 'exponential', delaySeconds: 2, attempts: 5 },
      ...(webhookSecret
        ? { hmac: { key: webhookSecret }, customHeaders: [{ name: 'X-Webhook-Secret', value: webhookSecret }] }
        : {}),
    };
    // NOWEB requires the store enabled (with fullSync) for the Lids/Contacts APIs
    // used to resolve @lid senders; WAHA returns HTTP 400 without it. Other
    // engines ignore the noweb block. Verified live on pinned 2026.11.1.
    const sessionConfig = {
      webhooks: [webhook],
      noweb: { store: { enabled: true, fullSync: true } },
    };
    const existing = await this.getSession();
    if (existing.authFailed) {
      throw new WahaAuthError(existing.httpStatus ?? 401);
    }
    if (existing.status === 'NOT_FOUND') {
      const res = await this.request('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: this.sessionName, config: sessionConfig }),
      });
      if (isAuthHttpStatus(res.status)) throw new WahaAuthError(res.status);
      if (!res.ok && res.status !== 409) {
        throw new WahaError(`WAHA session create failed: HTTP ${res.status} ${await res.text().catch(() => '')}`.trim(), res.status);
      }
    } else if (existing.reachable) {
      // Update config so the webhook points at this controller (restart is WAHA-side).
      const res = await this.request(`/api/sessions/${encodeURIComponent(this.sessionName)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: this.sessionName, config: sessionConfig }),
      });
      if (isAuthHttpStatus(res.status)) throw new WahaAuthError(res.status);
      if (!res.ok) {
        throw new WahaError(`WAHA session update failed: HTTP ${res.status} ${await res.text().catch(() => '')}`.trim(), res.status);
      }
    } else if (existing.networkError) {
      throw new WahaError('WAHA is unreachable (no HTTP response); is Docker Desktop running and the waha service up (docker compose up -d)? WAHA also needs ~20-60s to start listening after boot.');
    } else {
      throw new WahaError(`WAHA session probe failed with HTTP ${existing.httpStatus ?? 'unknown'}; check: docker compose logs waha`, existing.httpStatus);
    }
    const startRes = await this.request(`/api/sessions/${encodeURIComponent(this.sessionName)}/start`, { method: 'POST' });
    if (isAuthHttpStatus(startRes.status)) throw new WahaAuthError(startRes.status);
    if (!startRes.ok) {
      throw new WahaError(`WAHA session start failed: HTTP ${startRes.status}`, startRes.status);
    }
    return this.getSession();
  }

  async sendText(e164: string, text: string): Promise<{ providerMessageId: string | null }> {
    const res = await this.request('/api/sendText', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId: toChatId(e164), text, session: this.sessionName }),
    });
    if (isAuthHttpStatus(res.status)) throw new WahaAuthError(res.status);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new WahaError(`WAHA sendText failed: HTTP ${res.status} ${body.slice(0, 200)}`.trim(), res.status);
    }
    const parsed = SendTextResponse.safeParse(await res.json().catch(() => ({})));
    return { providerMessageId: parsed.success ? (parsed.data.id ?? parsed.data.messageId ?? null) : null };
  }
}

const PN_KEY_RE = /^(participantpn|participant_pn|senderpn|sender_pn|remotejida(l|lt)|senderalt|participantalt|pn|phonenumber)$/i;

function asPhoneJid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  if ((lower.endsWith('@c.us') || lower.endsWith('@s.whatsapp.net')) && normalizePhone(value)) return value;
  return null;
}

/**
 * Find a phone JID ("<digits>@c.us" / "@s.whatsapp.net") inside nested engine
 * data (`_data`). WAHA/Baileys payloads carry the PN counterpart of a LID under
 * keys like `remoteJidAlt`, `participantPn`, `SenderAlt` — often nested
 * (e.g. `_data.key.remoteJidAlt`), which the previous shallow scan missed.
 * Pass 1 prefers PN-hinting keys at any depth; pass 2 accepts any @c.us JID
 * string. Bounded by depth + node budget; never derives a number from a LID.
 */
export function findPhoneJid(value: unknown): string | null {
  let budget = 800;
  const walk = (v: unknown, depth: number, pnHintsOnly: boolean): string | null => {
    if (depth > 8 || budget-- <= 0 || v == null) return null;
    if (typeof v === 'string') {
      return pnHintsOnly ? null : asPhoneJid(v);
    }
    if (Array.isArray(v)) {
      for (const item of v) {
        const hit = walk(item, depth + 1, pnHintsOnly);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      // PN-hinting keys first (still authoritative engine data, never message body).
      for (const [k, val] of Object.entries(obj)) {
        if (PN_KEY_RE.test(k)) {
          const hit = asPhoneJid(val) ?? walk(val, depth + 1, false);
          if (hit) return hit;
        }
      }
      if (pnHintsOnly) {
        for (const val of Object.values(obj)) {
          const hit = walk(val, depth + 1, true);
          if (hit) return hit;
        }
        return null;
      }
      for (const val of Object.values(obj)) {
        const hit = walk(val, depth + 1, false);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(value, 0, true) ?? walk(value, 0, false);
}

/** Result of an authoritative WAHA LID→phone resolution (never from message body). */
export type ResolvedPhone = { e164: string; source: 'waha_lids_api' | 'waha_contacts_api' };

const WahaWebhookSchema = z
  .object({
    id: z.string().nullish(),
    event: z.string().nullish(),
    session: z.string().nullish(),
    payload: z
      .object({
        id: z.union([z.string(), z.number()]).nullish(),
        from: z.string().nullish(),
        to: z.string().nullish(),
        participant: z.string().nullish(),
        fromMe: z.boolean().nullish(),
        body: z.string().nullish(),
        text: z.string().nullish(),
        hasMedia: z.boolean().nullish(),
        timestamp: z.union([z.number(), z.string()]).nullish(),
        status: z.string().nullish(),
        _data: z.unknown().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

export type ParsedWahaWebhook = {
  event: string | null;
  session: string | null;
  message: NormalizedInbound | null;
  sessionStatus: string | null;
};

/**
 * Normalize a WAHA webhook payload. Returns nulls (never throws) for anything
 * that is not a recognizable message/session.status event — callers ack+ignore.
 * A message whose sender resolves only to a WhatsApp LID has senderE164=null
 * (fail closed downstream) but keeps senderRaw for diagnostics.
 */
export function parseWahaWebhook(body: unknown, logger?: Logger): ParsedWahaWebhook {
  const parsed = WahaWebhookSchema.safeParse(body);
  if (!parsed.success) {
    logger?.warn({ reason: 'invalid_waha_webhook_shape' }, 'Ignoring malformed WAHA webhook');
    return { event: null, session: null, message: null, sessionStatus: null };
  }
  const { event, session, payload } = parsed.data;
  if (event === 'session.status') {
    return { event, session: session ?? null, message: null, sessionStatus: payload?.status ?? null };
  }
  if (event !== 'message' || !payload) {
    return { event: event ?? null, session: session ?? null, message: null, sessionStatus: null };
  }

  const providerMessageId = payload.id != null ? String(payload.id) : parsed.data.id ?? null;
  if (!providerMessageId) {
    logger?.warn('Ignoring WAHA message without payload id (cannot deduplicate safely)');
    return { event, session: session ?? null, message: null, sessionStatus: null };
  }

  const senderRaw = payload.from ?? payload.participant ?? null;
  let senderE164 = senderRaw ? normalizePhone(senderRaw) : null;
  if (!senderE164 && !payload.fromMe) {
    const phoneJid = findPhoneJid(payload._data) ?? (payload.participant ? findPhoneJid(payload.participant) : null);
    if (phoneJid) senderE164 = normalizePhone(phoneJid);
  }
  if (!senderE164 && senderRaw && isLidJid(senderRaw)) {
    // No PN in payload; the command service will try the authoritative WAHA
    // Lids API next. Log only the masked LID — never message content.
    logger?.warn(
      { lid: maskLid(senderRaw) },
      'WAHA sender is a WhatsApp LID with no phone number in payload; attempting authoritative LID resolution downstream.',
    );
  }

  const ts =
    typeof payload.timestamp === 'number'
      ? new Date(payload.timestamp < 1e12 ? payload.timestamp * 1000 : payload.timestamp).toISOString()
      : new Date().toISOString();

  return {
    event,
    session: session ?? null,
    sessionStatus: null,
    message: {
      providerMessageId,
      senderRaw,
      senderE164,
      chatId: payload.from ?? null,
      text: payload.body ?? payload.text ?? '',
      hasMedia: payload.hasMedia ?? false,
      fromMe: payload.fromMe ?? false,
      receivedAt: ts,
      session: session ?? null,
    },
  };
}
