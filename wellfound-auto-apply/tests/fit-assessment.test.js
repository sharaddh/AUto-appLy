import test from 'node:test';
import assert from 'node:assert/strict';
import { extractFitAssessment, COMPLETED_PIPELINE_EXIT_CODES } from '../src/integrations/resumePipeline.js';

function artifacts(report, manifest) {
  return { report, manifest, reportPath: report ? 'r.json' : null, manifestPath: manifest ? 'm.json' : null };
}

test('real exit codes: APPLY=0, SKIP=3, STRETCH=5 are completed outcomes', () => {
  assert.deepEqual([...COMPLETED_PIPELINE_EXIT_CODES].sort((a, b) => a - b), [0, 3, 5, 6]);
  for (const [verdict, exitCode, outcome] of [['APPLY', 0, 'APPLY'], ['SKIP', 3, 'SKIP'], ['STRETCH', 5, 'STRETCH']]) {
    const fit = extractFitAssessment({
      artifacts: artifacts(
        { verdict, outcome, exit_code: exitCode, skip: verdict === 'SKIP', blocked: false, keyword_coverage: 50, fit_gate: { verdict, reasons: [`gate ${verdict}`], scores: { must_total: 3 } } },
        { fit_verdict: verdict, outcome, exit_code: exitCode, input_hashes: { jd_text_sha256: 'x' } }
      ),
      exitCode
    });
    assert.equal(fit.verdict, verdict, verdict);
    assert.deepEqual(fit.errors, [], `${verdict}: ${fit.errors.join('; ')}`);
    assert.equal(fit.metrics.outcome, outcome);
  }
});

test('blocked/DRAFT outcome fails safe even when verdict says APPLY', () => {
  const fit = extractFitAssessment({
    artifacts: artifacts(
      { verdict: 'APPLY', outcome: 'DRAFT', exit_code: 6, blocked: true, status: 'DRAFT — REVIEW REQUIRED' },
      { fit_verdict: 'APPLY', outcome: 'DRAFT', exit_code: 6 }
    ),
    exitCode: 6
  });
  assert.equal(fit.verdict, null);
  assert.match(fit.errors.join(' '), /blocked\/DRAFT/i);
});

test('execution failure exit codes fail safe', () => {
  for (const exitCode of [1, 2, 4]) {
    const fit = extractFitAssessment({
      artifacts: artifacts({ verdict: 'APPLY', outcome: 'APPLY' }, { fit_verdict: 'APPLY', outcome: 'APPLY' }),
      exitCode
    });
    assert.match(fit.errors.join(' '), new RegExp(`exited with code ${exitCode}`));
  }
});

test('missing report or manifest fails safe', () => {
  const noReport = extractFitAssessment({ artifacts: artifacts(null, { fit_verdict: 'APPLY' }), exitCode: 0 });
  assert.match(noReport.errors.join(' '), /report\.json/);
  const noManifest = extractFitAssessment({ artifacts: artifacts({ verdict: 'APPLY' }, null), exitCode: 0 });
  assert.match(noManifest.errors.join(' '), /run_manifest\.json/);
});

test('invalid verdict fails safe', () => {
  const fit = extractFitAssessment({
    artifacts: artifacts({ verdict: 'MAYBE' }, { fit_verdict: 'MAYBE' }),
    exitCode: 0
  });
  assert.equal(fit.verdict, null);
  assert.match(fit.errors.join(' '), /Invalid fit verdict/);
});

test('skip flag wins over a forced APPLY verdict (conservative)', () => {
  const fit = extractFitAssessment({
    artifacts: artifacts({ verdict: 'APPLY', outcome: 'SKIP', skip: true }, { fit_verdict: 'APPLY', outcome: 'SKIP' }),
    exitCode: 3
  });
  assert.equal(fit.verdict, 'SKIP');
});

test('conflicting assessment fields preserve the more restrictive outcome', () => {
  for (const [exitCode, expected] of [[6, null], [3, 'SKIP'], [5, 'STRETCH']]) {
    const result = extractFitAssessment({
      artifacts: artifacts({ verdict: 'APPLY' }, { fit_verdict: 'APPLY' }), exitCode
    });
    assert.equal(result.verdict, expected);
  }
  const conflict = extractFitAssessment({
    artifacts: artifacts({ verdict: 'SKIP' }, { fit_verdict: 'APPLY' }), exitCode: 0
  });
  assert.equal(conflict.verdict, 'SKIP');
});
