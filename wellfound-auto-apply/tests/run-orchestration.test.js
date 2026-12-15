import test from 'node:test';
import assert from 'node:assert/strict';
import { selectAssessmentBatch, assessBatch } from '../src/index.js';

test('selectAssessmentBatch ranks by score, limits batch, excludes submitted and senior', () => {
  const rows = [
    { id: 1, score: 90, application_status: null },
    { id: 2, score: 99, application_status: 'submitted' },
    { id: 3, score: 80, application_status: null, breakdown_json: JSON.stringify({ seniority: { senior: true } }) },
    { id: 4, score: 85, application_status: 'pending_manual' },
    { id: 5, score: 70, application_status: null }
  ];
  const batch = selectAssessmentBatch(rows, 2);
  assert.deepEqual(batch.map((r) => r.id), [1, 4]);
  assert.deepEqual(selectAssessmentBatch(rows, 0), []);
});

test('assessBatch proceeds only APPLY/STRETCH, stops SKIP and failures', async () => {
  const verdicts = { 1: 'APPLY', 2: 'SKIP', 3: 'STRETCH', 4: null };
  const { decisions, proceedJobIds } = await assessBatch({
    candidates: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
    logger: { info() {}, warn() {} },
    assessOne: async (job) => {
      if (job.id === 5) throw new Error('pipeline exploded');
      const v = verdicts[job.id];
      return { ok: !!v, fitVerdict: v };
    }
  });
  assert.deepEqual(proceedJobIds, [1, 3]);
  assert.equal(decisions.find((d) => d.jobId === 2).blocked, true);
  assert.equal(decisions.find((d) => d.jobId === 2).proceed, false);
  assert.equal(decisions.find((d) => d.jobId === 5).proceed, false);
  assert.match(decisions.find((d) => d.jobId === 5).error, /pipeline exploded/);
});

test('assessBatch does not proceed when assessment ok=false even with a verdict', async () => {
  const { proceedJobIds } = await assessBatch({
    candidates: [{ id: 9 }],
    assessOne: async () => ({ ok: false, fitVerdict: 'APPLY' })
  });
  assert.deepEqual(proceedJobIds, []);
});
