import fs from 'fs';
import path from 'path';
import { sleep, randomInt } from '../utils/helpers.js';
import { saveDebugSnapshot } from '../browser/browser.js';

const SENSITIVE_PATTERNS = [
  /\b(visa|sponsorship|work authorization|authorized to work|citizenship|citizen|passport)\b/i,
  /\b(gender|race|ethnicity|ethnic|veteran|disability|sexual orientation|pronoun|religion|marital)\b/i,
  /\b(criminal|conviction|felony|misdemeanor|background check)\b/i,
  /\b(salary|compensation|ctc|expected pay|pay expectation|desired pay|rate expectation)\b/i,
  /\b(notice period|current ctc|last drawn|government id|ssn|social security|aadhar|pan card)\b/i
];

function isSensitiveQuestion(text) {
  return SENSITIVE_PATTERNS.some((re) => re.test(text || ''));
}

function normalizeLabel(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function getAnswerForLabel(label, profile, job) {
  const l = (label || '').toLowerCase();
  const defaults = profile.defaultApplicationAnswers || {};
  const links = profile.links || {};

  const directMap = [
    { test: /full name|your name|^name\b/, value: profile.name },
    { test: /email/, value: profile.email },
    { test: /phone|mobile/, value: profile.phone },
    { test: /location|city|where .*based/, value: profile.location },
    { test: /linkedin/, value: links.linkedin },
    { test: /github/, value: links.github },
    { test: /portfolio|website/, value: links.portfolio || links.website },
    { test: /years? of experience|experience/, value: profile.yearsOfExperience != null ? String(profile.yearsOfExperience) : '' },
    { test: /why .* interested|why .* role|why .* company|why do you want|what interests you|interests you about/, value: `I am interested in the ${job.title || 'role'} at ${job.company || 'your company'} because it aligns with my skills (${(profile.skills || []).slice(0, 6).join(', ')}) and my goal to grow as a software engineer.` },
    { test: /cover letter|note to hiring|additional information/, value: defaults.coverLetter || '' }
  ];

  for (const entry of directMap) {
    if (entry.test.test(l) && entry.value) return String(entry.value);
  }

  // exact-ish default answer key match
  for (const [k, v] of Object.entries(defaults)) {
    if (l.includes(k.toLowerCase()) && v) return String(v);
  }

  return null;
}

async function collectQuestions(page) {
  return await page.evaluate(() => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    };

    function labelForControl(el) {
      const id = el.getAttribute('id');
      if (id) {
        const byFor = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (byFor) return norm(byFor.textContent);
      }
      const wrap = el.closest('label');
      if (wrap) return norm(wrap.textContent);
      const aria = el.getAttribute('aria-label');
      if (aria) return norm(aria);
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) return norm(placeholder);

      // Walk up to find nearby text
      let parent = el.parentElement;
      for (let i = 0; i < 3 && parent; i++) {
        const clone = parent.cloneNode(true);
        clone.querySelectorAll('input,textarea,select,button,svg,path,style,script').forEach((n) => n.remove());
        const txt = norm(clone.textContent);
        if (txt && txt.length <= 180) return txt;
        parent = parent.parentElement;
      }
      return '';
    }

    const controls = [...document.querySelectorAll('input,textarea,select')]
      .filter(isVisible)
      .filter((el) => !['hidden', 'submit', 'button', 'file'].includes((el.getAttribute('type') || '').toLowerCase()))
      .filter((el) => !el.disabled);

    const questions = controls.map((el, idx) => {
      const label = labelForControl(el);
      const type = (el.getAttribute('type') || el.tagName || '').toLowerCase();
      const required = !!el.required || el.getAttribute('aria-required') === 'true';
      const name = el.getAttribute('name') || '';
      const value = (el.value || '').trim();
      const options = el.tagName.toLowerCase() === 'select'
        ? [...el.querySelectorAll('option')].map((o) => norm(o.textContent)).filter(Boolean).slice(0, 20)
        : undefined;
      return { index: idx, label, type, required, name, value, options };
    });

    // Also detect file inputs (resume)
    const fileInputs = [...document.querySelectorAll('input[type="file"]')].filter(isVisible).map((el) => ({
      label: labelForControl(el),
      name: el.getAttribute('name') || '',
      accept: el.getAttribute('accept') || ''
    }));

    return { questions, fileInputs };
  });
}

