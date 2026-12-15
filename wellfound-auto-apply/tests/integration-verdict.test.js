import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/db/store.js';
import { sha256Text, runResumePipelineForJob } from '../src/integrations/resumePipeline.js';
import { prepareApplication, submitPreparedApplication } from '../src/application/apply.js';

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-verdict-'));
  fs.mkdirSync(path.join(dir, 'data', 'artifacts'), { recursive: true });
  return dir;
}

function makeFakePipelineDir(verdict = 'APPLY', _opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-apply-'));
  const script = `
import argparse, json, os, hashlib
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument('--jd')
p.add_argument('--company')
p.add_argument('--role')
p.add_argument('--out')
p.add_argument('--mock', action='store_true')
p.add_argument('--live', action='store_true')
p.add_argument('--force', action='store_true')
p.add_argument('--no-cover-letter', action='store_true')
args = p.parse_args()
jd = Path(args.jd).read_text(encoding='utf-8')
jd_hash = hashlib.sha256(jd.encode('utf-8')).hexdigest()
out = Path(args.out) / f"{(args.company or 'company')}_{(args.role or 'role')}_20260101_000000".replace(' ','_')
out.mkdir(parents=True, exist_ok=True)
(out / 'resume.tex').write_text(r'\\documentclass{article}\\begin{document}Hi\\end{document}', encoding='utf-8')
(out / 'resume.docx').write_bytes(b'fake docx')
if os.environ.get('FAKE_NO_PDF') != '1':
    (out / 'resume.pdf').write_bytes(b'%PDF-1.4 fake')
if os.environ.get('FAKE_NO_COVER') != '1' and not args.no_cover_letter and os.environ.get('FAKE_VERDICT','${verdict}') != 'SKIP':
    (out / 'cover_letter.txt').write_text('cover letter', encoding='utf-8')
report = {
  'verdict': os.environ.get('FAKE_VERDICT','${verdict}'),
  'status': 'DRAFT — REVIEW REQUIRED',
  'match_score': 75,
  'keyword_coverage': 75,
  'missing_keywords': ['kubernetes'] if os.environ.get('FAKE_VERDICT','${verdict}') in ('SKIP','STRETCH') else [],
  'deterministic_metrics': {'evidence_integrity': 1.0, 'required_requirement_evidence': 0.7}
}
if os.environ.get('FAKE_NO_REPORT') == '1':
    pass
elif os.environ.get('FAKE_BAD_REPORT') == '1':
    (out / 'report.json').write_text('{bad', encoding='utf-8')
else:
    (out / 'report.json').write_text(json.dumps(report), encoding='utf-8')
manifest = {
  'input_hashes': {'jd_text_sha256': os.environ.get('FAKE_MANIFEST_HASH', jd_hash)},
  'fit_verdict': os.environ.get('FAKE_VERDICT','${verdict}')
}
if os.environ.get('FAKE_NO_MANIFEST') != '1':
    (out / 'run_manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
print(f'Output folder: {out}')
print(f"Fit verdict: {os.environ.get('FAKE_VERDICT','${verdict}')}")
if os.environ.get('FAKE_EXIT') :
    raise SystemExit(int(os.environ['FAKE_EXIT']))
`;
  fs.writeFileSync(path.join(dir, 'main.py'), script, 'utf8');
  return dir;
}

function baseConfig(pipelineDir, mode = 'mock') {
  return {
    application: { mode: 'assisted', autoSubmit: false, requireManualConfirmation: true, dailyLimit: 10, maxApplicationsPerRun: 5 },
    resumePipeline: { enabled: true, pipelineDir, python: 'python', mode, timeoutMs: 120000, useLatestGeneratedPdfForApply: true, resumeLibraryDir: pipelineDir, reuseMinScore: 0.55 }
  };
}
function makeJob(id = 1) {
  return { id, url: 'https://wellfound.com/jobs/1', title: 'AI Engineer', company: 'Acme', location: 'Remote', description: 'Build AI systems with Python and LLMs.', tags: ['python','ai'] };
}
function makeProfile() { return { name: 'Test', email: 't@example.com', location: 'Remote', resumePath: '' }; }
function fakePage() {
  const makeLoc = () => ({
    count: async () => 0,
    first: () => makeLoc(),
    nth: () => makeLoc(),
    isVisible: async () => false,
    innerText: async () => '',
    textContent: async () => '',
    getAttribute: async () => null,
    inputValue: async () => '',
    evaluate: async () => '',
    fill: async () => {},
    click: async () => {},
    setInputFiles: async () => {},
  });
  return {
    url: () => 'https://wellfound.com/jobs/1',
    isClosed: () => false,
    content: async () => '<html><button>Apply</button></html>',
    waitForTimeout: async () => {},
    evaluate: async () => ({ questions: [], fileInputs: [] }),
    locator: (selector = '') => {
      if (String(selector).includes('input[type="file"]')) {
        const fileLoc = { count: async () => 1, first: () => fileLoc, nth: () => fileLoc, getAttribute: async () => '', setInputFiles: async () => {}, isVisible: async () => true };
        return fileLoc;
      }
      return makeLoc();
    },
    $: async () => null,
    $$: async () => [],
  };
}
const testLogger = { info(){}, warn(){}, error(){}, debug(){} };

