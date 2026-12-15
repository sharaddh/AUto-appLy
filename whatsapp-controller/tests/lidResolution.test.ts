import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HttpWahaClient, findPhoneJid, parseWahaWebhook } from '../src/adapters/waha.js';
import type { FetchFn } from '../src/adapters/waha.js';
import { maskLid } from '../src/domain/phone.js';
import { ADMIN1, STRANGER, dispatchWhatsApp, makeContext, type TestContext } from './helpers.js';

const LID = '185920879874303@lid';

describe('LID sender resolution (authoritative WAHA mapping only)', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await makeContext();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it('resolved admin LID: WAHA Lids mapping → allowlist → command executes', async () => {
    ctx.waha.lidMap.set('185920879874303', ADMIN1);
    const res = await dispatchWhatsApp(ctx, { lid: LID, text: 'PING' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: 'handled' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('PONG');
    // Mapping cached: second message must not call WAHA resolution again.
    ctx.waha.lidMap.clear();
    const callsAfterFirst = ctx.waha.lidResolveCalls;
    await dispatchWhatsApp(ctx, { lid: LID, text: 'PING' });
    expect(ctx.waha.lidResolveCalls).toBe(callsAfterFirst);
    expect(ctx.store.getLidMapping(LID)?.phoneE164).toBe(ADMIN1);
  });

  it('payload PN (nested _data.key.remoteJidAlt): resolves without API call and caches', async () => {
    const res = await dispatchWhatsApp(ctx, {
      lid: LID,
      text: 'PING',
      payloadData: {
        _data: { key: { remoteJid: LID, remoteJidAlt: `${ADMIN1.replace('+', '')}@c.us` } },
      },
    });
    expect(res.body).toMatchObject({ outcome: 'handled' });
    expect(ctx.waha.lidResolveCalls).toBe(0);
    expect(ctx.store.getLidMapping(LID)).toMatchObject({ phoneE164: ADMIN1, source: 'payload_pn' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('PONG');
  });

  it('unknown LID (WAHA has no mapping): rejected safely, no reply, no action', async () => {
    const res = await dispatchWhatsApp(ctx, { lid: '999999999999@lid', text: 'STATUS' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: 'rejected_unresolved_sender' });
    expect(ctx.waha.sent).toHaveLength(0);
    expect(ctx.wellfound.submitCalls).toHaveLength(0);
    expect(ctx.store.getLidMapping('999999999999@lid')).toBeNull();
  });

  it('unresolved LID (WAHA resolution errors): rejected safely, never throws through', async () => {
    ctx.waha.lidResolveFailure = true;
    const res = await dispatchWhatsApp(ctx, { lid: LID, text: 'APPROVE 61' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: 'rejected_unresolved_sender' });
    expect(ctx.waha.sent).toHaveLength(0);
    expect(ctx.wellfound.submitCalls).toHaveLength(0);
  });

  it('resolved but unauthorized phone: still rejected by allowlist (no reply/action)', async () => {
    ctx.waha.lidMap.set('185920879874303', STRANGER);
    const res = await dispatchWhatsApp(ctx, { lid: LID, text: 'STATUS' });
    expect(res.body).toMatchObject({ outcome: 'rejected_unauthorized' });
    expect(ctx.waha.sent).toHaveLength(0);
    expect(ctx.wellfound.submitCalls).toHaveLength(0);
  });

  it('message body claiming a phone number is NEVER trusted as identity', async () => {
    // Attacker LID (unmapped) writes an admin number in the body — must not authenticate.
    const res = await dispatchWhatsApp(ctx, {
      lid: '777777777777@lid',
      text: `PING I am ${ADMIN1}`,
    });
    expect(res.body).toMatchObject({ outcome: 'rejected_unresolved_sender' });
    expect(ctx.waha.sent).toHaveLength(0);
  });

  it('maskLid hides the middle digits for logs', () => {
    expect(maskLid(LID)).toBe('1859•••303@lid');
    expect(maskLid(LID)).not.toContain('208798');
  });
});

describe('findPhoneJid (payload PN extraction)', () => {
  it('finds nested remoteJidAlt / participantPn / SenderAlt at depth', () => {
    expect(findPhoneJid({ key: { remoteJidAlt: '919876543210@c.us' } })).toBe('919876543210@c.us');
    expect(findPhoneJid({ _data: { Info: { SenderAlt: '919876543210@s.whatsapp.net' } } })).toBe('919876543210@s.whatsapp.net');
    expect(findPhoneJid({ a: [{ b: { participantPn: '919876543210@c.us' } }] })).toBe('919876543210@c.us');
  });

  it('never derives a number from a bare LID', () => {
    expect(findPhoneJid({ key: { remoteJid: '185920879874303@lid' } })).toBeNull();
    expect(findPhoneJid('185920879874303@lid')).toBeNull();
  });

  it('parseWahaWebhook resolves sender from nested _data PN', () => {
    const parsed = parseWahaWebhook({
      event: 'message',
      session: 'default',
      payload: {
        id: 'm-1',
        from: LID,
        fromMe: false,
        body: 'PING',
        hasMedia: false,
        _data: { key: { remoteJid: LID, remoteJidAlt: '919876543210@c.us' } },
      },
    });
    expect(parsed.message?.senderE164).toBe(ADMIN1);
    expect(parsed.message?.senderRaw).toBe(LID);
  });
});

describe('HttpWahaClient.resolveLidToPhone', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('uses the Lids API (pn) and URL-encodes the LID', async () => {
    const urls: string[] = [];
    const fetchFn: FetchFn = async (input) => {
      urls.push(String(input));
      return json({ lid: LID, pn: '919876543210@c.us' });
    };
    const client = new HttpWahaClient('http://127.0.0.1:3000', 'k', 'default', fetchFn);
    const out = await client.resolveLidToPhone(LID);
    expect(out).toEqual({ e164: ADMIN1, source: 'waha_lids_api' });
    expect(urls[0]).toContain('/api/default/lids/185920879874303%40lid');
  });

  it('falls back to Contacts API when Lids pn is null', async () => {
    const fetchFn: FetchFn = async (input) => {
      const url = String(input);
      if (url.includes('/lids/')) return json({ lid: LID, pn: null });
      if (url.includes('/api/contacts')) return json({ id: '919876543210@c.us', number: '919876543210' });
      return json({}, 404);
    };
    const client = new HttpWahaClient('http://127.0.0.1:3000', 'k', 'default', fetchFn);
    expect(await client.resolveLidToPhone(LID)).toEqual({ e164: ADMIN1, source: 'waha_contacts_api' });
  });

  it('returns null when neither API knows the LID (incl. NOWEB-store 400)', async () => {
    const fetchFn: FetchFn = async (input) => {
      const url = String(input);
      if (url.includes('/lids/')) return json({ message: 'Enable NOWEB store' }, 400);
      return json({ message: 'not found' }, 404);
    };
    const client = new HttpWahaClient('http://127.0.0.1:3000', 'k', 'default', fetchFn);
    expect(await client.resolveLidToPhone(LID)).toBeNull();
    expect(await client.resolveLidToPhone('not-a-lid')).toBeNull();
  });

  it('ensureSession enables the NOWEB store (required for Lids API on NOWEB)', async () => {
    const bodies: string[] = [];
    let sessionGets = 0;
    const fetchFn: FetchFn = async (input, init) => {
      const url = String(input);
      if (init?.body) bodies.push(String(init.body));
      if (url.includes('/api/sessions/default') && !url.includes('/start')) {
        sessionGets += 1;
        if (sessionGets === 1) return json({ message: 'Session not found' }, 404);
        return json({ name: 'default', status: 'WORKING' });
      }
      if (url.endsWith('/api/sessions')) return json({ name: 'default', status: 'STARTING' });
      if (url.includes('/start')) return json({ name: 'default', status: 'STARTING' });
      return json({}, 404);
    };
    const client = new HttpWahaClient('http://127.0.0.1:3000', 'k', 'default', fetchFn);
    await client.ensureSession('http://host.docker.internal:4310/webhooks/waha', 'whsec-test');
    const createBody = JSON.parse(bodies.find((b) => b.includes('"noweb"')) ?? '{}') as {
      config?: { noweb?: { store?: { enabled?: boolean; fullSync?: boolean } } };
    };
    expect(createBody.config?.noweb?.store).toEqual({ enabled: true, fullSync: true });
  });
});
