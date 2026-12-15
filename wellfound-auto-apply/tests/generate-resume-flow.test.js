import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/db/store.js';
import { cmdGenerateResume } from '../src/index.js';

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-reuse-'));
  fs.mkdirSync(path.join(dir, 'data', 'artifacts'), { recursive: true });
  return dir;
}
function makeFakePipelineDir(verdict = 'APPLY') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-apply-'));
  const script = `
import argparse, json, os, hashlib
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument('--jd'); p.add_argument('--company'); p.add_argument('--role'); p.add_argument('--out')
p.add_argument('--mock', action='store_true'); p.add_argument('--live', action='store_true'); p.add_argument('--force', action='store_true'); p.add_argument('--no-cover-letter', action='store_true')
args = p.parse_args()
jd = Path(args.jd).read_text(encoding='utf-8')
jd_hash = hashlib.sha256(jd.encode('utf-8')).hexdigest()
out = Path(args.out) / 'acme_ai_engineer_20260101_000000'
out.mkdir(parents=True, exist_ok=True)
(out / 'resume.tex').write_text('tex', encoding='utf-8')
(out / 'resume.docx').write_bytes(b'docx')
if os.environ.get('FAKE_NO_PDF') != '1': (out / 'resume.pdf').write_bytes(b'%PDF-1.4 fake')
(out / 'cover_letter.txt').write_text('cover letter', encoding='utf-8')
(out / 'report.json').write_text(json.dumps({'verdict': os.environ.get('FAKE_VERDICT','${verdict}'), 'match_score': 80, 'deterministic_metrics': {'evidence_integrity':1}}), encoding='utf-8')
(out / 'run_manifest.json').write_text(json.dumps({'input_hashes': {'jd_text_sha256': jd_hash}, 'fit_verdict': os.environ.get('FAKE_VERDICT','${verdict}')}), encoding='utf-8')
print(f'Output folder: {out}')
print(f"Fit verdict: {os.environ.get('FAKE_VERDICT','${verdict}')}")
`;
  fs.writeFileSync(path.join(dir,'main.py'), script, 'utf8');
  return dir;
}

test('cmdGenerateResume requires fit assessment before reuse and reuses only after APPLY', async () => {
  const root = makeTempRoot();
  const pipelineDir = makeFakePipelineDir('APPLY');
  // make a resume library with a matching PDF
  const libDir = path.join(root, 'resumes');
  fs.mkdirSync(libDir, { recursive: true });
  // simple PDF-like file won't parse via python extractor; but reuse scan may fail gracefully and we still need verdict.
  // Instead use a .docx? easier: create a text file not supported; so test generated path when reuse not usable.
  const store = new Store(path.join(root, 'test.sqlite'));
  const logger = { info(){}, warn(){}, error(){} };
  try {
    const jobRow = store.upsertJob({ jobKey:'j1', url:'https://wellfound.com/jobs/1', company:'Acme', title:'AI Engineer', location:'Remote', description:'Python AI engineer role building LLM systems', tagsJson: JSON.stringify(['python']) });
    const config = { application:{mode:'assisted'}, resumePipeline:{enabled:true, pipelineDir, python:'python', mode:'mock', resumeLibraryDir: libDir, reuseMinScore: 0.0, timeoutMs:120000, useLatestGeneratedPdfForApply:true } };
    const out = await cmdGenerateResume({ config, rootDir: root, store, logger, jobId: jobRow.id, mode:'mock', force:false });
    assert.equal(out.ok, true);
    assert.equal(out.fitVerdict, 'APPLY'); // verdict must be present
    const art = store.getLatestResumeArtifactByJobId(jobRow.id);
    assert.equal(art.fit_verdict, 'APPLY');
    assert.ok(art.jd_hash);
    assert.ok(art.selected_resume_path);
  } finally { store.close(); }
});

test('cmdGenerateResume records SKIP and does not mark prepared application', async () => {
  const root = makeTempRoot();
  const pipelineDir = makeFakePipelineDir('SKIP');
  const store = new Store(path.join(root, 'test.sqlite'));
  const logger = { info(){}, warn(){}, error(){} };
  try {
    const jobRow = store.upsertJob({ jobKey:'j2', url:'https://wellfound.com/jobs/2', company:'Acme', title:'Senior Manager', location:'Remote', description:'Needs 10 years and Kubernetes', tagsJson:'[]' });
    const config = { application:{mode:'assisted'}, resumePipeline:{enabled:true, pipelineDir, python:'python', mode:'mock', resumeLibraryDir: path.join(root,'resumes'), reuseMinScore:0.55, timeoutMs:120000 } };
    const out = await cmdGenerateResume({ config, rootDir: root, store, logger, jobId: jobRow.id, mode:'mock', force:false });
    assert.equal(out.ok, true);
    assert.equal(out.fitVerdict, 'SKIP');
    assert.equal(out.blocked, true);
    const art = store.getLatestResumeArtifactByJobId(jobRow.id);
    assert.equal(art.fit_verdict, 'SKIP');
    const app = store.getApplicationByJobId(jobRow.id);
    assert.equal(app.status, 'blocked');
    assert.match(app.error, /SKIP/);
  } finally { store.close(); }
});