async function fillControlByLabel(page, label, value) {
  const locator = page.locator('input,textarea,select').filter({ hasNot: page.locator('[type="hidden"]') });
  const count = await locator.count();
  const target = label.toLowerCase();
  for (let i = 0; i < count; i++) {
    const el = locator.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const meta = await el.evaluate((node) => {
      const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
      const id = node.getAttribute('id');
      let label = '';
      if (id) {
        const byFor = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (byFor) label = norm(byFor.textContent);
      }
      if (!label) {
        const wrap = node.closest('label');
        if (wrap) label = norm(wrap.textContent);
      }
      if (!label) label = norm(node.getAttribute('aria-label') || node.getAttribute('placeholder') || '');
      return { label, type: (node.getAttribute('type') || node.tagName || '').toLowerCase(), tag: node.tagName.toLowerCase() };
    });
    const l = (meta.label || '').toLowerCase();
    if (!l) continue;
    if (l.includes(target) || target.includes(l)) {
      if (meta.tag === 'select') {
        await el.selectOption({ label: value }).catch(async () => { await el.selectOption(value).catch(() => {}); });
      } else {
        await el.fill('');
        await el.type(String(value), { delay: 20 });
      }
      return true;
    }
  }
  return false;
}

function extOf(p) {
  return p ? path.extname(String(p)).toLowerCase() : '';
}

function isUploadableResumePath(p) {
  const ext = extOf(p);
  return ext === '.pdf' || ext === '.docx';
}

function pickResumeForUpload({ selectedPath, pdfPath, docxPath, configuredPath, accept = '' }) {
  const acceptLow = String(accept || '').toLowerCase();
  const acceptsPdf = !acceptLow || acceptLow.includes('.pdf') || acceptLow.includes('pdf');
  const acceptsDocx = !acceptLow || acceptLow.includes('.docx') || acceptLow.includes('application/vnd.openxmlformats-officedocument.wordprocessingml.document') || acceptLow.includes('word');
  // Never attach LaTeX source
  const candidates = [selectedPath, pdfPath, docxPath, configuredPath].filter(Boolean);
  const existing = candidates.filter((p) => fs.existsSync(p));
  const usable = existing.filter((p) => isUploadableResumePath(p));
  // Prefer PDF when available and accepted
  const pdf = usable.find((p) => extOf(p) === '.pdf');
  const docx = usable.find((p) => extOf(p) === '.docx');
  if (pdf && acceptsPdf) return { path: pdf, reason: 'pdf-preferred', accept, considered: usable };
  if (docx && acceptsDocx) return { path: docx, reason: pdf ? 'pdf-not-accepted-but-docx-accepted' : 'pdf-unavailable-docx-used', accept, considered: usable };
  if (pdf) return { path: pdf, reason: 'pdf-fallback-accept-unknown', accept, considered: usable };
  if (docx) return { path: docx, reason: 'docx-fallback-accept-unknown', accept, considered: usable };
  return { path: null, reason: 'no-acceptable-uploadable-resume', accept, considered: existing };
}

