import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadCandidateProfile, validateRuntimeSafety } from './config.js';
import { openStore } from './db/store.js';
import { Logger } from './utils/logger.js';
import { ensureDir, nowIso } from './utils/helpers.js';
import { launchBrowser, newPage, requireLogin, verifySessionPersistence } from './browser/browser.js';
import { discoverJobs } from './discovery/wellfound.js';
import { scoreJob } from './matching/matcher.js';
import { applyToJob } from './application/apply.js';
import { startBridge } from './controllerBridge/server.js';
import { startDashboard } from './dashboard/server.js';
import { KnowledgeBase } from './whatsapp/knowledgeBase.js';
import { createWhatsAppClient } from './whatsapp/client.js';
import { WhatsAppService } from './whatsapp/service.js';
import { startWhatsAppServer } from './whatsapp/server.js';
import { runResumePipelineForJob, sha256Text } from './integrations/resumePipeline.js';
import { emitAssessmentEvent, flushControllerOutbox, getBridgeConfig } from './controllerBridge/emit.js';
import { indexResumeLibrary, selectBestExistingResume } from './integrations/resumeLibrary.js';
import { resolveCompanyName, stripCompanyFromTitle } from './utils/companyName.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function printHelp() {
  console.log(`
Wellfound Job Bot

Usage:
  node src/index.js <command> [options]

Commands:
  login          Open a browser so you can log in to Wellfound manually (session is saved).
  session-check  Verify browser launch + session persistence (relaunches browser and captures snapshots).
  discover        Discover jobs from configured Wellfound role/search pages and store them.
  match           Score stored jobs against config + candidate profile.
  generate-resume Generate tailored resume/cover-letter artifacts for one discovered job via D:/apply pipeline.
  prepare         Prepare top matching applications (fills forms, does NOT submit unless configured).
  apply           Same as prepare, but may submit only when autoSubmit is enabled and confirmation rules pass.
  run             Run discover + match + prepare/apply in one go.
  dashboard      Start local dashboard server.
  whatsapp       Start local WhatsApp Web/mock API (manual QR in web mode).
  stats          Print current stats.

Options:
  --config <path>        Config file path (default: config.json)
  --dry-run              Do not submit; fill/inspect only.
  --limit <n>            Max jobs to process for prepare/apply.
  --job-id <n>           Job ID (required for generate-resume).
  --mode <mock|ollama|live>     Resume pipeline mode for generate-resume (default: config.resumePipeline.mode or mock).
  --force                Regenerate resume artifacts even if same JD hash already exists.
  --headed               Force headed browser (default comes from config).
  --help                 Show help.

Safety:
  - No password storage. Login is manual in the opened browser.
  - Does not bypass CAPTCHAs or anti-bot measures.
  - Submission is assisted: autoSubmit defaults to false and confirmation is required.
  - Only Wellfound on-site application flows are supported.
`);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--headed') args.headed = true;
    else if (a === '--force') args.force = true;
    else if (a === '--config') args.config = argv[++i];
    else if (a === '--limit') args.limit = Number(argv[++i]);
    else if (a === '--job-id') args.jobId = Number(argv[++i]);
    else if (a === '--mode') args.mode = argv[++i];
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      args[k] = v ?? true;
    } else {
      args._.push(a);
    }
  }
  return args;
}

async function withBrowser(config, rootDir, fn) {
  const context = await launchBrowser(config, rootDir);
  const page = await newPage(context);
  try {
    return await fn({ context, page });
  } finally {
    await context.close().catch(() => {});
  }
}

async function ensureLoggedInOrExplain(page, config, logger) {
  const ok = await requireLogin(page, config);
  if (ok) return true;
  logger.warn('Not logged in to Wellfound. Run `node src/index.js login` and sign in manually in the opened browser.');
  console.log('\nLogin required.');
  console.log('1. Run: node src/index.js login');
  console.log('2. Sign in to Wellfound in the opened browser window.');
  console.log('3. After you see your logged-in jobs page, close the browser and rerun this command.');
  return false;
}

async function cmdLogin({ config, rootDir, logger }) {
  config.browser.headless = false;
  await withBrowser(config, rootDir, async ({ page }) => {
    await page.goto(config.platform.jobsUrl, { waitUntil: 'domcontentloaded' });
    logger.info('Browser opened. Please log in manually. Do not share credentials with this tool.');
    console.log('\nA browser window was opened.');
    console.log('Log in to Wellfound manually, then navigate to your jobs page.');
    console.log('When finished, return here and press Ctrl+C to close, or close the browser window.');
    // Keep process alive while user logs in.
    await page.waitForEvent('close', { timeout: 15 * 60 * 1000 }).catch(err => {
      if (!page.isClosed() && err.name !== 'TimeoutError') throw err;
    });
  });
}

