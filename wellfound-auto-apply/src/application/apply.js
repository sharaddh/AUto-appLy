import { reviewApplication } from '../controllerBridge/server.js';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import fs from 'node:fs';
import { nowIso, humanPause } from '../utils/helpers.js';
import { isLoggedIn } from '../browser/browser.js';
import { sha256Text } from '../integrations/resumePipeline.js';
import { generateCoverLetter } from './coverLetter.js';
import { inspectAndFillApplication, clickSubmit, detectSubmissionConfirmation } from './formFiller.js';

function _readGeneratedCoverLetter(store, jobId) {
  try {
    const art = store?.getLatestResumeArtifactByJobId?.(jobId);
    const p = art?.cover_letter_path;
    if (!p) return null;
    // Prefer the readable TXT artifact even if a DOCX path was stored.
    const candidates = [p];
    if (p.toLowerCase().endsWith('.docx')) {
      candidates.push(p.replace(/\.docx$/i, '.txt'));
    }
    for (const c of candidates) {
      if (fs.existsSync(c) && c.toLowerCase().endsWith('.txt')) {
        const text = fs.readFileSync(c, 'utf8').trim();
        if (text) return text;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function _existingApplicationJdHash(existing) {
  try {
    const answers = JSON.parse(existing?.answers_json || '{}');
    return answers.jdHash || null;
  } catch {
    return null;
  }
}

function canAttemptSubmission(config) {
  // Submission is only allowed in assisted mode and only on supported on-site flow.
  // We also require autoSubmit=true to actually click submit; otherwise we stop at prepared/pending_manual.
  // Human confirmation is additionally required unless explicitly disabled.
  return {
    supportedMode: config.application.mode === 'assisted',
    autoSubmitEnabled: !!config.application.autoSubmit
  };
}

export async function confirmPrompt(message) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(`${message} [y/N]: `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function _isArtifactUsableForJob(artifact, job) {
  if (!artifact) return { ok: false, reason: 'No resume artifact found. Run generate-resume --job-id <id> first.' };
  const expectedHash = sha256Text(String(job.description || '').trim());
  if (!artifact.jd_hash) return { ok: false, reason: 'Artifact missing JD hash; cannot verify it matches the job description.' };
  if (artifact.jd_hash !== expectedHash) return { ok: false, reason: `Stale artifact JD hash mismatch (artifact ${artifact.jd_hash} != job ${expectedHash}).` };
  const verdict = String(artifact.fit_verdict || '').toUpperCase();
  if (!['APPLY', 'STRETCH', 'SKIP'].includes(verdict)) return { ok: false, reason: 'Missing or invalid D:/apply fit verdict on artifact.' };
  // SKIP artifacts legitimately have no selected resume; prep handles SKIP below.
  if (verdict === 'SKIP') return { ok: true, verdict, expectedHash };
  if (!artifact.selected_resume_path || !fs.existsSync(artifact.selected_resume_path)) {
    return { ok: false, reason: `Selected resume is missing or invalid: ${artifact.selected_resume_path || '(none)'}` };
  }
  const ext = String(artifact.selected_resume_path).toLowerCase();
  if (ext.endsWith('.tex') || ext.endsWith('.latex')) return { ok: false, reason: 'Selected resume is a LaTeX source file; PDF/DOCX required.' };
  if (!(ext.endsWith('.pdf') || ext.endsWith('.docx'))) return { ok: false, reason: 'Selected resume must be PDF or DOCX.' };
  if (!artifact.manifest_path || !fs.existsSync(artifact.manifest_path)) return { ok: false, reason: 'Manifest is missing; cannot verify artifact association.' };
  if (!artifact.report_path || !fs.existsSync(artifact.report_path)) return { ok: false, reason: 'Report is missing; cannot verify fit assessment.' };
  return { ok: true, verdict, expectedHash };
}

export async function prepareApplication({ page, job, profile, config, store, rootDir, logger, dryRun = false }) {
  const existing = store.getApplicationByJobId(job.id);
  if (existing && existing.status === 'submitted') {
    return { status: 'skipped', reason: 'already_submitted', application: existing };
  }
  if (existing?.confirmed_by_human) {
    return { status: 'skipped', reason: 'verify_previous_attempt', application: existing };
  }
  const artifact = store.getLatestResumeArtifactByJobId(job.id);
  const currentHash = sha256Text(String(job.description || '').trim());
  const existingHash = _existingApplicationJdHash(existing);
  const jdChangedSinceExisting = !!existingHash && existingHash !== currentHash;
  if (existing && ['pending_manual', 'blocked', 'prepared'].includes(existing.status) && !dryRun && config.application?.mode !== 'dry-run' && !jdChangedSinceExisting && (!artifact || !artifact.jd_hash || artifact.jd_hash === currentHash ? existingHash === currentHash || artifact?.jd_hash === currentHash : false)) {
    // Prevent duplicate preparation for the same JD; keep manual-review state.
    // A changed JD (different hash) falls through for fresh assessment/prep.
    store.logEvent({ applicationId: existing.id, jobId: job.id, eventType: 'skipped', message: `Preparation skipped: application already ${existing.status}.`, meta: { status: existing.status } });
    return { status: 'skipped', reason: `already_${existing.status}`, application: existing };
  }
  if (existing && ['pending_manual', 'blocked', 'prepared'].includes(existing.status) && !dryRun && config.application?.mode !== 'dry-run' && !existingHash && artifact?.jd_hash === currentHash) {
    store.logEvent({ applicationId: existing.id, jobId: job.id, eventType: 'skipped', message: `Preparation skipped: application already ${existing.status}.`, meta: { status: existing.status } });
    return { status: 'skipped', reason: `already_${existing.status}`, application: existing };
  }
  const gate = _isArtifactUsableForJob(artifact, job);
  if (!gate.ok) {
    const app = store.upsertApplication({
      jobId: job.id,
      status: 'blocked',
      mode: config.application.mode,
      coverLetter: null,
      answers: { reason: gate.reason, artifactId: artifact?.id || null, jdHash: artifact?.jd_hash || currentHash },
      resumePath: artifact?.selected_resume_path || profile.resumePath,
      confirmationRequired: true,
      confirmedByHuman: false,
      preparedAt: nowIso(),
      submittedAt: null,
      error: gate.reason
    });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'blocked', message: `Blocked before preparation: ${gate.reason}`, meta: { reason: gate.reason } });
    return { status: 'blocked', reason: gate.reason, application: app };
  }

  const verdict = gate.verdict;
  if (verdict === 'SKIP') {
    const reason = `D:/apply verdict SKIP for current JD hash; application must not be prepared/submitted. ${(artifact?.selection_reason || '')}`.trim();
    const app = store.upsertApplication({ jobId: job.id, status: 'blocked', mode: config.application.mode, coverLetter: null, answers: { verdict, reason, jdHash: artifact.jd_hash }, resumePath: artifact.selected_resume_path || null, confirmationRequired: true, confirmedByHuman: false, preparedAt: nowIso(), submittedAt: null, error: reason });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'blocked', message: reason, meta: { verdict, jdHash: artifact.jd_hash } });
    return { status: 'blocked', reason, application: app };
  }

  const generatedCover = _readGeneratedCoverLetter(store, job.id);
  let cover;
  let coverFallbackReason = null;
  if (generatedCover) {
    cover = { text: generatedCover, provider: 'pipeline-artifact' };
    try {
      const manifest = JSON.parse(fs.readFileSync(artifact.manifest_path, 'utf8'));
      if (manifest.degraded_roles?.includes('cover_letter')) {
        coverFallbackReason = 'Pipeline used a fallback letter. Read it before applying.';
      }
    } catch {
      coverFallbackReason = 'Unable to validate cover letter provenance in the manifest.';
    }
  } else {
    cover = await generateCoverLetter({ profile, job, config, logger });
    coverFallbackReason = 'D:/apply cover letter artifact missing/unreadable (.txt); used template fallback.';
    logger?.warn?.(coverFallbackReason, { jobId: job.id, artifactCoverLetterPath: artifact?.cover_letter_path || null });
  }
  const report = await inspectAndFillApplication({ page, job, profile, config, store, rootDir, logger, dryRun, coverLetter: cover.text, coverLetterProvider: cover.provider });
  // expose for callers
  report.fitVerdict = verdict;
  report.artifactId = artifact.id;
  report.jdHash = artifact.jd_hash;
  if (coverFallbackReason) {
    report.blockers = [...(report.blockers || []), `Cover letter fallback used: ${coverFallbackReason}`];
    report.canSubmit = false; // fallback must be explicitly reviewed
  }
  if (verdict === 'STRETCH') {
    report.blockers = [...(report.blockers || []), 'Fit verdict is STRETCH: manual review required before any submission.'];
    report.canSubmit = false;
  }

  const baseRecord = {
    jobId: job.id,
    mode: config.application.mode,
    coverLetter: cover.text,
    answers: {
      provider: cover.provider,
      coverFallbackReason,
      fitVerdict: verdict,
      fitReasons: JSON.parse(artifact.fit_reasons_json || '[]'),
      jdHash: artifact.jd_hash,
      artifactId: artifact.id,
      resumeSource: report.resumeSource || null,
      resumeVerification: report.resumeVerification || null,
      report
    },
    resumePath: artifact.selected_resume_path,
    confirmationRequired: true,
    confirmedByHuman: false,
    preparedAt: nowIso(),
    submittedAt: null,
    error: null
  };

  if (dryRun || config.application.mode === 'dry-run') {
    const app = store.upsertApplication({ ...baseRecord, status: 'dry_run' });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'dry_run', message: 'Form inspected in dry-run mode; no submission attempted.', meta: { report, verdict } });
    return { status: 'dry_run', report, application: app, coverLetter: cover, verdict };
  }

  if (!report.canSubmit) {
    const hasExternal = (report.blockers || []).some((b) => /external application flow/i.test(String(b)));
    const status = hasExternal ? 'blocked' : 'pending_manual';
    const app = store.upsertApplication({
      ...baseRecord,
      status,
      error: [...(report.blockers || []), ...(report.unknownRequired || []).map((q) => `${q.label}: ${q.reason}`)].join(' | ') || null
    });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: status, message: 'Application prepared but requires manual review.', meta: { report, verdict } });
    return { status, report, application: app, coverLetter: cover, verdict };
  }

  const app = store.upsertApplication({ ...baseRecord, status: 'prepared' });
  store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'prepared', message: 'Application form filled and ready for confirmation.', meta: { report, verdict } });
  return { status: 'prepared', report, application: app, coverLetter: cover, verdict };
}