async function tryUploadResume(page, resumeSelection, logger) {
  const selection = typeof resumeSelection === 'string' ? { path: resumeSelection } : (resumeSelection || {});
  const initialPath = selection.path || selection.selectedPath || selection.pdfPath || selection.docxPath || selection.configuredPath || null;
  if (!initialPath) return { attempted: false, uploaded: false, reason: selection.reason || 'No resume path configured' };
  if (!fs.existsSync(initialPath)) return { attempted: false, uploaded: false, reason: `Resume not found: ${initialPath}` };

  // Prefer input[type=file]
  const fileInput = page.locator('input[type="file"]');
  if (await fileInput.count() > 0) {
    const first = fileInput.first();
    const accept = await first.getAttribute('accept').catch(() => '') || '';
    const chosen = pickResumeForUpload({ ...selection, accept });
    if (!chosen.path) {
      return { attempted: false, uploaded: false, reason: chosen.reason, accept, considered: chosen.considered };
    }
    try {
      await first.setInputFiles(chosen.path);
      logger.info('Resume file attached to file input', { resumePath: chosen.path, accept, reason: chosen.reason });
      return { attempted: true, uploaded: true, reason: `Attached to input[type=file] (${chosen.reason})`, accept, usedPath: chosen.path };
    } catch (err) {
      // If DOCX failed but PDF exists (or vice versa), try alternate accepted format
      const alt = (chosen.path !== initialPath ? initialPath : null);
      if (alt && fs.existsSync(alt) && isUploadableResumePath(alt)) {
        try {
          await first.setInputFiles(alt);
          logger.warn('Resume upload retried with alternate file', { resumePath: alt, firstAttempt: chosen.path });
          return { attempted: true, uploaded: true, reason: `Attached alternate file after failure (${chosen.reason})`, accept, usedPath: alt, firstError: err.message };
        } catch {}
      }
      return { attempted: true, uploaded: false, reason: `Failed to set file input: ${err.message}`, accept, usedPath: chosen.path };
    }
  }

  // Fallback: click a Resume/CV button that might open a file chooser
  const button = typeof page.getByRole === 'function' ? page.getByRole('button', { name: /resume|cv|upload/i }).first() : null;
  if (button && await button.isVisible().catch(() => false)) {
    try {
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 5000 }),
        button.click()
      ]);
      const chosen = pickResumeForUpload({ ...selection, accept: '' });
      if (!chosen.path) return { attempted: false, uploaded: false, reason: chosen.reason };
      await chooser.setFiles(chosen.path);
      logger.info('Resume uploaded via file chooser', { resumePath: chosen.path });
      return { attempted: true, uploaded: true, reason: `Uploaded via file chooser (${chosen.reason})`, usedPath: chosen.path };
    } catch (err) {
      return { attempted: true, uploaded: false, reason: `Resume upload button found but chooser failed: ${err.message}` };
    }
  }

  return { attempted: false, uploaded: false, reason: 'No file input or upload button detected' };
}

function splitFullName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: '', lastName: '' };
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  return { firstName: parts.slice(0, -1).join(' '), lastName: parts.slice(-1).join(' ') };
}

function getAnswerForQuestion(question, profile, job, coverLetter = '') {
  const label = normalizeLabel(question.label || question.name || '');
  if (!label) return { answer: null, reason: 'no-label' };

  const l = label.toLowerCase();
  if (isSensitiveQuestion(l)) {
    return { answer: null, reason: 'sensitive-question-flagged' };
  }

  // Generated D:\apply cover letter takes precedence for cover-letter/note fields.
  if (coverLetter && /cover letter|note to (the )?hiring|message to (the )?(employer|hiring|company)|additional information|anything else you'd like/i.test(l)) {
    return { answer: coverLetter, reason: 'generated-cover-letter' };
  }

  // Name heuristics (avoid putting full name in last-name-only fields).
  if (/\b(first\s*name|given\s*name)\b/i.test(l)) {
    const { firstName } = splitFullName(profile.name);
    return { answer: firstName || null, reason: firstName ? 'profile.firstName' : 'missing-profile-name' };
  }
  if (/\b(last\s*name|family\s*name|surname)\b/i.test(l)) {
    const { lastName } = splitFullName(profile.name);
    return { answer: lastName || null, reason: lastName ? 'profile.lastName' : 'missing-profile-last-name' };
  }
  if (/\b(full\s*name|your\s*name|^name\b)\b/i.test(l)) {
    return { answer: profile.name || null, reason: profile.name ? 'profile.name' : 'missing-profile-name' };
  }

  const direct = getAnswerForLabel(label, profile, job);
  if (direct) return { answer: direct, reason: 'mapped' };

  // Safe generic fallbacks
  if (/location/.test(l) && profile.location) return { answer: profile.location, reason: 'profile.location' };
  if (/linkedin/.test(l) && profile.links?.linkedin) return { answer: profile.links.linkedin, reason: 'profile.links.linkedin' };
  if (/github/.test(l) && profile.links?.github) return { answer: profile.links.github, reason: 'profile.links.github' };
  if (/portfolio|website/.test(l) && (profile.links?.portfolio || profile.links?.website)) {
    return { answer: profile.links.portfolio || profile.links.website, reason: 'profile.links.portfolio' };
  }

  // For required unknown questions, do not guess.
  return { answer: null, reason: question.required ? 'unknown-required-question' : 'unknown-optional-question' };
}

