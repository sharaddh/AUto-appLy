import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN1, dispatchWhatsApp, makeContext, postWellfoundEvent, seedSnapshot, wellfoundEnvelope, type TestContext } from './helpers.js';
import { buildReport, renderReport } from '../src/domain/report.js';
import { dateInTimezone, dayRangeUtc } from '../src/domain/time.js';

describe('daily report reconciliation', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await makeContext();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it('timezone day-ranges are correct for Asia/Kolkata', () => {
    // 2026-12-11 in IST starts 2026-12-10T18:30:00Z
    const { start, end } = dayRangeUtc('2026-12-11', 'Asia/Kolkata');
    expect(start).toBe('2026-12-10T18:30:00.000Z');
    expect(end).toBe('2026-12-11T18:30:00.000Z');
    expect(dateInTimezone('2026-12-10T19:00:00.000Z', 'Asia/Kolkata')).toBe('2026-12-11');
    expect(dateInTimezone('2026-12-10T18:00:00.000Z', 'Asia/Kolkata')).toBe('2026-12-10');
  });

  it('report totals reconcile with stored records, not guesses', async () => {
    const today = dateInTimezone(new Date(), 'Asia/Kolkata');
    await postWellfoundEvent(
      ctx,
      wellfoundEnvelope('jobs.discovered', {
        jobs: [
          { jobId: 'j1', company: 'A', role: 'R1', url: 'https://x/1', fitVerdict: 'APPLY', jdHash: 'sha256:1' },
          { jobId: 'j2', company: 'B', role: 'R2', url: 'https://x/2', fitVerdict: 'SKIP', jdHash: 'sha256:2' },
          { jobId: 'j3', company: 'C', role: 'R3', url: 'https://x/3', jdHash: '' },
        ],
      }),
    );
    const snap = seedSnapshot({ applicationId: '61', jobId: '61' });
    ctx.wellfound.seed(snap);
    await postWellfoundEvent(ctx, wellfoundEnvelope('application.approval_required', { ...snap }));
    await dispatchWhatsApp(ctx, { text: 'APPROVE 61' });

    const report = buildReport(ctx.store, { date: today, timezone: 'Asia/Kolkata', wahaStatus: 'WORKING' });
    expect(report.counts.jobsDiscovered).toBe(3);
    expect(report.counts.verdictApply).toBe(1);
    expect(report.counts.verdictSkip).toBe(1);
    expect(report.counts.verdictUnknown).toBe(1);
    expect(report.counts.incompleteJd).toBe(1);
    expect(report.counts.prepared).toBe(1);
    expect(report.counts.approved).toBe(1);
    expect(report.counts.submitted).toBe(1);
    expect(report.pendingApprovalsNow).toBe(0);

    const text = renderReport(report);
    expect(text).toContain('Jobs discovered: 3');
    expect(text).toContain('Submitted: 1');

    // On-demand REPORT command returns the same reconciled numbers.
    await dispatchWhatsApp(ctx, { text: 'REPORT' });
    const reply = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(reply).toContain('Jobs discovered: 3');
    expect(reply).toContain('APPLY 1');
  });

  it('PENDING/JOBS/DETAILS/QUESTIONS commands read persisted state', async () => {
    const snap = seedSnapshot({ applicationId: '77', jobId: '77', company: 'Acme', role: 'Intern' });
    ctx.wellfound.seed(snap);
    await postWellfoundEvent(
      ctx,
      wellfoundEnvelope('jobs.discovered', {
        jobs: [{ jobId: '77', company: 'Acme', role: 'Intern', url: 'https://x/77', fitVerdict: 'APPLY', jdHash: 'sha256:abc123' }],
      }),
    );
    await postWellfoundEvent(ctx, wellfoundEnvelope('application.approval_required', { ...snap }));

    await dispatchWhatsApp(ctx, { text: 'PENDING' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('77');
    await dispatchWhatsApp(ctx, { text: 'DETAILS 77' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('Acme');
    await dispatchWhatsApp(ctx, { text: 'JOBS 5' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('Acme');
    await dispatchWhatsApp(ctx, { text: 'QUESTIONS' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('No open candidate questions');
    await dispatchWhatsApp(ctx, { text: 'HELP' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('APPROVE <id>');
    await dispatchWhatsApp(ctx, { text: 'STATUS' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('RUNNING');
  });
});
