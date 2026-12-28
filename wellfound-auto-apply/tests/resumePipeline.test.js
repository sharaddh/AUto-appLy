import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { sha256Text, runResumePipelineForJob } from '../src/integrations/resumePipeline.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wf-rp-'));
}

function writeFakePipeline(dir) {
  fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
  // minimal files not needed; adapter checks main.py exists
  const mainPy = path.join(dir, 'main.py');
  fs.writeFileSync(mainPy, `
import argparse, json, os, hashlib
p = argparse.ArgumentParser()
p.add_argument('--jd')
p.add_argument('--company')
p.add_argument('--role')
p.add_argument('--out')
p.add_argument('--mock', action='store_true')
p.add_argument('--live', action='store_true')
p.add_argument('--ollama', action='store_true')
args = p.parse_args()
jd = open(args.jd, encoding='utf-8').read()
jd_hash = hashlib.sha256(jd.encode('utf-8')).hexdigest()
out = os.path.join(args.out, 'fake_company__fake_role__20260101-000000')
os.makedirs(out, exist_ok=True)
open(os.path.join(out,'resume.tex'), 'w', encoding='utf-8').write('\\\\documentclass{article}\\\\begin{document}ok\\\\end{document}')
open(os.path.join(out,'resume.pdf'), 'wb').write(b'%PDF-1.4 fake')
open(os.path.join(out,'cover_letter.txt'), 'w', encoding='utf-8').write('cover letter')
open(os.path.join(out,'cover_letter.docx'), 'wb').write(b'fake')
json.dump({'role': args.role, 'company': args.company, 'verdict': 'APPLY', 'match_score': 75, 'deterministic_metrics': {'evidence_integrity': 1.0}}, open(os.path.join(out,'report.json'),'w'))
json.dump({'schema_version':'1.0','input_hashes':{'jd_text_sha256': jd_hash}, 'role':args.role,'company':args.company, 'fit_verdict': 'APPLY'}, open(os.path.join(out,'run_manifest.json'),'w'))
print('Output folder: ' + out)
print('Fit verdict: APPLY')
`, 'utf8');
  return mainPy;
}

test('sha256Text is stable', () => {
  assert.equal(sha256Text('hello'), sha256Text('hello'));
  assert.notEqual(sha256Text('hello'), sha256Text('hello '));
});

test('runResumePipelineForJob invokes pipeline and returns artifact paths', async () => {
  const dir = tmpDir();
  const pipelineDir = path.join(dir, 'apply');
  fs.mkdirSync(pipelineDir, { recursive: true });
  writeFakePipeline(pipelineDir);

  const job = { id: 42, title: 'Software Engineer Intern', company: 'Acme', description: 'Build React apps with Node.js' };
  const config = { resumePipeline: { dir: pipelineDir, python: 'python', mode: 'mock', timeoutMs: 30000, artifactsDir: path.join(dir, 'artifacts') } };
  const logger = { info() {}, error() {}, warn() {} };
  const result = await runResumePipelineForJob({ job, config, rootDir: dir, logger, mode: 'mock' });

  assert.equal(result.ok, true);
  assert.equal(result.jobId, 42);
  assert.equal(result.reused, false);
  assert.equal(result.fitVerdict, 'APPLY');
  assert.ok(result.jdHash);
  assert.ok(result.paths.resumeTexPath && fs.existsSync(result.paths.resumeTexPath));
  assert.ok(result.paths.resumePdfPath && fs.existsSync(result.paths.resumePdfPath));
  assert.ok(result.paths.coverLetterPath && fs.existsSync(result.paths.coverLetterPath));
  assert.ok(result.paths.manifestPath && fs.existsSync(result.paths.manifestPath));
  const manifest = JSON.parse(fs.readFileSync(result.paths.manifestPath, 'utf8'));
  assert.equal(manifest.input_hashes.jd_text_sha256, result.jdHash);

  // second run should reuse cached artifacts and return the cached verdict
  const result2 = await runResumePipelineForJob({ job, config, rootDir: dir, logger, mode: 'mock' });
  assert.equal(result2.ok, true);
  assert.equal(result2.reused, true);
  assert.equal(result2.fitVerdict, 'APPLY');
  assert.ok(Array.isArray(result2.fitReasons));
  assert.ok(result2.fitMetrics && typeof result2.fitMetrics === 'object');
  assert.equal(result2.paths.resumePdfPath, result.paths.resumePdfPath);
});

test('runResumePipelineForJob fails when JD hash mismatches manifest', async () => {
  const dir = tmpDir();
  const pipelineDir = path.join(dir, 'apply');
  fs.mkdirSync(pipelineDir, { recursive: true });
  const mainPy = path.join(pipelineDir, 'main.py');
  fs.writeFileSync(mainPy, `
import argparse, json, os
p = argparse.ArgumentParser()
p.add_argument('--jd')
p.add_argument('--company')
p.add_argument('--role')
p.add_argument('--out')
p.add_argument('--mock', action='store_true')
args = p.parse_args()
out = os.path.join(args.out, 'bad')
os.makedirs(out, exist_ok=True)
open(os.path.join(out,'resume.tex'),'w').write('x')
open(os.path.join(out,'cover_letter.txt'),'w').write('x')
json.dump({'role':'r','company':'c'}, open(os.path.join(out,'report.json'),'w'))
json.dump({'input_hashes':{'jd_text_sha256':'wrong'}}, open(os.path.join(out,'run_manifest.json'),'w'))
print('Output folder: ' + out)
`, 'utf8');
  const job = { id: 1, title: 'Role', company: 'Co', description: 'real jd' };
  const config = { resumePipeline: { dir: pipelineDir, python: 'python', mode: 'mock', timeoutMs: 30000, artifactsDir: path.join(dir, 'artifacts') } };
  const result = await runResumePipelineForJob({ job, config, rootDir: dir, logger: {info(){},error(){},warn(){}}, mode: 'mock' });
  assert.equal(result.ok, false);
  assert.match(result.error, /JD hash mismatch/);
});

test('cache isolates modes, job identity and failed reruns', async () => {
  const rootDir = tmpDir();
  const main = writeFakePipeline(path.join(rootDir, 'apply'));
  const config = { resumePipeline: { dir: 'apply', mode: 'mock' } };
  const job = { id: 1, title: 'Engineer', company: 'One', description: 'Python' };
  const run = () => runResumePipelineForJob({ job, config, rootDir });
  assert.equal((await run()).ok, true);
  config.resumePipeline.mode = 'live';
  const live = await run();
  assert.equal(live.mode, 'live');
  assert.equal(live.reused, false);
  job.company = 'Two';
  assert.equal((await run()).reused, false);
  fs.writeFileSync(main, 'print("No output")');
  const failed = await runResumePipelineForJob({ job, config, rootDir, force: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.paths, null);
});

test('local inference uses its own CLI switch and cache', async () => {
  const rootDir = tmpDir();
  const main = writeFakePipeline(path.join(rootDir, 'apply'));
  fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace('args = p.parse_args()',
    'args = p.parse_args()\nassert args.ollama and not args.mock and not args.live'));
  const config = { resumePipeline: { dir: 'apply', mode: 'ollama' } };
  const job = { id: 3, title: 'Engineer', company: 'Three', description: 'Systems' };
  const result = await runResumePipelineForJob({ job, config, rootDir });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'ollama');
  await assert.rejects(runResumePipelineForJob({ job, config, rootDir, mode: 'unknown' }), /Unsupported/);
});