async function hasVisibleFormControls(page) {
  try {
    const fileInput = page.locator('input[type="file"]').first();
    if (await fileInput.count().catch(() => 0) > 0 && await fileInput.isVisible().catch(() => false)) return true;
  } catch { /* fall through */ }
  try {
    const n = await page.evaluate(() => {
      const els = [...document.querySelectorAll('input,textarea,select')].filter((el) => {
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (['hidden', 'submit', 'button'].includes(type)) return false;
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (style.visibility === 'hidden' || style.display === 'none' || rect.width === 0 || rect.height === 0) return false;
        const hay = `${el.getAttribute('name') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`.toLowerCase();
        return !hay.includes('search');
      });
      return els.length;
    });
    return typeof n === 'number' && n > 0;
  } catch {
    return false;
  }
}

/**
 * Wellfound job pages do not render the application form until "Apply" is
 * clicked. Open it (this never clicks the final Submit button). If the click
 * navigates to an external site, report that so preparation fails safe.
 */
export async function openApplicationForm(page, logger) {
  if (await hasVisibleFormControls(page)) return { opened: false, reason: 'form-already-visible', external: false };
  const selectors = [
    'button[class*="applyButton"]:has-text("Apply now")',
    'button[class*="applyButton"]:has-text("Apply")',
    'button:has-text("Apply now")',
    'button:has-text("Apply")'
  ];
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (!(await loc.count().catch(() => 0))) continue;
      if (!(await loc.isVisible().catch(() => false))) continue;
      if (await loc.isDisabled().catch(() => false)) continue;
      await loc.click({ timeout: 8000 });
      await page.waitForTimeout(2500).catch(() => {});
      let host = '';
      try { host = new URL(page.url()).hostname; } catch { /* ignore */ }
      const external = !!host && !/(^|\.)wellfound\.com$|(^|\.)angel\.co$|^localhost$|^127\.0\.0\.1$/.test(host);
      logger?.info?.('Opened application form via Apply button', { selector: sel, url: page.url(), external });
      return { opened: true, reason: 'apply-clicked', external, url: page.url() };
    } catch {
      continue;
    }
  }
  return { opened: false, reason: 'apply-button-not-found', external: false };
}

/**
 * Determine how the current Wellfound form attaches a resume:
 * - 'file-upload': a visible file input or resume-upload button exists.
 * - 'profile-resume': visible form/modal text indicates an existing profile
 *   resume (phrase and/or a resume filename). Verification compares any
 *   exposed filename against the locally intended resume; a phrase without
 *   a filename stays 'unverified' and must block submission.
 * - 'unknown': no identifiable mechanism in the exposed DOM. Never assume a
 *   profile resume exists or matches; submission is blocked for review.
 * Detection is scoped to dialog/modal/form containers when present so job
 * description text cannot masquerade as resume evidence.
 */