async function cmdSessionCheck({ config, rootDir, logger }) {
  const result = await verifySessionPersistence({ config, rootDir, logger, gotoUrl: config.platform.jobsUrl });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
  return result;
}

async function cmdDiscover({ config, rootDir, store, logger }) {
  const runId = store.startRun('discover');
  const stats = { discovered: 0, saved: 0, errors: 0, urls: [] };
  try {
    const result = await withBrowser(config, rootDir, async ({ page }) => {
      const loggedIn = await ensureLoggedInOrExplain(page, config, logger);
      // Discovery may work partially while logged out, but logged in is preferred for relevance.
      if (!loggedIn) logger.warn('Continuing discovery without confirmed login; results may be limited.');
      return await discoverJobs({
        page, config, rootDir,
        onJob: async (job) => {
          const saved = store.upsertJob(job);
          stats.saved++;
          store.logEvent({ jobId: saved.id, eventType: 'discovered', message: `Discovered: ${saved.title || ''} @ ${saved.company_name || ''}`.trim(), meta: { url: saved.url } });
        }
      });
    });
    stats.discovered = result.discovered.length;
    stats.errors = result.errors.length;
    stats.urls = result.searchUrls;
    store.finishRun(runId, { status: 'completed', stats });
    logger.info('Discovery complete', stats);
    if (result.errors.length) {
      logger.warn('Some discovery errors occurred', { count: result.errors.length, sample: result.errors.slice(0, 3) });
    }
    return stats;
  } catch (err) {
    store.finishRun(runId, { status: 'failed', error: err.message, stats });
    throw err;
  }
}

async function cmdMatch({ config, store, logger, profile }) {
  const runId = store.startRun('match');
  const jobs = store.listJobs({ limit: 5000 });
  let eligible = 0;
  let ineligible = 0;
  try {
    for (const row of jobs) {
      const job = {
        id: row.id,
        url: row.url,
        title: row.title,
        company: row.company_name,
        location: row.location,
        remoteType: row.remote_type,
        salaryMin: row.salary_min,
        salaryMax: row.salary_max,
        salaryText: row.salary_text,
        jobType: row.job_type,
        experienceText: row.experience_text,
        description: row.description,
        tags: JSON.parse(row.tags_json || '[]')
      };
      const result = scoreJob(job, config, profile);
      store.saveScore({ jobId: row.id, score: result.score, eligible: result.eligible, reasons: result.reasons, breakdown: result.breakdown });
      if (result.eligible) eligible++; else ineligible++;
    }
    const stats = { scored: jobs.length, eligible, ineligible };
    store.finishRun(runId, { status: 'completed', stats });
    logger.info('Matching complete', stats);
    return stats;
  } catch (err) {
    store.finishRun(runId, { status: 'failed', error: err.message });
    throw err;
  }
}


function chooseUploadableResume({ selectedPath, pdfPath, docxPath, texPath }) {
  // Never attach LaTeX source. Prefer PDF, then DOCX.
  if (pdfPath && fs.existsSync(pdfPath)) return { path: pdfPath, format: 'pdf', reason: 'PDF available (preferred)' };
  if (docxPath && fs.existsSync(docxPath)) return { path: docxPath, format: 'docx', reason: 'PDF unavailable; DOCX selected (check Wellfound accepts DOCX)' };
  if (selectedPath && fs.existsSync(selectedPath)) {
    const ext = path.extname(selectedPath).toLowerCase();
    if (ext === '.pdf') return { path: selectedPath, format: 'pdf', reason: 'Selected existing PDF' };
    if (ext === '.docx') return { path: selectedPath, format: 'docx', reason: 'Selected existing DOCX' };
  }
  if (texPath && fs.existsSync(texPath)) return { path: null, format: null, reason: 'Only LaTeX source available; no PDF/DOCX to attach' };
  return { path: null, format: null, reason: 'No uploadable resume file found' };
}