test('runResumePipelineForJob parses APPLY verdict and artifacts', async () => {
  const root = makeTempRoot();
  const pipelineDir = makeFakePipelineDir('APPLY');
  const job = makeJob(1);
  const result = await runResumePipelineForJob({ job, config: baseConfig(pipelineDir), rootDir: root, logger: testLogger, mode: 'mock' });
  assert.equal(result.ok, true);
  assert.equal(result.fitVerdict, 'APPLY');
  assert.equal(result.jdHash, sha256Text(job.description));
  assert.ok(result.paths.resumePdfPath && fs.existsSync(result.paths.resumePdfPath));
  assert.ok(result.paths.reportPath && fs.existsSync(result.paths.reportPath));
});

test('runResumePipelineForJob parses STRETCH verdict', async () => {
  const root = makeTempRoot();
  const pipelineDir = makeFakePipelineDir('STRETCH');
  const result = await runResumePipelineForJob({ job: makeJob(2), config: baseConfig(pipelineDir), rootDir: root, logger: testLogger, mode: 'mock' });
  assert.equal(result.ok, true);
  assert.equal(result.fitVerdict, 'STRETCH');
});

test('runResumePipelineForJob parses SKIP verdict (valid assessment)', async () => {
  const root = makeTempRoot();
  const pipelineDir = makeFakePipelineDir('SKIP');
  const result = await runResumePipelineForJob({ job: makeJob(3), config: baseConfig(pipelineDir), rootDir: root, logger: testLogger, mode: 'mock' });
  assert.equal(result.ok, true);
  assert.equal(result.fitVerdict, 'SKIP');
});

test('runResumePipelineForJob fails safely on missing report.json', async () => {
  const root = makeTempRoot();
  const pipelineDir = makeFakePipelineDir('APPLY');
  const prev = process.env.FAKE_NO_REPORT;
  process.env.FAKE_NO_REPORT = '1';
  try {
    const result = await runResumePipelineForJob({ job: makeJob(4), config: baseConfig(pipelineDir), rootDir: root, logger: testLogger, mode: 'mock' });
    assert.equal(result.ok, false);
    assert.match(result.error || '', /report\.json|verdict/i);
  } finally {
    if (prev == null) delete process.env.FAKE_NO_REPORT; else process.env.FAKE_NO_REPORT = prev;
  }
});

test('runResumePipelineForJob fails safely on invalid verdict', async () => {
  const root = makeTempRoot();
  const pipelineDir = makeFakePipelineDir('APPLY');
  const prev = process.env.FAKE_VERDICT;
  process.env.FAKE_VERDICT = 'MAYBE';
  try {
    const result = await runResumePipelineForJob({ job: makeJob(5), config: baseConfig(pipelineDir), rootDir: root, logger: testLogger, mode: 'mock' });
    assert.equal(result.ok, false);
    assert.match(result.error || '', /Invalid fit verdict|verdict/i);
  } finally {
    if (prev == null) delete process.env.FAKE_VERDICT; else process.env.FAKE_VERDICT = prev;
  }
});

test('runResumePipelineForJob fails safely on JD hash mismatch', async () => {
  const root = makeTempRoot();
  const pipelineDir = makeFakePipelineDir('APPLY');
  const prev = process.env.FAKE_MANIFEST_HASH;
  process.env.FAKE_MANIFEST_HASH = 'deadbeef';
  try {
    const result = await runResumePipelineForJob({ job: makeJob(6), config: baseConfig(pipelineDir), rootDir: root, logger: testLogger, mode: 'mock' });
    assert.equal(result.ok, false);
    assert.match(result.error || '', /JD hash mismatch/i);
  } finally {
    if (prev == null) delete process.env.FAKE_MANIFEST_HASH; else process.env.FAKE_MANIFEST_HASH = prev;
  }
});

test('runResumePipelineForJob fails safely on missing manifest', async () => {
  const root = makeTempRoot();
  const pipelineDir = makeFakePipelineDir('APPLY');
  const prev = process.env.FAKE_NO_MANIFEST;
  process.env.FAKE_NO_MANIFEST = '1';
  try {
    const result = await runResumePipelineForJob({ job: makeJob(7), config: baseConfig(pipelineDir), rootDir: root, logger: testLogger, mode: 'mock' });
    assert.equal(result.ok, false);
    assert.match(result.error || '', /manifest/i);
  } finally {
    if (prev == null) delete process.env.FAKE_NO_MANIFEST; else process.env.FAKE_NO_MANIFEST = prev;
  }
});