export async function detectResumeMechanism(page, { intendedResumePath = null } = {}) {
  const intendedResumeName = intendedResumePath ? path.basename(String(intendedResumePath)) : null;
  const base = { intendedResumePath: intendedResumePath || null, intendedResumeName, profileResumeName: null, evidence: [] };

  try {
    const fileInput = page.locator('input[type="file"]').first();
    if (await fileInput.count().catch(() => 0) > 0 && await fileInput.isVisible().catch(() => false)) {
      return { ...base, source: 'file-upload', verification: 'pending-upload', evidence: ['visible file input'] };
    }
  } catch { /* continue to other indicators */ }

  try {
    if (typeof page.getByRole === 'function') {
      const button = page.getByRole('button', { name: /upload.*resume|resume.*upload|attach.*resume|add.*resume/i }).first();
      if (await button.isVisible().catch(() => false)) {
        return { ...base, source: 'file-upload', verification: 'pending-upload', evidence: ['visible resume upload button'] };
      }
    }
  } catch { /* continue */ }

  let lines = [];
  try {
    const result = await page.evaluate(() => {
      const isVisible = (el) => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
      };
      const scoped = [...document.querySelectorAll('[role="dialog"], dialog, form, [class*="Modal"], [class*="modal"]')]
        .filter(isVisible)
        .map((el) => (el.innerText || el.textContent || '').trim())
        .filter(Boolean);
      const roots = scoped.length ? scoped : [(document.body?.innerText || '').trim()];
      const out = [];
      for (const root of roots) {
        for (const line of root.split('\n').map((l) => l.trim()).filter(Boolean)) {
          if (/resume|\.pdf\b|\.docx\b/i.test(line) && line.length <= 240) out.push(line);
        }
      }
      return { lines: out.slice(0, 12) };
    });
    if (result && Array.isArray(result.lines)) lines = result.lines;
  } catch { /* fake pages / evaluate failures fall through to unknown */ }

  const joined = lines.join(' | ');
  const filenameMatch = joined.match(/([A-Za-z0-9][\w .()-]*\.(?:pdf|docx))\b/i);
  const profileResumeName = filenameMatch ? filenameMatch[1].trim() : null;
  const phraseMatch = /your resume|resume on file|profile resume|existing resume|attached resume|resume attached/i.test(joined);

  if (profileResumeName || phraseMatch) {
    const evidence = [...lines];
    let verification = 'unverified';
    if (profileResumeName && intendedResumeName) {
      verification = profileResumeName.toLowerCase() === intendedResumeName.toLowerCase() ? 'verified' : 'mismatch';
    }
    return { ...base, source: 'profile-resume', verification, profileResumeName, evidence };
  }
  return { ...base, source: 'unknown', verification: 'unverified', evidence: [] };
}

