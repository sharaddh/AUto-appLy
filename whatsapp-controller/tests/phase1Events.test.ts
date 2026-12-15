import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN1, dispatchWhatsApp, makeContext, postWellfoundEvent, wellfoundEnvelope, type TestContext } from './helpers.js';

describe('Phase 1: post-assessment job.assessed events from Wellfound', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await makeContext();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it('APPLY event carries verdict, fit score, JD hash, resume verification; one notification', async () => {
    const env = wellfoundEnvelope('job.assessed', {
      jobId: '61',
      company: 'SalesDuo',
      role: 'Software Engineer Intern',
      url: 'https://wellfound.com/jobs/1',
      verdict: 'APPLY',
      outcome: 'APPLY',
      assessmentStatus: 'completed',
      fitScore: 82,
      matchScore: 77,
      jdHash: 'sha256:abc123',
      resumeVerification: 'verified',
      artifactAvailability: { resume: true, coverLetter: true, report: true, manifest: true },
    });
    const before = ctx.waha.sent.length;
    const res = await postWellfoundEvent(ctx, env);
    expect(res.status).toBe(200);
    const text = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(text).toContain('APPLY');
    expect(text).toContain('Fit score: 82');
    expect(text).toContain('Resume: verified');
    const notificationsForEvent = ctx.waha.sent.slice(before).filter((s) => s.to === ADMIN1 && s.text === text);
    expect(notificationsForEvent).toHaveLength(1); // exactly once per recipient

    // Persisted + visible via JOBS
    expect(ctx.store.listRecentJobs(5)[0]).toMatchObject({ jobId: '61', verdict: 'APPLY', fitScore: 82, jdHash: 'sha256:abc123' });
    await dispatchWhatsApp(ctx, { text: 'JOBS 5' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('fit 82');
  });

  it('SKIP assessment is represented accurately and never offers approval', async () => {
    await postWellfoundEvent(
      ctx,
      wellfoundEnvelope('job.assessed', {
        jobId: '62', company: 'SkipCo', role: 'Role', verdict: 'SKIP', outcome: 'SKIP',
        assessmentStatus: 'completed', fitScore: 12, jdHash: 'sha256:x',
        resumeVerification: 'unknown', applicationStatus: 'blocked',
        artifactAvailability: { resume: false, coverLetter: false, report: true, manifest: true },
      }),
    );
    const text = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(text).toContain('SKIP');
    expect(text).toContain('will not be prepared or submitted');
    expect(text).not.toContain('APPROVE');
    expect(ctx.store.listRecentJobs(5)[0]?.verdict).toBe('SKIP');
  });

  it('blocked assessment (no verdict) is labelled blocked with reason, not "unknown verdict"', async () => {
    await postWellfoundEvent(
      ctx,
      wellfoundEnvelope('job.assessed', {
        jobId: '63', company: 'BlockCo', role: 'Role', verdict: null,
        assessmentStatus: 'blocked', blocked: true,
        error: 'D:/apply run is blocked/DRAFT (final validation blocked)',
        jdHash: 'sha256:y', resumeVerification: 'unknown',
      }),
    );
    const text = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(text).toContain('Assessment blocked');
    expect(text).toContain('blocked/DRAFT');
    expect(text).not.toContain('unassessed');
    expect(text).not.toContain('Fit verdict');
  });

  it('failed assessment is labelled failed with reason', async () => {
    await postWellfoundEvent(
      ctx,
      wellfoundEnvelope('job.assessed', {
        jobId: '64', company: 'FailCo', role: 'Role', verdict: null,
        assessmentStatus: 'failed', error: 'Resume pipeline timed out after 300000ms',
        jdHash: 'sha256:z',
      }),
    );
    const text = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(text).toContain('Assessment failed');
    expect(text).toContain('timed out');
  });

  it('duplicate delivery of the same event produces exactly one notification', async () => {
    const env = wellfoundEnvelope('job.assessed', {
      jobId: '65', company: 'DupCo', role: 'Role', verdict: 'APPLY',
      assessmentStatus: 'completed', fitScore: 70, jdHash: 'sha256:d', resumeVerification: 'verified',
    });
    const first = await postWellfoundEvent(ctx, env);
    expect(first.body).toMatchObject({ duplicate: false });
    const sentAfterFirst = ctx.waha.sent.length;
    const second = await postWellfoundEvent(ctx, env);
    expect(second.body).toMatchObject({ duplicate: true });
    expect(ctx.waha.sent).toHaveLength(sentAfterFirst);
  });

  it('STRETCH keeps its manual-judgement label', async () => {
    await postWellfoundEvent(
      ctx,
      wellfoundEnvelope('job.assessed', {
        jobId: '66', company: 'StretchCo', role: 'Role', verdict: 'STRETCH',
        assessmentStatus: 'completed', fitScore: 48, jdHash: 'sha256:s', resumeVerification: 'verified',
      }),
    );
    const text = ctx.waha.lastTextTo(ADMIN1) ?? '';
    expect(text).toContain('STRETCH');
    expect(text).toContain('manual judgement');
  });
});