export async function cmdGenerateResume({ config, rootDir, store, logger, jobId, mode, force }) {
  if (!jobId || !Number.isFinite(jobId) || jobId <= 0) {
    throw new Error('generate-resume requires --job-id <n> for a discovered job.');
  }
  if (config?.resumePipeline?.enabled === false) {
    throw new Error('Resume pipeline is disabled by config.resumePipeline.enabled=false.');
  }
  const row = store.getJobById(jobId);
  if (!row) throw new Error(`Job ${jobId} not found in database. Run discover first.`);
  // Resolve company from explicit metadata first, then the Wellfound title
  // pattern ("<Role> at <Company>"), so legacy rows with null company_name
  // still pass the correct company to D:\apply. The role passed to the
  // pipeline drops the embedded " at <Company>" suffix.
  const resolvedCompany = resolveCompanyName({ company: row.company_name, title: row.title });
  const job = {
    id: row.id,
    url: row.url,
    title: stripCompanyFromTitle(row.title || ''),
    company: resolvedCompany.company,
    location: row.location,
    remoteType: row.remote_type,
    description: row.description,
    tags: JSON.parse(row.tags_json || '[]')
  };

  const runId = store.startRun('generate-resume');
  const resolvedMode = mode || config.resumePipeline?.mode || 'mock';
  const jdHash = sha256Text(String(job.description || '').trim());
  logger.info('Evaluating resume fit/generation for job', { jobId: job.id, title: job.title, company: job.company, mode: resolvedMode, jdHash });

  try {
    // Always run D:\apply first (source of truth for fit verdict), even when we may reuse an existing resume.
    const result = await runResumePipelineForJob({ job, config, rootDir, logger, mode: resolvedMode, timeoutMs: config.resumePipeline?.timeoutMs || 300000, force: !!force });

    const pipelineAssessment = {
      verdict: result.fitVerdict || null,
      reasons: result.fitReasons || [],
      metrics: result.fitMetrics || null,
      errors: result.fitErrors || [],
      report: result.fitReport || result.paths?.report || null,
      jdHash: result.jdHash || jdHash
    };

    // Hard fail-safe: no valid verdict/artifact association => cannot proceed.
    if (!result.ok || !pipelineAssessment.verdict) {
      const reason = result.error || 'D:/apply did not return a valid fit verdict/artifacts.';
      store.upsertResumeArtifact({
        jobId: job.id,
        jdHash: result.jdHash || jdHash,
        pipelineMode: result.mode,
        status: 'failed',
        outputDir: result.outputDir || null,
        resumeTexPath: result.paths?.resumeTexPath || null,
        resumeDocxPath: result.paths?.resumeDocxPath || null,
        resumePdfPath: result.paths?.resumePdfPath || null,
        coverLetterPath: result.paths?.coverLetterPath || null,
        reportPath: result.paths?.reportPath || null,
        manifestPath: result.paths?.manifestPath || null,
        error: reason,
        generatedAt: null,
        sourceType: 'generated',
        selectedResumePath: null,
        selectedResumeFormat: null,
        selectionReason: reason,
        selectionMeta: { fit: pipelineAssessment, warnings: result.warnings || [] },
        availableFiles: result.paths?.availableFiles || [],
        fitVerdict: pipelineAssessment.verdict,
        fitReasons: pipelineAssessment.reasons,
        fitMetrics: pipelineAssessment.metrics,
        fitReportJson: pipelineAssessment.report
      });
      store.logEvent({ jobId: job.id, eventType: 'resume_generation_failed', message: `Resume/fit assessment failed: ${reason}`, meta: { jdHash: result.jdHash || jdHash, fitVerdict: pipelineAssessment.verdict } });
      store.finishRun(runId, { status: 'failed', error: reason, stats: { jobId: job.id, jdHash: result.jdHash || jdHash } });
      // Phase 1: notify controller after the completed (failed/blocked) assessment. Never throws.
      await emitAssessmentEvent({
        store, config, logger, job, jdHash: result.jdHash || jdHash, pipelineAssessment,
        assessmentStatus: /blocked|DRAFT/i.test(reason) ? 'blocked' : 'failed',
        error: reason,
        artifact: {
          selectedResumePath: null, selectedResumeFormat: null, sourceType: 'generated', status: 'failed',
          coverLetterPath: result.paths?.coverLetterPath || null,
          resumePdfPath: result.paths?.resumePdfPath || null,
          resumeDocxPath: result.paths?.resumeDocxPath || null,
          manifestPath: result.paths?.manifestPath || null,
          reportPath: result.paths?.reportPath || null,
        },
      });
      const out = { ok: false, jobId: job.id, title: job.title, company: job.company, jdHash: result.jdHash || jdHash, fitVerdict: pipelineAssessment.verdict, fitReasons: pipelineAssessment.reasons, error: reason, outputDir: result.outputDir || null };
      console.log(JSON.stringify(out, null, 2));
      process.exitCode = 1;
      return out;
    }

    // SKIP: never prepare/submit; keep artifacts/report for audit but mark blocked by fit.
    if (pipelineAssessment.verdict === 'SKIP') {
      const reason = `D:/apply verdict SKIP. ${(pipelineAssessment.reasons || []).join(' ')}`.trim();
      store.upsertResumeArtifact({
        jobId: job.id,
        jdHash: result.jdHash || jdHash,
        pipelineMode: result.mode,
        status: 'skipped_by_fit',
        outputDir: result.outputDir,
        resumeTexPath: result.paths?.resumeTexPath || null,
        resumeDocxPath: result.paths?.resumeDocxPath || null,
        resumePdfPath: result.paths?.resumePdfPath || null,
        coverLetterPath: result.paths?.coverLetterPath || null,
        reportPath: result.paths?.reportPath || null,
        manifestPath: result.paths?.manifestPath || null,
        error: reason,
        generatedAt: result.finishedAt || nowIso(),
        sourceType: 'generated',
        selectedResumePath: null,
        selectedResumeFormat: null,
        selectionReason: reason,
        selectionMeta: { fit: pipelineAssessment, warnings: result.warnings || [] },
        availableFiles: result.paths?.availableFiles || [],
        fitVerdict: pipelineAssessment.verdict,
        fitReasons: pipelineAssessment.reasons,
        fitMetrics: pipelineAssessment.metrics,
        fitReportJson: pipelineAssessment.report
      });
      // Mark application blocked to prevent accidental apply.
      const existingApp = store.getApplicationByJobId(job.id);
      if (!existingApp || existingApp.status !== 'submitted') {
        store.upsertApplication({ jobId: job.id, status: 'blocked', mode: config.application?.mode || 'assisted', error: reason, confirmationRequired: true, confirmedByHuman: false, preparedAt: null, submittedAt: null, coverLetter: null, answers: { fitVerdict: 'SKIP', fitReasons: pipelineAssessment.reasons }, resumePath: null });
      }
      store.logEvent({ jobId: job.id, eventType: 'fit_skip', message: reason, meta: { jdHash: result.jdHash || jdHash, fitVerdict: 'SKIP' } });
      store.finishRun(runId, { status: 'completed', stats: { jobId: job.id, fitVerdict: 'SKIP', blocked: true } });
      // Phase 1: SKIP is a completed assessment — emit it accurately (verdict SKIP, application blocked).
      await emitAssessmentEvent({
        store, config, logger, job, jdHash: result.jdHash || jdHash, pipelineAssessment,
        assessmentStatus: 'completed',
        error: null,
        artifact: {
          selectedResumePath: null, selectedResumeFormat: null, sourceType: 'generated', status: 'skipped_by_fit',
          coverLetterPath: result.paths?.coverLetterPath || null,
          resumePdfPath: result.paths?.resumePdfPath || null,
          resumeDocxPath: result.paths?.resumeDocxPath || null,
          manifestPath: result.paths?.manifestPath || null,
          reportPath: result.paths?.reportPath || null,
        },
      });
      const out = { ok: true, blocked: true, fitVerdict: 'SKIP', fitReasons: pipelineAssessment.reasons, jobId: job.id, title: job.title, company: job.company, jdHash: result.jdHash || jdHash, outputDir: result.outputDir, selectedResumePath: null, coverLetterPath: result.paths?.coverLetterPath || null, reason };
      console.log(JSON.stringify(out, null, 2));
      return out;
    }

    // APPLY/STRETCH: allow resume reuse selection AFTER verdict is known.
    const resumeDir = path.resolve(config?.resumePipeline?.resumeLibraryDir || './resumes');
    let reuseSelection = { shouldReuse: false, candidates: [], threshold: config?.resumePipeline?.reuseMinScore ?? 0.55, best: null };
    try {
      const library = indexResumeLibrary({ resumeDir, pythonCmd: config?.resumePipeline?.python || 'python', logger });
      reuseSelection = selectBestExistingResume({ index: library, job, config, minScore: config?.resumePipeline?.reuseMinScore ?? 0.55, requireUsableFormat: true });
    } catch (err) {
      logger?.warn?.('Resume reuse scan failed; will use generated artifact', { jobId: job.id, error: err.message });
      reuseSelection.error = err.message;
    }

    const best = reuseSelection.best;
    let chosen;
    let sourceType = 'generated';
    let sourceResumePath = null;
    let selectedReason = '';
    let artifactStatus = 'generated';

    if (!force && reuseSelection.shouldReuse && best) {
      chosen = chooseUploadableResume({ selectedPath: best.record.filePath, pdfPath: best.record.ext === '.pdf' ? best.record.filePath : null, docxPath: best.record.ext === '.docx' ? best.record.filePath : null, texPath: null });
      if (chosen.path) {
        sourceType = 'reused_existing';
        sourceResumePath = best.record.filePath;
        artifactStatus = 'reused';
        selectedReason = `Fit verdict ${pipelineAssessment.verdict} confirmed by D:/apply. Reused existing resume (${best.record.filename}, local score=${best.evaluation.score.toFixed(2)} >= ${reuseSelection.threshold}) after mandatory fit assessment. ${chosen.reason}`;
      }
    }

    if (!chosen || !chosen.path) {
      chosen = chooseUploadableResume({
        selectedPath: result.paths?.resumePdfPath || result.paths?.resumeDocxPath || null,
        pdfPath: result.paths?.resumePdfPath || null,
        docxPath: result.paths?.resumeDocxPath || null,
        texPath: result.paths?.resumeTexPath || null
      });
      sourceType = 'generated';
      sourceResumePath = null;
      artifactStatus = 'generated';
      selectedReason = [
        `Fit verdict ${pipelineAssessment.verdict} confirmed by D:/apply.`,
        (reuseSelection.best ? `No existing resume met reuse threshold (${reuseSelection.best.evaluation.score.toFixed(2)} < ${reuseSelection.threshold}) or reuse unavailable; using generated artifact.` : 'No reusable existing resume found; using generated artifact.'),
        chosen.reason
      ].join(' ');
    }

    if (!chosen.path) {
      throw new Error(`No uploadable resume (PDF/DOCX) available after D:/apply run. ${chosen.reason}`);
    }

    const coverLetterPath = result.paths?.coverLetterPath || null;
    const coverLetterWarning = coverLetterPath ? null : 'D:/apply did not produce a cover letter; template fallback will be recorded during preparation.';
    if (coverLetterWarning) logger?.warn?.(coverLetterWarning, { jobId: job.id });

    store.upsertResumeArtifact({
      jobId: job.id,
      jdHash: result.jdHash || jdHash,
      pipelineMode: result.mode,
      status: artifactStatus,
      outputDir: result.outputDir,
      resumeTexPath: result.paths?.resumeTexPath || null,
      resumeDocxPath: result.paths?.resumeDocxPath || null,
      resumePdfPath: result.paths?.resumePdfPath || null,
      coverLetterPath,
      reportPath: result.paths?.reportPath || null,
      manifestPath: result.paths?.manifestPath || null,
      error: null,
      generatedAt: result.finishedAt || nowIso(),
      sourceType,
      sourceResumePath,
      selectedResumePath: chosen.path,
      selectedResumeFormat: chosen.format,
      selectionReason: selectedReason,
      selectionMeta: { fit: pipelineAssessment, reuse: { threshold: reuseSelection.threshold, candidates: reuseSelection.candidates || [], error: reuseSelection.error || null }, warnings: result.warnings || [], coverLetterWarning },
      availableFiles: result.paths?.availableFiles || [],
      fitVerdict: pipelineAssessment.verdict,
      fitReasons: pipelineAssessment.reasons,
      fitMetrics: pipelineAssessment.metrics,
      fitReportJson: pipelineAssessment.report
    });

    // Do not auto-create submitted/prepared app states; just clear stale "blocked by old fit" if same job now APPLY/STRETCH and not submitted/pending_manual.
    const existingApp = store.getApplicationByJobId(job.id);
    if (existingApp && existingApp.status === 'blocked' && /fit|SKIP/i.test(String(existingApp.error || ''))) {
      store.updateApplication(job.id, { status: 'pending_manual', error: `Fit verdict ${pipelineAssessment.verdict} recorded. Ready for manual preparation/review. ${coverLetterWarning || ''}`.trim() });
    }

    store.logEvent({
      jobId: job.id,
      eventType: sourceType === 'reused_existing' ? 'resume_reused_after_fit' : 'resume_generated',
      message: sourceType === 'reused_existing' ? `Reused existing resume after ${pipelineAssessment.verdict} verdict` : `Generated resume after ${pipelineAssessment.verdict} verdict`,
      meta: { jdHash: result.jdHash || jdHash, fitVerdict: pipelineAssessment.verdict, selectedResumePath: chosen.path, sourceType, coverLetterPath }
    });
    store.finishRun(runId, { status: 'completed', stats: { jobId: job.id, fitVerdict: pipelineAssessment.verdict, sourceType, selectedResumePath: chosen.path } });

    // Phase 1: assessment completed (APPLY/STRETCH) — emit job.assessed to the controller outbox + flush attempt.
    await emitAssessmentEvent({
      store, config, logger, job, jdHash: result.jdHash || jdHash, pipelineAssessment,
      assessmentStatus: 'completed',
      error: null,
      artifact: {
        selectedResumePath: chosen.path, selectedResumeFormat: chosen.format, sourceType, status: artifactStatus,
        coverLetterPath,
        resumePdfPath: result.paths?.resumePdfPath || null,
        resumeDocxPath: result.paths?.resumeDocxPath || null,
        manifestPath: result.paths?.manifestPath || null,
        reportPath: result.paths?.reportPath || null,
      },
    });

    const out = {
      ok: true,
      reused: sourceType === 'reused_existing',
      generated: sourceType === 'generated',
      fitVerdict: pipelineAssessment.verdict,
      fitReasons: pipelineAssessment.reasons,
      fitMetrics: pipelineAssessment.metrics,
      jobId: job.id,
      title: job.title,
      company: job.company,
      jdHash: result.jdHash || jdHash,
      mode: result.mode,
      outputDir: result.outputDir,
      selectedResumePath: chosen.path,
      selectedResumeFormat: chosen.format,
      selectedResumeReason: selectedReason,
      sourceResumePath,
      coverLetterPath,
      reportPath: result.paths?.reportPath || null,
      manifestPath: result.paths?.manifestPath || null,
      availableFiles: result.paths?.availableFiles || [],
      warnings: [...(result.warnings || []), ...(coverLetterWarning ? [coverLetterWarning] : [])]
    };
    console.log(JSON.stringify(out, null, 2));
    return out;
  } catch (err) {
    store.finishRun(runId, { status: 'failed', error: err.message });
    throw err;
  }
}

