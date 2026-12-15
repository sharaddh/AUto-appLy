import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN1, dispatchWhatsApp, makeContext, postWellfoundEvent, wellfoundEnvelope, type TestContext } from './helpers.js';

describe('candidate Q&A', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await makeContext();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  async function seedQuestion(overrides: Record<string, unknown> = {}) {
    const env = wellfoundEnvelope('candidate.question_required', {
      questionId: 'q-k8s',
      question: 'Have you used Kubernetes in a project?',
      context: 'Application form asks about Kubernetes.',
      answerType: 'project_experience',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      ...overrides,
    });
    const res = await postWellfoundEvent(ctx, env);
    expect(res.status).toBe(200);
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('Candidate question');
  }

  it('stores a real answer with provenance and delivers it to Wellfound', async () => {
    await seedQuestion();
    await dispatchWhatsApp(ctx, { text: 'ANSWER q-k8s Yes — deployed a personal project on minikube for 3 months' });
    expect(ctx.wellfound.answerCalls).toHaveLength(1);
    expect(ctx.wellfound.answerCalls[0]).toMatchObject({
      questionId: 'q-k8s',
      factType: 'project_experience',
      confirmedBy: ADMIN1,
    });
    expect(ctx.wellfound.answerCalls[0]!.provenance).toMatch(/^whatsapp:/);
    expect(ctx.store.getQuestion('q-k8s')?.status).toBe('APPLIED');
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('Answer recorded');
  });

  it('bare YES for experience questions requires clarification (never fabricates experience)', async () => {
    await seedQuestion();
    await dispatchWhatsApp(ctx, { text: 'ANSWER q-k8s Yes' });
    expect(ctx.wellfound.answerCalls).toHaveLength(0);
    expect(ctx.store.getQuestion('q-k8s')?.status).toBe('NEEDS_CLARIFICATION');
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('not recorded as experience');
  });

  it('bare YES is fine for knowledge questions', async () => {
    await seedQuestion({ questionId: 'q-kb', question: 'Do you know what a pod is?', answerType: 'knowledge' });
    await dispatchWhatsApp(ctx, { text: 'ANSWER q-kb Yes' });
    expect(ctx.wellfound.answerCalls).toHaveLength(1);
    expect(ctx.wellfound.answerCalls[0]!.factType).toBe('knowledge');
  });

  it('expired questions cannot be answered', async () => {
    await seedQuestion({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    await dispatchWhatsApp(ctx, { text: 'ANSWER q-k8s Yes — mini project details here' });
    expect(ctx.wellfound.answerCalls).toHaveLength(0);
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('expired');
  });

  it('unknown question id is rejected gracefully', async () => {
    await dispatchWhatsApp(ctx, { text: 'ANSWER nope hello there' });
    expect(ctx.waha.lastTextTo(ADMIN1)).toContain('not known');
  });
});