function seedJob(store, job, desc = job.description) {
  const saved = store.upsertJob({
    jobKey: `k-${job.id}`,
    url: job.url,
    company: job.company,
    title: job.title,
    location: job.location,
    remoteType: 'remote',
    description: desc,
  });
  return { ...job, id: saved.id };
}

function insertArtifact(store, job, { verdict = 'APPLY', jdHash = null, selectedResumePath = null, coverPath = null, manifestPath = null, reportPath = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-art-'));
  const sel = selectedResumePath || path.join(dir, 'resume.pdf');
  if (!fs.existsSync(sel)) fs.writeFileSync(sel, '%PDF-1.4 fake', 'utf8');
  const manifest = manifestPath || path.join(dir, 'run_manifest.json');
  if (!fs.existsSync(manifest)) fs.writeFileSync(manifest, JSON.stringify({ input_hashes: { jd_text_sha256: jdHash || sha256Text(job.description) }, fit_verdict: verdict }), 'utf8');
  const report = reportPath || path.join(dir, 'report.json');
  if (!fs.existsSync(report)) fs.writeFileSync(report, JSON.stringify({ verdict, match_score: 80 }), 'utf8');
  store.upsertResumeArtifact({
    jobId: job.id, jdHash: jdHash || sha256Text(job.description), pipelineMode: 'mock', status: 'generated',
    outputDir: dir, resumePdfPath: sel, coverLetterPath: coverPath, reportPath: report, manifestPath: manifest,
    sourceType: 'generated', selectedResumePath: sel, selectedResumeFormat: 'pdf', selectionReason: 'test',
    fitVerdict: verdict, fitReasons: [verdict], fitMetrics: { keyword_coverage: 80 }, fitReport: { verdict }
  });
  return { dir, sel, manifest, report };
}

test('prepareApplication blocks SKIP verdict (never prepares)', async () => {
  const root = makeTempRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  try {
    const job = seedJob(store, makeJob(10), 'JD text');
    insertArtifact(store, job, { verdict: 'SKIP' });
    const res = await prepareApplication({ page: fakePage(), job, profile: makeProfile(), config: baseConfig(root), store, rootDir: root, logger: testLogger, dryRun: false });
    assert.equal(res.status, 'blocked');
    const app = store.getApplicationByJobId(job.id);
    assert.equal(app.status, 'blocked');
    assert.match(app.error || '', /SKIP/);
  } finally { store.close(); }
});

test('prepareApplication forces STRETCH to pending_manual and non-submittable', async () => {
  const root = makeTempRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  try {
    const job = seedJob(store, makeJob(11), 'JD text');
    insertArtifact(store, job, { verdict: 'STRETCH' });
    const res = await prepareApplication({ page: fakePage(), job, profile: makeProfile(), config: baseConfig(root), store, rootDir: root, logger: testLogger, dryRun: false });
    assert.equal(res.status, 'pending_manual');
    assert.equal(res.report.canSubmit, false);
    assert.equal(store.getApplicationByJobId(job.id).status, 'pending_manual');
  } finally { store.close(); }
});

test('prepareApplication allows APPLY to become prepared when safe', async () => {
  const root = makeTempRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  try {
    const job = seedJob(store, makeJob(12), 'JD text');
    // include cover letter so no fallback blocker
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-art-'));
    const cover = path.join(dir, 'cover_letter.txt'); fs.writeFileSync(cover, 'cover', 'utf8');
    insertArtifact(store, job, { verdict: 'APPLY', coverPath: cover });
    const res = await prepareApplication({ page: fakePage(), job, profile: makeProfile(), config: baseConfig(root), store, rootDir: root, logger: testLogger, dryRun: false });
    assert.equal(res.status, 'prepared');
    assert.equal(res.report.fitVerdict, 'APPLY');
    const app = store.getApplicationByJobId(job.id);
    assert.equal(app.status, 'prepared');
    assert.equal(app.resume_path.endsWith('resume.pdf'), true);
  } finally { store.close(); }
});

test('prepareApplication blocks stale JD hash mismatch', async () => {
  const root = makeTempRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  try {
    const job = seedJob(store, makeJob(13), 'Current JD');
    insertArtifact(store, job, { verdict: 'APPLY', jdHash: sha256Text('Old JD') });
    const res = await prepareApplication({ page: fakePage(), job, profile: makeProfile(), config: baseConfig(root), store, rootDir: root, logger: testLogger, dryRun: false });
    assert.equal(res.status, 'blocked');
    assert.match(res.reason || res.application?.error || '', /hash mismatch|Stale/i);
  } finally { store.close(); }
});

test('prepareApplication blocks missing selected resume file', async () => {
  const root = makeTempRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  try {
    const job = seedJob(store, makeJob(14), 'JD text');
    // insertArtifact creates the selected file if missing; delete it afterwards
    // so the stored selected_resume_path genuinely points to a missing file.
    const inserted = insertArtifact(store, job, { verdict: 'APPLY', selectedResumePath: path.join(root, 'missing.pdf') });
    store.upsertResumeArtifact({
      jobId: job.id, jdHash: sha256Text(job.description), pipelineMode: 'mock', status: 'generated', outputDir: root,
      resumePdfPath: path.join(root,'missing.pdf'), selectedResumePath: path.join(root,'missing.pdf'), selectedResumeFormat: 'pdf',
      manifestPath: inserted.manifest, reportPath: inserted.report,
      sourceType:'generated', fitVerdict:'APPLY', fitReasons:['APPLY'], fitMetrics:{}, fitReport:{verdict:'APPLY'}
    });
    if (fs.existsSync(path.join(root, 'missing.pdf'))) fs.unlinkSync(path.join(root, 'missing.pdf'));
    const res = await prepareApplication({ page: fakePage(), job, profile: makeProfile(), config: baseConfig(root), store, rootDir: root, logger: testLogger, dryRun: false });
    assert.equal(res.status, 'blocked');
    assert.match(res.reason || '', /missing|invalid/i);
  } finally { store.close(); }
});

test('prepareApplication skips duplicate when already pending_manual', async () => {
  const root = makeTempRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  try {
    const job = seedJob(store, makeJob(15), 'JD text');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-art-'));
    const cover = path.join(dir, 'cover_letter.txt'); fs.writeFileSync(cover, 'cover', 'utf8');
    insertArtifact(store, job, { verdict: 'STRETCH', coverPath: cover });
    const first = await prepareApplication({ page: fakePage(), job, profile: makeProfile(), config: baseConfig(root), store, rootDir: root, logger: testLogger, dryRun: false });
    assert.equal(first.status, 'pending_manual');
    const second = await prepareApplication({ page: fakePage(), job, profile: makeProfile(), config: baseConfig(root), store, rootDir: root, logger: testLogger, dryRun: false });
    assert.equal(second.status, 'skipped');
    assert.equal(second.reason, 'already_pending_manual');
  } finally { store.close(); }
});

test('changed JD allows fresh preparation instead of preserving old pending_manual', async () => {
  const root = makeTempRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  try {
    const job = seedJob(store, makeJob(17), 'Original JD text');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-art-'));
    const cover = path.join(dir, 'cover_letter.txt'); fs.writeFileSync(cover, 'cover', 'utf8');
    insertArtifact(store, job, { verdict: 'STRETCH', coverPath: cover });
    const first = await prepareApplication({ page: fakePage(), job, profile: makeProfile(), config: baseConfig(root), store, rootDir: root, logger: testLogger, dryRun: false });
    assert.equal(first.status, 'pending_manual');

    // JD changes on Wellfound; a fresh assessment artifact arrives for the new JD.
    const changedJob = { ...job, description: 'Completely changed JD text' };
    insertArtifact(store, changedJob, { verdict: 'APPLY', coverPath: cover });
    const second = await prepareApplication({ page: fakePage(), job: changedJob, profile: makeProfile(), config: baseConfig(root), store, rootDir: root, logger: testLogger, dryRun: false });
    assert.notEqual(second.status, 'skipped');
    assert.equal(second.status, 'prepared');
    assert.equal(store.getApplicationByJobId(job.id).status, 'prepared');
  } finally { store.close(); }
});

test('submitPreparedApplication blocks STRETCH even if autoSubmit enabled', async () => {
  const root = makeTempRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  try {
    const job = seedJob(store, makeJob(16), 'JD text');
    insertArtifact(store, job, { verdict: 'STRETCH' });
    store.upsertApplication({ jobId: job.id, status: 'prepared', mode: 'assisted', confirmationRequired: true, confirmedByHuman: false, resumePath: store.getLatestResumeArtifactByJobId(job.id).selected_resume_path, answers: {} });
    const res = await submitPreparedApplication({ page: fakePage(), job, config: { ...baseConfig(root), application: { mode: 'assisted', autoSubmit: true, requireManualConfirmation: true } }, store, prepared: { report: { canSubmit: true } }, _logger: console });
    assert.notEqual(res.status, 'submitted');
    assert.match(String(res.application?.error || ''), /STRETCH|manual/i);
  } finally { store.close(); }
});
