import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN1, ADMIN2, FakeWaha, makeContext, type TestContext } from './helpers.js';

describe('notification queue', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await makeContext();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it('preserves retries while unpaired and prevents two workers sending the same row', async () => {
    ctx.waha.sessionStatus = 'SCAN_QR_CODE';
    ctx.notifications.notifyAll('test.event', 'one copy', 'evt-offline');
    expect(await ctx.notifications.processQueueOnce()).toEqual({ sent: 0, retried: 0, dead: 0 });
    expect(ctx.store.dueNotifications(new Date(), 10)).toHaveLength(2);
    ctx.waha.sessionStatus = 'WORKING';
    await Promise.all([ctx.notifications.processQueueOnce(), ctx.notifications.processQueueOnce()]);
    expect(ctx.waha.sent).toHaveLength(2);
  });

  it('does not queue or deliver messages when outbound is disabled', async () => {
    ctx.config.outboundEnabled = false;
    expect(ctx.notifications.notifyAll('test.event', 'dry run')).toBe(0);
    expect(ctx.notifications.replyTo(ADMIN1, 'reply', 'test', '1')).toBe(false);
    expect(ctx.store.dueNotifications(new Date(), 10)).toHaveLength(0);
  });

  it('delivers to all recipients and persists SENT rows', async () => {
    ctx.notifications.notifyAll('test.event', 'hello recipients', 'evt-1');
    const r = await ctx.notifications.processQueueOnce();
    expect(r.sent).toBe(2);
    expect(ctx.waha.textsTo(ADMIN1)).toContain('hello recipients');
    expect(ctx.waha.textsTo(ADMIN2)).toContain('hello recipients');
    const again = await ctx.notifications.processQueueOnce();
    expect(again.sent).toBe(0);
  });

  it('duplicate notification (same event) is deduplicated', async () => {
    ctx.notifications.notifyAll('test.event', 'same body', 'evt-dup');
    ctx.notifications.notifyAll('test.event', 'same body', 'evt-dup');
    const r = await ctx.notifications.processQueueOnce();
    expect(r.sent).toBe(2); // one per recipient, not four
  });

  it('retries with backoff then succeeds', async () => {
    ctx.waha.failNextSends = 2;
    ctx.notifications.notifyAll('test.event', 'flaky', 'evt-flaky');
    // attempt 1 fails -> RETRYING (next attempt in future)
    await ctx.notifications.processQueueOnce(new Date());
    // force due by advancing clock well past backoff
    const future = new Date(Date.now() + 10 * 60_000);
    await ctx.notifications.processQueueOnce(future); // attempt 2 fails (2nd recipient also queued? both fail independently)
    await ctx.notifications.processQueueOnce(new Date(Date.now() + 20 * 60_000));
    await ctx.notifications.processQueueOnce(new Date(Date.now() + 40 * 60_000));
    expect(ctx.waha.textsTo(ADMIN1)).toContain('flaky');
  });

  it('dead-letters after max retries', async () => {
    const c2 = await makeContext({ envOverrides: { OUTBOUND_MAX_RETRIES: '1' }, waha: new FakeWaha() });
    try {
      c2.waha.failNextSends = 100;
      c2.notifications.notifyAll('test.event', 'doomed', 'evt-doomed');
      await c2.notifications.processQueueOnce(new Date());
      const future = new Date(Date.now() + 10 * 60_000);
      const locked = await c2.notifications.processQueueOnce(future);
      expect(locked.dead).toBe(2);
      expect(c2.waha.sent).toHaveLength(0);
    } finally {
      await c2.cleanup();
    }
  });
});
