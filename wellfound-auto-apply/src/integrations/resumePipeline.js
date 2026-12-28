import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { ensureDir, nowIso } from '../utils/helpers.js';

const DEFAULT_PIPELINE_DIR = '../apply';

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function resolvePythonCommand(config) {
  const configured = process.env.APPLY_PYTHON || config?.resumePipeline?.python || process.env.PYTHON;
  if (configured) return { command: configured, argsPrefix: [] };
  // Windows launcher fallback is common; keep explicit.
  return { command: 'python', argsPrefix: [] };
}

function normalizeMode(mode) {
  const m = String(mode || 'mock').toLowerCase();
  if (m === 'ollama') return 'ollama';
  if (m === 'mock' || m === 'offline') return 'mock';
  if (m === 'live' || m === 'live_free' || m === 'live-free') return 'live';
  throw new Error('Unsupported resume mode: ' + mode);
}

function parseOutputDir(stdout, stderr) {
  const text = `${stdout || ''}\n${stderr || ''}`;
  const m = text.match(/Output folder\s*:\s*(.+)/i);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
}

function newestDir(parentDir) {
  if (!fs.existsSync(parentDir)) return null;
  const entries = fs.readdirSync(parentDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const full = path.join(parentDir, e.name);
      const stat = fs.statSync(full);
      return { full, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries[0]?.full || null;
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function existingPath(p) {
  if (!p) return null;
  return fs.existsSync(p) ? p : null;
}

function collectArtifactsFromDir(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const manifestPath = existingPath(path.join(dir, 'run_manifest.json'));
  const reportPath = existingPath(path.join(dir, 'report.json'));
  const manifest = manifestPath ? safeReadJson(manifestPath) : null;
  const report = reportPath ? safeReadJson(reportPath) : null;
  const resumeTexPath = existingPath(path.join(dir, 'resume.tex'));
  const resumeDocxPath = existingPath(path.join(dir, 'resume.docx'));
  const resumePdfPath = existingPath(path.join(dir, 'resume.pdf'));
  const coverLetterTxtPath = existingPath(path.join(dir, 'cover_letter.txt'));
  const coverLetterDocxPath = existingPath(path.join(dir, 'cover_letter.docx'));
  // Prefer the readable TXT artifact for text insertion; DOCX remains in availableFiles.
  const coverLetterPath = coverLetterTxtPath || coverLetterDocxPath;

  const availableFiles = [];
  for (const [type, p] of [
    ['resume_pdf', resumePdfPath],
    ['resume_docx', resumeDocxPath],
    ['resume_tex', resumeTexPath],
    ['cover_letter_docx', coverLetterDocxPath],
    ['cover_letter_txt', coverLetterTxtPath],
    ['report_json', reportPath],
    ['manifest_json', manifestPath]
  ]) {
    if (p) availableFiles.push({ type, path: p, name: path.basename(p) });
  }

  return {
    outputDir: dir,
    manifestPath,
    reportPath,
    manifest,
    report,
    resumeTexPath,
    resumeDocxPath,
    resumePdfPath,
    coverLetterTxtPath,
    coverLetterDocxPath,
    coverLetterPath,
    availableFiles
  };
}

function validateArtifactAssociation({ artifacts, expectedJdHash, job: _job }) {
  const errors = [];
  if (!artifacts) {
    errors.push('No artifact directory found.');
    return { errors, warnings: [] };
  }
  if (!artifacts.resumeTexPath && !artifacts.resumeDocxPath && !artifacts.resumePdfPath) {
    errors.push('Missing resume output (expected at least one of resume.tex/resume.docx/resume.pdf).');
  }
  // PDF may be unavailable when no LaTeX compiler is installed; do not hard-fail.
  // Cover letter may be absent when pipeline skips/blocks it (e.g. fit gate SKIP) or config disables it.
  // Treat as warning, not hard failure, if core resume + manifest/report exist.
  const warnings = [];
  if (!artifacts.coverLetterPath) warnings.push('Cover letter output not produced (may be skipped/disabled by pipeline).');
  if (!artifacts.resumePdfPath) warnings.push('PDF not produced (no LaTeX compiler or pipeline did not emit PDF).');
  if (!artifacts.reportPath) errors.push('Missing report.json output.');
  if (!artifacts.manifestPath) errors.push('Missing run_manifest.json output.');

  const manifestHash = artifacts.manifest?.input_hashes?.jd_text_sha256 || null;
  if (expectedJdHash && manifestHash && manifestHash !== expectedJdHash) {
    errors.push(`JD hash mismatch (expected ${expectedJdHash}, got ${manifestHash}).`);
  }
  if (expectedJdHash && !manifestHash) {
    errors.push('Manifest missing jd_text_sha256; cannot verify artifact/job association.');
  }
  return { errors, warnings };
}

// Real D:\apply completed-run exit codes (app/outcome.py): APPLY=0, SKIP=3, STRETCH=5, DRAFT=6.
// Non-zero codes 3/5/6 are completed assessments, not execution failures; 1/2/4 are failures.
export const COMPLETED_PIPELINE_EXIT_CODES = new Set([0, 3, 5, 6]);

export function extractFitAssessment({ artifacts, stdout = '', stderr = '', exitCode = null }) {
  const errors = [];
  const report = artifacts?.report || null;
  const manifest = artifacts?.manifest || null;
  const rawVerdict = manifest?.fit_verdict ?? report?.fit_verdict ?? report?.verdict ?? report?.fit_gate?.verdict ?? null;
  const normalized = String(rawVerdict || '').trim().toUpperCase();
  const allowed = new Set(['APPLY', 'STRETCH', 'SKIP']);
  const outcome = String(report?.outcome ?? manifest?.outcome ?? '').trim().toUpperCase();
  // A permissive field must never override a stricter assessment.
  const signals = [report?.outcome, manifest?.outcome, report?.verdict, report?.fit_verdict,
    report?.fit_gate?.verdict, manifest?.fit_verdict].map(v => String(v || '').trim().toUpperCase());
  const codes = [exitCode, report?.exit_code, manifest?.exit_code].map(Number);
  const blockedFlag = report?.blocked === true || manifest?.blocked === true || signals.includes('DRAFT') || codes.includes(6);
  const skipFlag = report?.skip === true || signals.includes('SKIP') || codes.includes(3);
  const lowMatchFlag = report?.low_match === true || signals.includes('STRETCH') || codes.includes(5);

  let verdict = null;
  if (rawVerdict && !allowed.has(normalized)) {
    errors.push(`Invalid fit verdict in pipeline output: ${String(rawVerdict)}`);
  }
  if (!rawVerdict) {
    const text = `${stdout || ''}\n${stderr || ''}`;
    const m = text.match(/Fit verdict\s*:\s*(APPLY|STRETCH|SKIP)\b/i);
    if (m) verdict = m[1].toUpperCase();
  }
  // Effective verdict is the most conservative interpretation of verdict + outcome.
  if (blockedFlag) {
    errors.push('D:/apply run is blocked/DRAFT (final validation blocked); artifacts must not be used for application preparation.');
  } else if (skipFlag || normalized === 'SKIP' || verdict === 'SKIP') {
    verdict = 'SKIP';
  } else if (normalized === 'STRETCH' || outcome === 'STRETCH' || lowMatchFlag) {
    verdict = 'STRETCH';
  } else if (normalized === 'APPLY' && (!outcome || outcome === 'APPLY')) {
    verdict = 'APPLY';
  }
  if (!verdict && !blockedFlag) errors.push('Missing fit verdict from D:/apply report/manifest.');
  if (!report || typeof report !== 'object') errors.push('Missing or invalid report.json; cannot read fit assessment.');
  if (!manifest || typeof manifest !== 'object') errors.push('Missing or invalid run_manifest.json; cannot verify fit assessment.');
  if (exitCode == null) {
    errors.push('Resume pipeline did not complete (no exit code).');
  } else if (!COMPLETED_PIPELINE_EXIT_CODES.has(Number(exitCode))) {
    errors.push(`Resume pipeline exited with code ${exitCode} (not a completed D:/apply outcome).`);
  }
  if (blockedFlag) verdict = null;

  const reasons = [];
  const gateReasons = Array.isArray(report?.fit_gate?.reasons) ? report.fit_gate.reasons.filter(Boolean) : [];
  reasons.push(...gateReasons);
  if (verdict === 'SKIP') {
    if (!reasons.length) reasons.push('D:/apply fit gate verdict is SKIP.');
    const missingMust = Array.isArray(report?.fit_gate?.missing_must) ? report.fit_gate.missing_must.slice(0, 6) : [];
    const missing = Array.isArray(report?.missing_keywords) ? report.missing_keywords.slice(0, 8) : [];
    if (missingMust.length) reasons.push(`Missing must-haves: ${missingMust.join(', ')}`);
    else if (missing.length) reasons.push(`Missing keywords: ${missing.join(', ')}`);
  } else if (verdict === 'STRETCH') {
    if (!reasons.length) reasons.push('D:/apply fit gate verdict is STRETCH (manual review required).');
  } else if (verdict === 'APPLY') {
    if (!reasons.length) reasons.push('D:/apply fit gate verdict is APPLY.');
  }
  const metrics = {
    keyword_coverage: report?.keyword_coverage ?? report?.match_score ?? null,
    evidence_integrity: report?.deterministic_metrics?.evidence_integrity ?? null,
    required_requirement_evidence: report?.deterministic_metrics?.required_requirement_evidence ?? null,
    status: report?.status ?? manifest?.validation_outcome ?? null,
    outcome: outcome || null,
    exit_code: report?.exit_code ?? manifest?.exit_code ?? (exitCode == null ? null : Number(exitCode)),
    skip: report?.skip ?? null,
    blocked: report?.blocked ?? null,
    low_match: report?.low_match ?? null,
    fit_gate_scores: report?.fit_gate?.scores ?? null,
    missing_must: report?.fit_gate?.missing_must ?? null,
    missing_preferred: report?.fit_gate?.missing_preferred ?? null
  };
  return { verdict, rawVerdict: rawVerdict ? String(rawVerdict) : null, outcome: outcome || null, reasons, errors, metrics, reportPresent: !!report, manifestPresent: !!manifest };
}

export async function runResumePipelineForJob({
  job,
  config,
  rootDir,
  logger = null,
  mode,
  timeoutMs = 300000,
  force = false
}) {
  if (!job || !job.id) throw new Error('Job with id is required.');
  const jdText = String(job.description || '').trim();
  if (!jdText) {
    throw new Error(`Job ${job.id} has no description/JD text to send to the resume pipeline.`);
  }

  const pipelineDir = path.resolve(rootDir, config?.resumePipeline?.dir || config?.resumePipeline?.pipelineDir || DEFAULT_PIPELINE_DIR);
  const mainPy = path.join(pipelineDir, 'main.py');
  if (!fs.existsSync(mainPy)) {
    throw new Error(`Resume pipeline entry point not found at ${mainPy}`);
  }

  const resolvedMode = normalizeMode(mode || config?.resumePipeline?.mode || 'mock');
  const jdHash = sha256Text(jdText);
  const identity = sha256Text(JSON.stringify([pipelineDir, job.title, job.company, jdHash]));
  const artifactsRoot = path.resolve(rootDir, config?.resumePipeline?.artifactsDir || path.join('data', 'artifacts'));
  const jobArtifactDir = path.join(artifactsRoot, `job-${job.id}`, resolvedMode);
  ensureDir(jobArtifactDir);

  // Reuse existing artifacts for same job+JD hash unless forced. The cached
  // report/manifest must still validate and yield the existing fit verdict.
  if (!force) {
    const lastRun = safeReadJson(path.join(jobArtifactDir, 'completed.json'));
    const existing = lastRun?.identity === identity ? lastRun.outputDir : null;
    const existingArtifacts = collectArtifactsFromDir(existing);
    const association = validateArtifactAssociation({ artifacts: existingArtifacts, expectedJdHash: jdHash, job });
    const cachedExitCode = lastRun?.exitCode;
    const fit = extractFitAssessment({ artifacts: existingArtifacts, exitCode: cachedExitCode });
    if (existingArtifacts && association.errors.length === 0 && fit.errors.length === 0 && fit.verdict) {
      logger?.info?.('Reusing existing generated resume artifacts for job/JD hash.', { jobId: job.id, outputDir: existingArtifacts.outputDir, fitVerdict: fit.verdict });
      return {
        ok: true,
        reused: true,
        jobId: job.id,
        jdHash,
        mode: resolvedMode,
        pipelineDir,
        outputDir: existingArtifacts.outputDir,
        paths: existingArtifacts,
        fitVerdict: fit.verdict,
        fitReasons: fit.reasons,
        fitMetrics: fit.metrics,
        fitReport: existingArtifacts.report || null,
        fitErrors: [],
        stdout: '',
        stderr: '',
        exitCode: Number(cachedExitCode),
        timedOut: false,
        durationMs: 0,
        startedAt: nowIso(),
        finishedAt: nowIso(),
        error: null,
        warnings: association.warnings || []
      };
    }
  }

  // A failed or concurrent process must never inherit another run's output.
  const runDir = fs.mkdtempSync(path.join(jobArtifactDir, 'run-'));
  const jdFile = path.join(runDir, `jd-${jdHash.slice(0, 12)}.txt`);
  fs.writeFileSync(jdFile, jdText, 'utf8');

  const python = resolvePythonCommand(config);
  const args = [
    ...python.argsPrefix,
    mainPy,
    '--jd', jdFile,
    '--company', String(job.company || 'Unknown Company'),
    '--role', String(job.title || 'Unknown Role'),
    '--out', runDir
  ];
  // Preserve free/offline/mock safety by default.
  if (resolvedMode === 'mock') args.push('--mock');
  if (resolvedMode === 'ollama') args.push('--ollama');
  if (resolvedMode === 'live') args.push('--live');

  const startedAt = Date.now();
  logger?.info?.('Starting resume pipeline', { jobId: job.id, mode: resolvedMode, pipelineDir, jdHash });

  const result = await new Promise((resolve) => {
    const child = spawn(python.command, args, {
      cwd: pipelineDir,
      env: { ...process.env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      resolve({ ok: false, exitCode: null, timedOut: true, stdout, stderr, error: `Resume pipeline timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, exitCode: null, timedOut: false, stdout, stderr, error: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, exitCode: code, timedOut: false, stdout, stderr, error: code === 0 ? null : `Resume pipeline exited with code ${code}` });
    });
  });

  const hintedDir = parseOutputDir(result.stdout, result.stderr);
  const outputDir = (hintedDir && path.dirname(path.resolve(hintedDir)) === runDir && fs.existsSync(hintedDir))
    ? hintedDir : newestDir(runDir);
  const artifacts = collectArtifactsFromDir(outputDir);
  const association = validateArtifactAssociation({ artifacts, expectedJdHash: jdHash, job });
  const associationErrors = association.errors || [];
  const fit = extractFitAssessment({ artifacts, stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode });

  const warnings = [...(association.warnings || [])];
  if (!fit.verdict) warnings.push('Fit verdict unavailable; this run cannot be used for application gating.');
  // ok means "valid completed assessment + artifacts" (APPLY/STRETCH/SKIP), not
  // "safe to submit". Exit codes 3 (SKIP) and 5 (STRETCH) are completed runs.
  const ok = associationErrors.length === 0 && fit.errors.length === 0 && !!fit.verdict;
  const error = ok ? null : [
    ...associationErrors,
    ...fit.errors,
    (result.exitCode == null || !COMPLETED_PIPELINE_EXIT_CODES.has(Number(result.exitCode)) ? result.error : null)
  ].filter(Boolean).join(' | ') || null;

  const payload = {
    ok,
    reused: false,
    jobId: job.id,
    jdHash,
    mode: resolvedMode,
    pipelineDir,
    outputDir: artifacts?.outputDir || outputDir || null,
    paths: artifacts,
    fitVerdict: fit.verdict,
    fitRawVerdict: fit.rawVerdict,
    fitOutcome: fit.outcome,
    fitReasons: fit.reasons,
    fitMetrics: fit.metrics,
    fitReport: artifacts?.report || null,
    fitErrors: fit.errors,
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    timedOut: !!result.timedOut,
    durationMs: Date.now() - startedAt,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: nowIso(),
    error,
    warnings
  };

  if (ok) {
    const marker = path.join(runDir, 'completed.json');
    fs.writeFileSync(marker, JSON.stringify({ identity, outputDir, exitCode: result.exitCode }));
    fs.renameSync(marker, path.join(jobArtifactDir, 'completed.json'));
  }
  if (ok) logger?.info?.('Resume pipeline completed', { jobId: job.id, outputDir: payload.outputDir, jdHash, fitVerdict: payload.fitVerdict });
  else logger?.error?.('Resume pipeline failed or verdict invalid', { jobId: job.id, error, outputDir: payload.outputDir, fitVerdict: payload.fitVerdict });

  return payload;
}