export function selectAssessmentBatch(rows, limit) {
  const max = Math.max(0, Number(limit) || 0);
  const ranked = [...(rows || [])]
    .filter((r) => r && r.id != null && r.application_status !== 'submitted')
    .filter((r) => {
      try {
        const breakdown = typeof r.breakdown === 'object' && r.breakdown ? r.breakdown : JSON.parse(r.breakdown_json || '{}');
        return !breakdown.seniority?.senior;
      } catch {
        return true;
      }
    })
    .sort((a, b) => (Number(b.score ?? -1) - Number(a.score ?? -1)));
  return ranked.slice(0, max);
}

export async function assessBatch({ candidates, assessOne, logger = null }) {
  const decisions = [];
  const proceedJobIds = [];
  for (const job of candidates || []) {
    const jobId = job.id;
    try {
      const result = await assessOne(job);
      const verdict = result?.fitVerdict || null;
      const proceed = !!result?.ok && (verdict === 'APPLY' || verdict === 'STRETCH');
      decisions.push({ jobId, verdict, proceed, blocked: verdict === 'SKIP', result });
      if (proceed) proceedJobIds.push(jobId);
      logger?.info?.('Assessed candidate for run batch', { jobId, verdict, proceed });
    } catch (err) {
      decisions.push({ jobId, verdict: null, proceed: false, blocked: false, error: err.message });
      logger?.warn?.('Assessment failed for candidate; skipping in run batch', { jobId, error: err.message });
    }
  }
  return { decisions, proceedJobIds };
}

