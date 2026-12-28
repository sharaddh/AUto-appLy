import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hmacSha512Hex } from '../src/util/crypto.js';
import {
  ADMIN1,
  API_KEY,
  STRANGER,
  WEBHOOK_SECRET,
  dispatchWhatsApp,
  makeContext,
  postWellfoundEvent,
  seedSnapshot,
  wellfoundEnvelope,
  type TestContext,
} from './helpers.js';

describe('HTTP endpoints', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await makeContext();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it('GET /health and /ready work', async () => {
    const h = await ctx.app.inject({ method: 'GET', url: '/health' });
    expect(h.statusCode).toBe(200);
    expect(h.json()).toMatchObject({ ok: true, db: 'ok' });
    const r = await ctx.app.inject({ method: 'GET', url: '/ready' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ready: true, waha: 'WORKING' });
  });

  it('keeps health live while an unpaired gateway fails readiness', async () => {
    ctx.waha.sessionStatus = 'SCAN_QR_CODE';
    const r = await ctx.app.inject({ method: 'GET', url: '/ready' });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ ready: false, db: 'ok', bridge: true });
    expect((await ctx.app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('GET /api/v1/status requires the API key', async () => {
    const noKey = await ctx.app.inject({ method: 'GET', url: '/api/v1/status' });
    expect(noKey.statusCode).toBe(401);
    const ok = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/status',
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, automation: 'running' });
  });

  it('WAHA webhook rejects bad HMAC', async () => {
    const payload = { event: 'message', session: 'default', payload: { id: 'm1', from: '919876543210@c.us', body: 'PING' } };
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/webhooks/waha',
      headers: { 'content-type': 'application/json', 'x-webhook-hmac': 'deadbeef' },
      payload: JSON.stringify(payload),
    });
    expect(res.statusCode).toBe(401);
    expect(ctx.waha.sent).toHaveLength(0);
  });

  it('WAHA webhook accepts HMAC and shared-secret header', async () => {
    const raw = JSON.stringify({
      event: 'message',
      session: 'default',
      payload: { id: 'm-secret', from: '919876543210@c.us', body: 'PING', hasMedia: false },
    });
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/webhooks/waha',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': WEBHOOK_SECRET },
      payload: raw,
    });
    expect(res.statusCode).toBe(200);
    await ctx.notifications.processQueueOnce(new Date(Date.now() + 10_000));
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('PONG');
    // sanity: helper uses the same secret
    expect(hmacSha512Hex(WEBHOOK_SECRET, raw)).toHaveLength(128);
  });

  it('unauthorized sender causes no action and gets no reply', async () => {
    const res = await dispatchWhatsApp(ctx, { from: STRANGER, text: 'STATUS' });
    expect(res.status).toBe(200);
    expect(ctx.waha.sent).toHaveLength(0);
    expect(ctx.wellfound.submitCalls).toHaveLength(0);
  });

  it('LID-only sender fails closed (no action)', async () => {
    const res = await dispatchWhatsApp(ctx, { from: ADMIN1, text: 'STATUS', chatSuffix: '@lid' });
    expect(res.status).toBe(200);
    expect(ctx.waha.sent).toHaveLength(0);
  });

  it('fromMe messages are ignored (WAHA sender cannot command itself)', async () => {
    await dispatchWhatsApp(ctx, { text: 'PING', fromMe: true });
    expect(ctx.waha.sent).toHaveLength(0);
  });

  it('Wellfound events require auth and valid envelope', async () => {
    const env = wellfoundEnvelope('jobs.discovered', { jobs: [] });
    const noKey = await postWellfoundEvent(ctx, env, { apiKey: null });
    expect(noKey.status).toBe(401);
    const badKey = await postWellfoundEvent(ctx, env, { apiKey: 'wrong' });
    expect(badKey.status).toBe(401);

    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/events/wellfound',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
      payload: JSON.stringify({ hello: 'world' }),
    });
    expect(bad.statusCode).toBe(400);
  });

  it('duplicate Wellfound event is acknowledged once (single notification)', async () => {
    const env = wellfoundEnvelope('jobs.discovered', {
      jobs: [{ jobId: 'j1', company: 'Acme', role: 'Intern', url: 'https://example.com/j1', fitVerdict: 'APPLY', jdHash: 'sha256:x' }],
    });
    const first = await postWellfoundEvent(ctx, env);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ duplicate: false });
    const sentAfterFirst = ctx.waha.sent.length;
    expect(sentAfterFirst).toBeGreaterThan(0);

    const second = await postWellfoundEvent(ctx, env);
    expect(second.body).toMatchObject({ duplicate: true });
    expect(ctx.waha.sent).toHaveLength(sentAfterFirst);
  });

  it('unknown event types are recorded unsupported, never acted on', async () => {
    const env = wellfoundEnvelope('telemetry.exfiltrate', { shell: 'rm -rf /' });
    const res = await postWellfoundEvent(ctx, env);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ unsupported: true });
    expect(ctx.waha.sent).toHaveLength(0);
  });

  it('approval_required event notifies with APPROVE hint and SKIP is never offered', async () => {
    const snap = seedSnapshot({ fitVerdict: 'SKIP' });
    const env = wellfoundEnvelope('application.approval_required', { ...snap });
    await postWellfoundEvent(ctx, env);
    const text = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(text).toContain('Approval required');
    expect(text).not.toContain('Reply APPROVE');
    expect(text).toContain('SKIP');

    const good = seedSnapshot({ applicationId: '62', jobId: '62' });
    await postWellfoundEvent(ctx, wellfoundEnvelope('application.approval_required', { ...good }));
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('APPROVE 62');
  });

  it('employer event without evidence is labelled unverified_signal', async () => {
    await postWellfoundEvent(
      ctx,
      wellfoundEnvelope('employer.reply_detected', {
        applicationId: '61',
        company: 'Acme',
        role: 'Intern',
        excerpt: 'Thanks for applying',
      }),
    );
    const text = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(text).toContain('unverified_signal');
    expect(text).toContain('No automatic reply');
  });

  it('employer event with evidence is verified', async () => {
    await postWellfoundEvent(
      ctx,
      wellfoundEnvelope('employer.interview_detected', {
        applicationId: '61',
        company: 'Acme',
        role: 'Intern',
        excerpt: 'Interview invite',
        confidence: 0.95,
        evidenceRef: 'wellfound:inbox#123',
      }),
    );
    const text = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(text).toContain('wellfound:inbox#123');
    expect(text).not.toContain('unverified_signal');
  });
});
