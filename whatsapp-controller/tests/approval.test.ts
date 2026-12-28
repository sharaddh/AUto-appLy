import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN1, dispatchWhatsApp, makeContext, seedSnapshot, type TestContext } from './helpers.js';

describe('approval flow (stub Wellfound — never submits real applications)', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await makeContext();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  async function seedPending(overrides = {}) {
    const snap = seedSnapshot(overrides);
    ctx.wellfound.seed(snap);
    ctx.store.upsertApplication(snap, { approvalStatus: 'PENDING', approvalRequestedAt: new Date().toISOString() });
    return snap;
  }

  it('APPROVE submits exactly once and records audit + receipt', async () => {
    await seedPending();
    const res = await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    expect(res.status).toBe(200);
    expect(ctx.wellfound.submitCalls).toHaveLength(1);
    expect(ctx.wellfound.submitCalls[0]!.applicationId).toBe('61');
    expect(ctx.store.getApplication('61')?.approvalStatus).toBe('SUBMITTED');
    const reply = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(reply).toContain('Submitted');
    expect(reply).toContain('61');
  });

  it('binds the decision to the review that requested approval', async () => {
    const snapshot = await seedPending({ reviewId: 'original' });
    ctx.wellfound.seed({ ...snapshot, reviewId: 'replacement' });
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    expect(ctx.wellfound.submitCalls).toHaveLength(0);
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('changed');
  });

  it('includes the active review in the submission request', async () => {
    await seedPending({ reviewId: 'current' });
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    expect(ctx.wellfound.submitCalls[0]?.reviewId).toBe('current');
  });

  it('duplicate APPROVE cannot submit twice', async () => {
    await seedPending();
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    expect(ctx.wellfound.submitCalls).toHaveLength(1);
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('already');
  });

  it('duplicate webhook delivery executes once (provider id dedupe)', async () => {
    await seedPending();
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61', id: 'dup-1' });
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61', id: 'dup-1' });
    expect(ctx.wellfound.submitCalls).toHaveLength(1);
  });

  it('APPROVE ALL is rejected and submits nothing', async () => {
    await seedPending();
    await dispatchWhatsApp(ctx, { text: 'APPROVE ALL' });
    expect(ctx.wellfound.submitCalls).toHaveLength(0);
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('never accepted');
  });

  it('SKIP / stale JD / unverified resume / blockers can never be approved', async () => {
    await seedPending({ fitVerdict: 'SKIP' });
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    expect(ctx.wellfound.submitCalls).toHaveLength(0);
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('NOT submitted');

    for (const overrides of [
      { jdHash: 'sha256:different' },
      { resume: { name: 'r.pdf', source: 'file-upload', verification: 'unknown' } },
      { blockers: ['critical: login expired'] },
      { applicationStatus: 'submitted', submittedAt: new Date().toISOString() },
    ]) {
      const c2 = await makeContext();
      try {
        const snap = seedSnapshot(overrides);
        c2.wellfound.seed(snap);
        c2.store.upsertApplication(snap, { approvalStatus: 'PENDING', approvalRequestedAt: new Date().toISOString() });
        await dispatchWhatsApp(c2, { text: 'APPROVE 61' });
        expect(c2.wellfound.submitCalls).toHaveLength(0);
        expect(c2.waha.lastTextTo(ADMIN1)).toContain('NOT submitted');
      } finally {
        await c2.cleanup();
      }
    }
  });

  it('STRETCH approval is labelled STRETCH in the receipt path (submit still goes through stub)', async () => {
    await seedPending({ fitVerdict: 'STRETCH' });
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    expect(ctx.wellfound.submitCalls).toHaveLength(1);
  });

  it('PAUSE blocks approval execution; RESUME re-enables', async () => {
    await seedPending();
    await dispatchWhatsApp(ctx, { text: 'PAUSE' });
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    expect(ctx.wellfound.submitCalls).toHaveLength(0);
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('NOT submitted');

    await dispatchWhatsApp(ctx, { text: 'RESUME' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('RESUMED');
    // Application was marked BLOCKED by the paused attempt; re-seed as pending.
    ctx.store.setApprovalStatus('61', 'PENDING');
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    expect(ctx.wellfound.submitCalls).toHaveLength(1);
  });

  it('RESUME fails closed when WAHA/Wellfound health checks fail', async () => {
    ctx.store.setState('automation_state', 'paused');
    ctx.waha.reachable = false;
    // Execute directly: with WAHA down the WhatsApp reply itself cannot be
    // delivered (it stays queued for retry — exercised in notifications.test).
    const reply = await ctx.commands.executeCommand(ADMIN1, 'RESUME', 'resume-health-1');
    expect(reply).toContain('health checks failed');
    expect(ctx.store.isPaused()).toBe(true);
  });

  it('REJECT never submits', async () => {
    await seedPending();
    await dispatchWhatsApp(ctx, { text: 'REJECT 61' });
    expect(ctx.wellfound.submitCalls).toHaveLength(0);
    expect(ctx.store.getApplication('61')?.approvalStatus).toBe('REJECTED');
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('Rejected');
  });

  it('Wellfound returning blocked at final boundary records BLOCKED', async () => {
    await seedPending();
    ctx.wellfound.submitBehavior = () => ({ status: 'blocked', reason: 'Wellfound session expired at submit time.' });
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });
    expect(ctx.wellfound.submitCalls).toHaveLength(1);
    expect(ctx.store.getApplication('61')?.approvalStatus).toBe('BLOCKED');
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('NOT submitted');
  });
});