async function cmdApply({ config, rootDir, store, logger, profile, dryRun = false, limit, onlyJobIds = null }) {
  const runId = store.startRun(dryRun ? 'prepare-dry-run' : 'apply');
  const stats = { considered: 0, prepared: 0, submitted: 0, pending_manual: 0, blocked: 0, failed: 0, skipped: 0, dry_run: 0 };
  try {
    const max = limit || config.application.maxApplicationsPerRun || 3;
    let candidates = store.getEligibleUnappliedJobs(config.minimumMatchScore, max * 3);
    if (Array.isArray(onlyJobIds)) {
      const keep = new Set(onlyJobIds.map((n) => Number(n)));
      candidates = candidates.filter((r) => keep.has(Number(r.id)));
      // Assessed APPLY/STRETCH jobs retained by the matcher for assessment may
      // sit below the local eligible threshold; fall back to ranked rows.
      if (candidates.length < keep.size) {
        const ranked = selectAssessmentBatch(store.listJobs({ limit: 500 }), max * 3)
          .filter((r) => keep.has(Number(r.id)));
        const byId = new Map(candidates.map((r) => [r.id, r]));
        for (const r of ranked) if (!byId.has(r.id)) candidates.push(r);
      }
    }
    stats.considered = candidates.length;
    if (candidates.length === 0) {
      logger.info('No eligible unapplied jobs found. Run discover + match first.');
      store.finishRun(runId, { status: 'completed', stats });
      return stats;
    }

    const todaySubmitted = store.countSubmittedToday();
    const remainingDaily = Math.max(0, (config.dailyApplicationLimit || 5) - todaySubmitted);
    if (remainingDaily <= 0 && !dryRun) {
      logger.warn('Daily application limit reached. No submissions will be attempted.', { todaySubmitted, limit: config.dailyApplicationLimit });
    }

    await withBrowser(config, rootDir, async ({ page }) => {
      const loggedIn = await ensureLoggedInOrExplain(page, config, logger);
      if (!loggedIn) throw new Error('Login required before preparing/applying.');

      let processed = 0;
      for (const row of candidates) {
        if (processed >= max) break;
        const job = {
          id: row.id,
          url: row.url,
          title: row.title,
          company: resolveCompanyName({ company: row.company_name, title: row.title }).company,
          location: row.location,
          remoteType: row.remote_type,
          description: row.description,
          tags: JSON.parse(row.tags_json || '[]')
        };

        const existing = store.getApplicationByJobId(job.id);
        if (existing && existing.status === 'submitted') { stats.skipped++; continue; }

        // Enforce daily limit for actual submissions
        const willCountAsSubmission = !dryRun && config.application.autoSubmit && config.application.mode === 'assisted';
        const submittedTodayNow = store.countSubmittedToday();
        if (willCountAsSubmission && submittedTodayNow >= config.dailyApplicationLimit) {
          logger.warn('Stopping: daily application limit reached.', { submittedTodayNow, limit: config.dailyApplicationLimit });
          break;
        }

        logger.info(`Processing: ${job.title || 'Untitled'} @ ${job.company || 'Unknown'} (${job.url})`);
        try {
          const result = await applyToJob({ page, job, profile, config, store, rootDir, logger, dryRun });
          const status = result.status || 'failed';
          stats[status] = (stats[status] || 0) + 1;
          if (status === 'submitted' || status === 'prepared' || status === 'pending_manual' || status === 'dry_run' || status === 'blocked') {
            processed++;
          }
        } catch (err) {
          stats.failed++;
          const existingApp = store.getApplicationByJobId(job.id);
          if (existingApp) store.updateApplication(job.id, { status: 'failed', error: err.message });
          else store.upsertApplication({ jobId: job.id, status: 'failed', mode: config.application.mode, error: err.message, confirmationRequired: true, confirmedByHuman: false });
          store.logEvent({ jobId: job.id, eventType: 'failed', message: err.message });
          logger.error('Failed processing job', { jobId: job.id, url: job.url, error: err.message });
        }
      }
    });

    store.finishRun(runId, { status: 'completed', stats });
    logger.info('Apply/prepare run complete', stats);
    return stats;
  } catch (err) {
    store.finishRun(runId, { status: 'failed', error: err.message, stats });
    throw err;
  }
}