export async function inspectAndFillApplication({ page, job, profile, config, store, rootDir, logger, dryRun = false, coverLetter = '', coverLetterProvider = null }) {
  const startedAt = new Date().toISOString();
  const formOpen = await openApplicationForm(page, logger);
  if (formOpen.external) {
    const summary = {
      startedAt,
      finishedAt: new Date().toISOString(),
      job: { id: job.id, title: job.title, company: job.company, url: job.url },
      dryRun,
      formOpen,
      resumeUpload: { attempted: false, uploaded: false, reason: 'external-application-flow' },
      resumeSelection: { source: 'unknown', verification: 'unverified', intendedResumePath: null, intendedResumeName: null, profileResumeName: null, evidence: [], uploaded: false, usedPath: null },
      resumeSource: 'unknown',
      resumeVerification: 'unverified',
      coverLetterUsed: false,
      coverLetterProvider: coverLetterProvider || null,
      questionsDetected: 0,
      fileInputs: [],
      filledCount: 0,
      skippedCount: 0,
      sensitiveCount: 0,
      unknownRequiredCount: 0,
      filled: [],
      skipped: [],
      sensitive: [],
      unknownRequired: [],
      blockers: [`External application flow detected (${formOpen.url || 'unknown URL'}); only Wellfound on-site applications are supported.`],
      canSubmit: false
    };
    summary.snapshot = await saveDebugSnapshot(page, rootDir, `apply-prepare-${job.id}`).catch(() => null);
    return summary;
  }
  const { questions, fileInputs } = await collectQuestions(page);
  const filled = [];
  const skipped = [];
  const sensitive = [];
  const unknownRequired = [];

  // Resume upload first (prefer generated PDF, then DOCX; never LaTeX)
  const configuredResumePath = config?.candidate?.resumePath ? path.resolve(rootDir, config.candidate.resumePath) : null;
  const latestArtifact = store?.getLatestResumeArtifactByJobId?.(job.id) || null;
  const useGenerated = config?.resumePipeline?.useLatestGeneratedPdfForApply !== false;
  const artifactUsable = useGenerated && latestArtifact && ['generated','reused'].includes(latestArtifact.status);
  const artifactPdf = (artifactUsable && latestArtifact?.resume_pdf_path) ? latestArtifact.resume_pdf_path : null;
  const artifactDocx = (artifactUsable && latestArtifact?.resume_docx_path) ? latestArtifact.resume_docx_path : null;
  const artifactSelected = (artifactUsable && latestArtifact?.selected_resume_path) ? latestArtifact.selected_resume_path : null;
  const resumeSelection = {
    selectedPath: artifactSelected || artifactPdf || artifactDocx || configuredResumePath,
    pdfPath: artifactPdf,
    docxPath: artifactDocx,
    configuredPath: configuredResumePath
  };
  // Detect the resume mechanism before attempting any upload. Profile-resume
  // and unknown flows must never attempt a nonexistent upload, and must
  // never claim an upload happened.
  const mechanism = await detectResumeMechanism(page, { intendedResumePath: resumeSelection.selectedPath });
  const resumeUpload = mechanism.source === 'file-upload'
    ? await tryUploadResume(page, resumeSelection, logger)
    : {
        attempted: false,
        uploaded: false,
        reason: mechanism.source === 'profile-resume'
          ? 'profile-resume flow: no file upload attempted'
          : 'no identifiable resume mechanism (no file input, upload button, or profile-resume indicator)'
      };
  const resumeSelectionSummary = {
    source: mechanism.source,
    verification: mechanism.source === 'file-upload'
      ? (resumeUpload.uploaded ? 'verified' : 'failed')
      : mechanism.verification,
    intendedResumePath: mechanism.intendedResumePath,
    intendedResumeName: mechanism.intendedResumeName,
    profileResumeName: mechanism.profileResumeName,
    evidence: mechanism.evidence,
    uploaded: !!resumeUpload.uploaded,
    usedPath: resumeUpload.usedPath || null
  };
  if (artifactSelected && !fs.existsSync(artifactSelected)) {
    logger.warn('Selected resume artifact path missing', { jobId: job.id, artifactSelected, configuredResumePath });
  }
  if (artifactPdf && !fs.existsSync(artifactPdf)) {
    logger.warn('Generated resume PDF path recorded but file missing; DOCX/config fallback may be used', { jobId: job.id, artifactPdf, artifactDocx, configuredResumePath });
  }
  if (resumeUpload?.usedPath && configuredResumePath && resumeUpload.usedPath !== configuredResumePath) {
    logger.info('Using artifact resume for application form', { jobId: job.id, resumePath: resumeUpload.usedPath, artifactId: latestArtifact?.id || null, sourceType: latestArtifact?.source_type || null });
  }

  for (const q of questions) {
    const label = normalizeLabel(q.label || q.name || '');
    if (!label) continue;
    if (isSensitiveQuestion(label)) {
      sensitive.push({ label, reason: 'Sensitive/personal question requires human review', required: q.required });
      continue;
    }
    if (!q.required && q.value) continue; // already filled

    const { answer, reason } = getAnswerForQuestion(q, profile, job, coverLetter);
    if (!answer) {
      const item = { label, reason, required: q.required, type: q.type };
      skipped.push(item);
      if (q.required) unknownRequired.push(item);
      continue;
    }

    if (dryRun) {
      filled.push({ label, value: answer, dryRun: true });
      continue;
    }

    try {
      const ok = await fillControlByLabel(page, label, answer);
      if (ok) {
        filled.push({ label, value: answer });
        await sleep(randomInt(150, 450));
      } else {
        skipped.push({ label, reason: 'control-not-found', required: q.required });
        if (q.required) unknownRequired.push({ label, reason: 'control-not-found', required: q.required });
      }
    } catch (err) {
      skipped.push({ label, reason: `fill-error:${err.message}`, required: q.required });
      if (q.required) unknownRequired.push({ label, reason: `fill-error:${err.message}`, required: q.required });
    }
  }

  const blockers = [];
  if (mechanism.source === 'file-upload') {
    if (resumeUpload?.attempted && !resumeUpload?.uploaded) {
      blockers.push(`Resume upload failed: ${resumeUpload.reason || 'unknown'}`);
    }
    if (artifactSelected && !resumeUpload?.uploaded) {
      // If we expected artifact use but couldn't upload, fail safe.
      blockers.push(`Required artifact resume was not uploaded (${resumeUpload?.reason || 'no upload'}).`);
    }
  } else if (mechanism.source === 'profile-resume') {
    // No upload is attempted or claimed. Submission is blocked unless the
    // profile resume exposed by the form verifiably matches the intended
    // locally selected resume.
    if (resumeSelectionSummary.verification === 'mismatch') {
      blockers.push(`Profile resume mismatch: form shows "${mechanism.profileResumeName || 'unknown'}" but intended resume is "${mechanism.intendedResumeName || 'unknown'}"; manual review required before submission.`);
    } else if (resumeSelectionSummary.verification !== 'verified') {
      blockers.push(`Profile resume could not be verified against intended resume "${mechanism.intendedResumeName || 'unknown'}" from the exposed form; manual review required before submission.`);
    }
  } else {
    blockers.push(`No identifiable resume mechanism in the application form (no file input, upload button, or profile-resume indicator); manual review required before submission.`);
  }
  const summary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    job: { id: job.id, title: job.title, company: job.company, url: job.url },
    dryRun,
    formOpen,
    resumeUpload,
    resumeSelection: resumeSelectionSummary,
    resumeSource: resumeSelectionSummary.source,
    resumeVerification: resumeSelectionSummary.verification,
    coverLetterUsed: !!(coverLetter && filled.some((f) => f.value === coverLetter)),
    coverLetterProvider: coverLetterProvider || null,
    questionsDetected: questions.length,
    fileInputs,
    filledCount: filled.length,
    skippedCount: skipped.length,
    sensitiveCount: sensitive.length,
    unknownRequiredCount: unknownRequired.length,
    filled: filled.map((f) => ({ label: f.label, valuePreview: String(f.value).slice(0, 80) })),
    skipped,
    sensitive,
    unknownRequired,
    blockers,
    canSubmit: blockers.length === 0 && unknownRequired.length === 0 && sensitive.filter((x) => x.required).length === 0
  };

  const snapshot = await saveDebugSnapshot(page, rootDir, `apply-prepare-${job.id}`);
  summary.snapshot = snapshot;

  return summary;
}