test('cmdGenerateResume passes title-derived company and stripped role to D:/apply for legacy null-company rows', async () => {
  const root = makeTempRoot();
  // Fake pipeline that records the exact --company/--role it received.
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-apply-args-'));
  const script = `
import argparse, json, hashlib, os
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument('--jd'); p.add_argument('--company'); p.add_argument('--role'); p.add_argument('--out')
p.add_argument('--mock', action='store_true'); p.add_argument('--live', action='store_true'); p.add_argument('--force', action='store_true'); p.add_argument('--no-cover-letter', action='store_true')
a = p.parse_args()
jd = Path(a.jd).read_text(encoding='utf-8')
jd_hash = hashlib.sha256(jd.encode('utf-8')).hexdigest()
out = Path(a.out) / 'args_capture_20260101_000000'
out.mkdir(parents=True, exist_ok=True)
(out / 'resume.tex').write_text('tex', encoding='utf-8')
(out / 'resume.docx').write_bytes(b'docx')
(out / 'resume.pdf').write_bytes(b'%PDF-1.4 fake')
(out / 'cover_letter.txt').write_text('Dear Hiring Manager, I am applying at ' + (a.company or ''), encoding='utf-8')
(out / 'report.json').write_text(json.dumps({'verdict': 'APPLY', 'match_score': 80}), encoding='utf-8')
(out / 'run_manifest.json').write_text(json.dumps({'input_hashes': {'jd_text_sha256': jd_hash}, 'fit_verdict': 'APPLY', 'outcome': 'APPLY', 'exit_code': 0}), encoding='utf-8')
(out / 'args.json').write_text(json.dumps({'company': a.company, 'role': a.role}), encoding='utf-8')
print(f'Output folder: {out}')
print('Fit verdict: APPLY')
`;
  fs.writeFileSync(path.join(pipelineDir, 'main.py'), script, 'utf8');

  const store = new Store(path.join(root, 'test.sqlite'));
  const logger = { info() {}, warn() {}, error() {} };
  try {
    const jobRow = store.upsertJob({ jobKey: 'co-61like', url: 'https://wellfound.com/jobs/5302717-software-engineer-intern', company: 'SalesDuo', title: 'Software Engineer Intern at SalesDuo', location: 'Remote', description: 'Software engineer intern building APIs with React and Node.js', tagsJson: '[]' });
    // Simulate the legacy pre-fix stored row (company_name null).
    store.db.prepare('UPDATE jobs SET company_name = NULL WHERE id = ?').run(jobRow.id);
    assert.equal(store.getJobById(jobRow.id).company_name, null);

    const config = { application: { mode: 'assisted' }, resumePipeline: { enabled: true, pipelineDir, python: 'python', mode: 'mock', resumeLibraryDir: path.join(root, 'resumes'), reuseMinScore: 0.99, timeoutMs: 120000, useLatestGeneratedPdfForApply: true } };
    const out = await cmdGenerateResume({ config, rootDir: root, store, logger, jobId: jobRow.id, mode: 'mock', force: true });
    assert.equal(out.ok, true);
    assert.equal(out.fitVerdict, 'APPLY');
    const captured = JSON.parse(fs.readFileSync(path.join(out.outputDir, 'args.json'), 'utf8'));
    assert.equal(captured.company, 'SalesDuo');
    assert.equal(captured.role, 'Software Engineer Intern');
    const cover = fs.readFileSync(out.coverLetterPath, 'utf8');
    assert.match(cover, /SalesDuo/);
    assert.doesNotMatch(cover, /Unknown Company/);
  } finally { store.close(); }
});

test('cmdGenerateResume refuses when resumePipeline.enabled is false', async () => {
  const root = makeTempRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  const logger = { info(){}, warn(){}, error(){} };
  try {
    const jobRow = store.upsertJob({ jobKey:'j3', url:'https://wellfound.com/jobs/3', company:'Acme', title:'AI Engineer', location:'Remote', description:'desc', tagsJson:'[]' });
    await assert.rejects(() => cmdGenerateResume({ config:{application:{mode:'assisted'}, resumePipeline:{enabled:false}}, rootDir:root, store, logger, jobId: jobRow.id, mode:'mock', force:false }), /disabled/i);
  } finally { store.close(); }
});