async function cmdDashboard({ config, store, logger }) {
  const dashboard = await startDashboard({ store, config, rootDir: ROOT, logger });

  let bridge;
  try {
    if (config.controllerBridge?.enabled && process.env[config.controllerBridge.tokenEnv]) {
      bridge = await startBridge({ config, store });
      logger.info('Local controller bridge listening', { port: bridge.address().port });
    }
  } catch (err) {
    await dashboard.close();
    throw err;
  }
  const bridgeConfig = getBridgeConfig(config);
  let outboxTimer = null;
  if (bridgeConfig.enabled) {
    const flushNow = () => { void flushControllerOutbox({ store, config, logger }).catch((err) => logger.warn('Controller outbox flush failed', { error: err?.message || String(err) })); };
    flushNow();
    outboxTimer = setInterval(flushNow, bridgeConfig.flushIntervalMs);
    outboxTimer.unref?.();
    logger.info('Controller outbox flusher started', { intervalMs: bridgeConfig.flushIntervalMs });
  }

  let shuttingDown = false;
  const shutdown = async (signal = 'SIGTERM') => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (outboxTimer) clearInterval(outboxTimer);
    logger.info(`Dashboard shutting down (${signal})...`);
    try {
      if (bridge) await new Promise(resolve => bridge.close(resolve));
      await dashboard.close();
    } catch (err) {
      logger.error('Error closing dashboard server', { error: err.message });
    }
    try {
      store.close();
    } catch (err) {
      logger.error('Error closing database', { error: err.message });
    }
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

  // Keep process alive until signal.
  await new Promise(() => {});
}