export async function submitPreparedApplication({ page, job, config, store, prepared, _logger, confirmFn = null, finalCheck = null }) {
  const { supportedMode, autoSubmitEnabled } = canAttemptSubmission(config);
  if (!supportedMode) {
    const app = store.updateApplication(job.id, { status: 'pending_manual', error: `Submission mode "${config.application.mode}" does not allow automated submit.` });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'blocked', message: 'Auto-submit blocked by mode.' });
    return { status: 'pending_manual', application: app };
  }
  if (!autoSubmitEnabled) {
    const app = store.updateApplication(job.id, { status: 'pending_manual', error: 'autoSubmit is disabled; form was filled but not submitted.' });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'pending_manual', message: 'Form filled; awaiting manual submit because autoSubmit=false.' });
    return { status: 'pending_manual', application: app };
  }

  // Safety checks before clicking submit
  if (!prepared?.report?.canSubmit) {
    const app = store.updateApplication(job.id, { status: 'pending_manual', error: 'Prepared application is not safely submittable.' });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'blocked', message: 'Submit blocked: report.canSubmit is false.' });
    return { status: 'pending_manual', application: app };
  }

  // Re-validate artifact/verdict at submit time (stale/missing => fail safe)
  const artifact = store.getLatestResumeArtifactByJobId(job.id);
  const gate = _isArtifactUsableForJob(artifact, job);
  if (!gate.ok) {
    const app = store.updateApplication(job.id, { status: 'blocked', error: `Submit blocked: ${gate.reason}` });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'blocked', message: `Submit blocked: ${gate.reason}` });
    return { status: 'blocked', application: app };
  }
  if (gate.verdict !== 'APPLY') {
    const app = store.updateApplication(job.id, { status: 'pending_manual', error: `Submit blocked: verdict ${gate.verdict} requires manual review/no auto-submit.` });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'pending_manual', message: `Submit blocked: verdict ${gate.verdict}` });
    return { status: 'pending_manual', application: app };
  }

  // Never submit if not logged in
  const loggedIn = await isLoggedIn(page);
  if (!loggedIn) {
    const app = store.updateApplication(job.id, { status: 'blocked', error: 'Not logged in to Wellfound; cannot submit.' });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'blocked', message: 'Submit blocked: not logged in.' });
    return { status: 'blocked', application: app };
  }

  // Explicit human confirmation is unconditional: no config setting may
  // silently disable it before Submit is clicked.
  const confirm = confirmFn || confirmPrompt;
  const confirmed = await confirm(`Submit application for ${job.company || 'company'} - ${job.title || job.url}?`);
  if (!confirmed) {
    const app = store.updateApplication(job.id, { status: 'pending_manual', error: 'User declined submission confirmation.' });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'pending_manual', message: 'User declined confirmation; not submitted.' });
    return { status: 'pending_manual', application: app };
  }
  const confirmedByHuman = true;

  await humanPause(config.application.pauseBeforeSubmitMs || 1000, (config.application.pauseBeforeSubmitMs || 1000) + 800);
  if (finalCheck && (!(await isLoggedIn(page)) || !(await finalCheck()))) {
    const app = store.updateApplication(job.id, { status: 'blocked', error: 'Session or reviewed application changed.' });
    return { status: 'blocked', application: app };
  }
  // Mark the attempt before the click so a crash cannot trigger a blind retry.
  store.updateApplication(job.id, { status: 'pending_manual', confirmedByHuman, error: 'Verify submission in Wellfound.' });
  const clickResult = await clickSubmit(page);
  if (!clickResult?.clicked) {
    const app = store.updateApplication(job.id, { status: 'failed', error: `Submit button could not be clicked${clickResult?.reason ? `: ${clickResult.reason}` : '.'}`, confirmedByHuman });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'failed', message: 'Submit click failed.' });
    return { status: 'failed', application: app };
  }

  await page.waitForTimeout(2000);
  const submitted = await detectSubmissionConfirmation(page);
  if (submitted) {
    const app = store.updateApplication(job.id, {
      status: 'submitted',
      submittedAt: nowIso(),
      confirmedByHuman,
      error: null
    });
    store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'submitted', message: 'Application submitted (confirmation detected).' });
    return { status: 'submitted', application: app };
  }

  const app = store.updateApplication(job.id, {
    status: 'pending_manual',
    confirmedByHuman,
    error: 'Submit was clicked but confirmation was not detected. Verify manually in Wellfound applications.'
  });
  store.logEvent({ applicationId: app.id, jobId: job.id, eventType: 'pending_manual', message: 'Submit clicked but confirmation not detected.' });
  return { status: 'pending_manual', application: app };
}

export async function applyToJob({ page, job, profile, config, store, rootDir, logger, dryRun = false }) {
  if (!job?.url) return { status: 'failed', reason: 'missing_url' };
  await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: config.search.pageLoadTimeoutMs });
  await humanPause(config.search.delayMinMs, config.search.delayMaxMs);

  const prepared = await prepareApplication({ page, job, profile, config, store, rootDir, logger, dryRun });
  if (prepared.status !== 'prepared') return prepared;

  if (config.controllerBridge?.approvalViaWhatsApp) {
    return reviewApplication({
      store, config, job, page, prepared, logger,
      submit: valid => submitPreparedApplication({ page, job, config, store, prepared, logger, confirmFn: valid, finalCheck: valid })
    });
  }
  return await submitPreparedApplication({ page, job, config, store, prepared, logger });
}