export async function clickSubmit(page, { dryRun = false, logger = null } = {}) {
  if (dryRun) return { clicked: false, reason: 'dry-run' };

  const selectors = [
    'button:has-text("Submit application")',
    'button:has-text("Submit")',
    'button[type="submit"]',
    'input[type="submit"]'
  ];

  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      const disabled = await loc.isDisabled().catch(() => false);
      if (disabled) continue;
      await loc.click({ timeout: 5000 });
      logger?.info?.('Clicked submit button', { selector: sel });
      return { clicked: true, selector: sel };
    }
  }

  // fallback by role
  const roleBtn = typeof page.getByRole === 'function' ? page.getByRole('button', { name: /submit/i }).first() : null;
  if (roleBtn && await roleBtn.isVisible().catch(() => false)) {
    const disabled = await roleBtn.isDisabled().catch(() => false);
    if (!disabled) {
      await roleBtn.click({ timeout: 5000 });
      logger?.info?.('Clicked submit button by role');
      return { clicked: true, selector: 'role:button-submit' };
    }
  }

  return { clicked: false, reason: 'submit-button-not-found' };
}

export async function detectSubmissionConfirmation(page) {
  // Conservative confirmation detection: look for visible confirmation text.
  const patterns = [
    /application (was )?submitted/i,
    /your application has been sent/i,
    /thanks for applying/i,
    /application received/i
  ];
  try {
    const bodyText = await page.locator('body').innerText({ timeout: 3000 });
    return patterns.some((p) => p.test(bodyText || ''));
  } catch {
    return false;
  }
}