async function cmdWhatsApp({ config, rootDir, logger }) {
  const knowledgePath = path.resolve(rootDir, config.whatsapp?.knowledgePath || './data/whatsapp-knowledge.json');
  const knowledgeBase = new KnowledgeBase(knowledgePath);
  const client = createWhatsAppClient({ config, rootDir, logger });
  const service = new WhatsAppService({ knowledgeBase, client, maxRetries: config.whatsapp?.maxRetries ?? 3, logger });
  if ((config.whatsapp?.mode || 'mock') === 'web') {
    logger.info('Connecting WhatsApp Web (manual QR login in browser)…');
    await client.connect();
  } else {
    await client.connect();
    logger.info('WhatsApp mock mode (no browser, no real messages).');
  }
  const api = await startWhatsAppServer({ service, knowledgeBase, config, logger });
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await api.close(); } catch { /* ignore */ }
    try { await client.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
  await new Promise(() => {});
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args._.length === 0) {
    printHelp();
    return;
  }

  const command = args._[0];
  const configPath = args.config || 'config.json';
  const { config } = loadConfig(ROOT, configPath);
  if (args.headed) config.browser.headless = false;
  if (process.env.APPLY_MODE === 'ollama' && config.resumePipeline) config.resumePipeline.mode = 'ollama';
  if (args.dryRun) config.application.mode = 'dry-run';

  ensureDir(path.resolve(ROOT, 'data'));
  ensureDir(path.resolve(ROOT, 'logs'));
  ensureDir(path.resolve(ROOT, 'profiles'));

  const logger = new Logger({ rootDir: ROOT, name: 'bot' });
  const store = openStore(ROOT);

  const warnings = validateRuntimeSafety(config);
  for (const w of warnings) logger.warn(w);

  // Commands that don't need profile
  if (command === 'dashboard') {
    await cmdDashboard({ config, store, logger });
    return;
  }
  if (command === 'whatsapp') {
    await cmdWhatsApp({ config, rootDir: ROOT, logger });
    return;
  }
  if (command === 'stats') {
    console.log(JSON.stringify(store.getStats(), null, 2));
    store.close();
    return;
  }
  if (command === 'login') {
    await cmdLogin({ config, rootDir: ROOT, logger });
    store.close();
    return;
  }
  if (command === 'session-check') {
    await cmdSessionCheck({ config, rootDir: ROOT, logger });
    store.close();
    return;
  }

  // Commands that need candidate profile
  let profile = null;
  const needsProfile = ['match', 'prepare', 'apply', 'run'].includes(command);
  if (needsProfile) {
    const loaded = loadCandidateProfile(ROOT, config);
    profile = loaded.profile;
  }

  try {
    switch (command) {
      case 'discover':
        await cmdDiscover({ config, rootDir: ROOT, store, logger });
        break;
      case 'generate-resume':
        await cmdGenerateResume({ config, rootDir: ROOT, store, logger, jobId: args.jobId, mode: args.mode, force: !!args.force });
        break;
      case 'match': {
        // Ensure we have jobs
        const stats = store.getStats();
        if ((stats.total_jobs || 0) === 0) logger.warn('No jobs in database. Run discover first.');
        await cmdMatch({ config, store, logger, profile });
        break;
      }
      case 'prepare':
        await cmdApply({ config, rootDir: ROOT, store, logger, profile, dryRun: true, limit: args.limit });
        break;
      case 'apply':
        await cmdApply({ config, rootDir: ROOT, store, logger, profile, dryRun: !!args.dryRun, limit: args.limit });
        break;
      case 'run': {
        await cmdDiscover({ config, rootDir: ROOT, store, logger });
        await cmdMatch({ config, store, logger, profile });
        // Orchestrated fresh run: assess a limited ranked batch with D:\apply
        // (fit authority), stop SKIP jobs, then prepare only APPLY/STRETCH.
        // Final submission remains under explicit human control in cmdApply.
        const batchLimit = args.limit || config.application.maxApplicationsPerRun || 3;
        const batch = selectAssessmentBatch(store.listJobs({ limit: 500 }), batchLimit);
        let proceedJobIds = [];
        if (config.resumePipeline?.enabled === false) {
          logger.warn('Resume pipeline disabled; run will not assess or prepare applications.');
        } else if (batch.length) {
          const assessed = await assessBatch({
            candidates: batch,
            logger,
            assessOne: async (row) => cmdGenerateResume({ config, rootDir: ROOT, store, logger, jobId: row.id, mode: args.mode, force: !!args.force })
          });
          proceedJobIds = assessed.proceedJobIds;
          logger.info('Run assessment batch complete', { considered: batch.length, proceed: proceedJobIds.length, decisions: assessed.decisions.map((d) => ({ jobId: d.jobId, verdict: d.verdict, proceed: d.proceed })) });
        }
        if (proceedJobIds.length) {
          if (process.exitCode) process.exitCode = 0;
          await cmdApply({ config, rootDir: ROOT, store, logger, profile, dryRun: !!args.dryRun, limit: args.limit, onlyJobIds: proceedJobIds });
        } else {
          logger.info('No APPLY/STRETCH candidates to prepare in this run.');
        }
        break;
      }
      default:
        console.error(`Unknown command: ${command}`);
        printHelp();
        process.exitCode = 1;
    }
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error('\nError:', err.message);
  if (process.env.DEBUG) console.error(err.stack);
  process.exit(1);
});

