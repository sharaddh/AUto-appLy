import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/db/store.js';
import { sha256Text } from '../src/integrations/resumePipeline.js';
import { prepareApplication, submitPreparedApplication } from '../src/application/apply.js';
import { launchBrowser, newPage } from '../src/browser/browser.js';

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wf-prep-'));
}

function seed(store, jobId, verdict, { withCover = true } = {}) {
  const description = 'Build REST APIs with Node.js and React as a software engineer intern.';
  const jobRow = store.upsertJob({
    jobKey: `prep-${jobId}`,
    url: 'https://wellfound.com/jobs/1',
    company: 'Acme',
    title: 'Software Engineer Intern',
    location: 'Remote',
    remoteType: 'remote',
    description
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-prep-art-'));
  const sel = path.join(dir, 'resume.pdf');
  fs.writeFileSync(sel, '%PDF-1.4 fake', 'utf8');
  const manifest = path.join(dir, 'run_manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ input_hashes: { jd_text_sha256: sha256Text(description) }, fit_verdict: verdict }), 'utf8');
  const report = path.join(dir, 'report.json');
  fs.writeFileSync(report, JSON.stringify({ verdict }), 'utf8');
  const cover = path.join(dir, 'cover_letter.txt');
  if (withCover) fs.writeFileSync(cover, 'Tailored cover letter from D:/apply.', 'utf8');
  store.upsertResumeArtifact({
    jobId: jobRow.id,
    jdHash: sha256Text(description),
    pipelineMode: 'mock',
    status: 'generated',
    outputDir: dir,
    resumePdfPath: sel,
    selectedResumePath: sel,
    selectedResumeFormat: 'pdf',
    coverLetterPath: withCover ? cover : null,
    manifestPath: manifest,
    reportPath: report,
    sourceType: 'generated',
    fitVerdict: verdict,
    fitReasons: [verdict],
    fitMetrics: {},
    fitReport: { verdict }
  });
  return { id: jobRow.id, url: jobRow.url, title: jobRow.title, company: jobRow.company_name, location: jobRow.location, description };
}

const profile = {
  name: 'Sharad Rathore',
  email: 'sharad@example.com',
  location: 'Gwalior, India',
  yearsOfExperience: 0,
  skills: ['Node.js', 'React'],
  links: { linkedin: '', github: 'https://github.com/sharaddh', portfolio: '' },
  defaultApplicationAnswers: {},
  resumePath: ''
};

function baseConfig(root) {
  return {
    application: { mode: 'assisted', autoSubmit: false, requireManualConfirmation: true, pauseBeforeSubmitMs: 0, maxApplicationsPerRun: 3, dailyLimit: 5 },
    search: { pageLoadTimeoutMs: 15000, delayMinMs: 0, delayMaxMs: 0 },
    candidate: { resumePath: './resumes/resume.pdf' },
    resumePipeline: { enabled: true, useLatestGeneratedPdfForApply: true },
    browser: { headless: true, slowMoMs: 0, userDataDir: path.join(root, 'profile') }
  };
}

const FORM_HTML = `<!doctype html><html><body>
  <a href="/jobs/applications">My applications</a>
  <form>
    <label for="cover">Cover letter</label>
    <textarea id="cover" name="cover" required></textarea>
    <label for="resume">Resume</label>
    <input id="resume" type="file" accept=".pdf,.docx">
    <button type="submit" id="submit-btn">Submit application</button>
  </form>
  <script>
    document.getElementById('submit-btn').addEventListener('click', (e) => {
      e.preventDefault();
      document.body.innerHTML = '<h1>Your application has been sent</h1>';
    });
  </script>
</body></html>`;

test('real mock page: APPLY prepares, uploads selected resume, inserts generated cover letter', async () => {
  const root = tmpRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  let context;
  try {
    const job = seed(store, 1, 'APPLY');
    context = await launchBrowser(baseConfig(root), root);
    const page = await newPage(context);
    await page.setContent(FORM_HTML);

    const res = await prepareApplication({ page, job, profile, config: baseConfig(root), store, rootDir: root, logger: { info() {}, warn() {}, error() {} }, dryRun: false });
    assert.equal(res.status, 'prepared');
    assert.equal(res.report.coverLetterUsed, true);
    assert.equal(res.report.resumeSelection.source, 'file-upload');
    assert.equal(res.report.resumeSelection.verification, 'verified');
    assert.equal(res.report.resumeSelection.uploaded, true);

    const coverValue = await page.locator('#cover').inputValue();
    assert.match(coverValue, /Tailored cover letter from D:\/apply/);
    const fileCount = await page.evaluate(() => document.getElementById('resume').files.length);
    assert.equal(fileCount, 1, `resumeUpload=${JSON.stringify(res.report.resumeUpload)} filled=${JSON.stringify(res.report.filled)}`);
  } finally {
    if (context) await context.close().catch(() => {});
    store.close();
  }
});

test('real mock page: hidden application form is opened via Apply button before fill/upload', async () => {
  const root = tmpRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  let context;
  try {
    const job = seed(store, 4, 'APPLY');
    context = await launchBrowser(baseConfig(root), root);
    const page = await newPage(context);
    await page.setContent(`<!doctype html><html><body>
      <button type="button" id="apply-btn">Apply now</button>
      <div id="app-form" style="display:none">
        <label for="cover2">Cover letter</label>
        <textarea id="cover2" required></textarea>
        <label for="why2">What interests you about working for this company?</label>
        <textarea id="why2"></textarea>
        <label for="resume2">Resume</label>
        <input id="resume2" type="file" accept=".pdf,.docx">
      </div>
      <script>document.getElementById('apply-btn').addEventListener('click', () => { document.getElementById('app-form').style.display = 'block'; });</script>
    </body></html>`);

    const res = await prepareApplication({ page, job, profile, config: baseConfig(root), store, rootDir: root, logger: { info() {}, warn() {}, error() {} }, dryRun: false });
    assert.equal(res.report.formOpen.opened, true);
    assert.equal(res.status, 'prepared');
    assert.equal(await page.evaluate(() => document.getElementById('resume2').files.length), 1);
    assert.match(await page.locator('#cover2').inputValue(), /Tailored cover letter/);
    assert.match(await page.locator('#why2').inputValue(), /I am interested in/);
  } finally {
    if (context) await context.close().catch(() => {});
    store.close();
  }
});

async function prepareOnHtml({ seedId, html }) {
  const root = tmpRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  let context;
  try {
    const job = seed(store, seedId, 'APPLY');
    context = await launchBrowser(baseConfig(root), root);
    const page = await newPage(context);
    await page.setContent(html);
    const res = await prepareApplication({ page, job, profile, config: baseConfig(root), store, rootDir: root, logger: { info() {}, warn() {}, error() {} }, dryRun: false });
    return { res, app: store.getApplicationByJobId(job.id) };
  } finally {
    if (context) await context.close().catch(() => {});
    store.close();
  }
}

const PROFILE_FORM = (resumeLine) => `<!doctype html><html><body>
  <a href="/jobs/applications">My applications</a>
  <form>
    <p>${resumeLine}</p>
    <label for="cover">Cover letter</label>
    <textarea id="cover" required></textarea>
    <button type="submit">Send application</button>
  </form>
</body></html>`;

test('profile-resume flow with filename matching intended resume is verified without any upload', async () => {
  // seed() writes the intended artifact as resume.pdf
  const { res, app } = await prepareOnHtml({ seedId: 5, html: PROFILE_FORM('Your resume: resume.pdf') });
  assert.equal(res.status, 'prepared');
  assert.equal(res.report.resumeSelection.source, 'profile-resume');
  assert.equal(res.report.resumeSelection.verification, 'verified');
  assert.equal(res.report.resumeSelection.profileResumeName, 'resume.pdf');
  assert.equal(res.report.resumeSelection.uploaded, false);
  assert.equal(res.report.resumeUpload.attempted, false);
  assert.equal(res.report.resumeUpload.uploaded, false);
  assert.equal(app.answers_json.includes('profile-resume'), true);
});

test('profile-resume phrase without filename is unverified and blocks submission', async () => {
  const { res } = await prepareOnHtml({ seedId: 6, html: PROFILE_FORM('Your resume is attached') });
  assert.equal(res.status, 'pending_manual');
  assert.equal(res.report.resumeSelection.source, 'profile-resume');
  assert.equal(res.report.resumeSelection.verification, 'unverified');
  assert.equal(res.report.resumeUpload.uploaded, false);
  assert.match(res.report.blockers.join(' '), /could not be verified/i);
});

test('profile-resume filename mismatch blocks submission', async () => {
  const { res } = await prepareOnHtml({ seedId: 7, html: PROFILE_FORM('Your resume: Some_Other_Resume.pdf') });
  assert.equal(res.status, 'pending_manual');
  assert.equal(res.report.resumeSelection.source, 'profile-resume');
  assert.equal(res.report.resumeSelection.verification, 'mismatch');
  assert.match(res.report.blockers.join(' '), /mismatch/i);
});

test('unknown resume mechanism (no file input, no profile indicator) blocks and never claims upload', async () => {
  const html = `<!doctype html><html><body>
    <a href="/jobs/applications">My applications</a>
    <form>
      <label for="why">What interests you about working for this company?</label>
      <textarea id="why"></textarea>
      <button type="submit">Send application</button>
    </form>
  </body></html>`;
  const { res } = await prepareOnHtml({ seedId: 8, html });
  assert.equal(res.status, 'pending_manual');
  assert.equal(res.report.resumeSelection.source, 'unknown');
  assert.equal(res.report.resumeSelection.verification, 'unverified');
  assert.equal(res.report.resumeUpload.attempted, false);
  assert.equal(res.report.resumeUpload.uploaded, false);
  assert.match(res.report.blockers.join(' '), /No identifiable resume mechanism/i);
});

test('mandatory confirmation cannot be disabled by config (decline => not submitted)', async () => {
  const root = tmpRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  let context;
  try {
    const job = seed(store, 2, 'APPLY');
    context = await launchBrowser(baseConfig(root), root);
    const page = await newPage(context);
    await page.setContent(FORM_HTML);
    store.upsertApplication({ jobId: job.id, status: 'prepared', mode: 'assisted', confirmationRequired: false, confirmedByHuman: false, resumePath: store.getLatestResumeArtifactByJobId(job.id).selected_resume_path, answers: {} });

    let confirmCalls = 0;
    const cfg = baseConfig(root);
    cfg.application.autoSubmit = true;
    cfg.application.requireManualConfirmation = false; // must NOT disable confirmation
    const res = await submitPreparedApplication({
      page,
      job,
      config: cfg,
      store,
      prepared: { report: { canSubmit: true } },
      _logger: { info() {}, warn() {}, error() {} },
      confirmFn: async () => { confirmCalls++; return false; }
    });
    assert.equal(confirmCalls, 1);
    assert.equal(res.status, 'pending_manual');
    assert.notEqual(store.getApplicationByJobId(job.id).status, 'submitted');
  } finally {
    if (context) await context.close().catch(() => {});
    store.close();
  }
});

test('explicit confirmation on mock page submits only after clickSubmit clicked=true', async () => {
  const root = tmpRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  let context;
  try {
    const job = seed(store, 3, 'APPLY');
    context = await launchBrowser(baseConfig(root), root);
    const page = await newPage(context);
    await page.setContent(FORM_HTML);
    store.upsertApplication({ jobId: job.id, status: 'prepared', mode: 'assisted', confirmationRequired: true, confirmedByHuman: false, resumePath: store.getLatestResumeArtifactByJobId(job.id).selected_resume_path, answers: {} });

    const cfg = baseConfig(root);
    cfg.application.autoSubmit = true;
    const res = await submitPreparedApplication({
      page,
      job,
      config: cfg,
      store,
      prepared: { report: { canSubmit: true } },
      _logger: { info() {}, warn() {}, error() {} },
      confirmFn: async () => true
    });
    assert.equal(res.status, 'submitted');
    assert.equal(store.getApplicationByJobId(job.id).status, 'submitted');
  } finally {
    if (context) await context.close().catch(() => {});
    store.close();
  }
});

test('authenticated review uses one active form and returns the same receipt on retry', async () => {
  const { startBridge } = await import('../src/controllerBridge/server.js');
  const { applyToJob } = await import('../src/application/apply.js');
  const root = tmpRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  const config = baseConfig(root);
  config.application.autoSubmit = true;
  config.dailyApplicationLimit = 1;
  config.controllerBridge = { enabled: true, approvalViaWhatsApp: true, tokenEnv: 'TEST_REVIEW_TOKEN', port: 0 };
  process.env.TEST_REVIEW_TOKEN = 'local-test-only';
  const server = await startBridge({ store, config });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  const headers = { authorization: 'Bearer local-test-only', 'content-type': 'application/json' };
  const post = (path, data) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(data) });
  let context;
  let pending;
  try {
    assert.equal((await fetch(base + '/status')).status, 401);
    assert.equal((await fetch(base + '/status', { headers })).status, 200);
    const answer = { questionId: 'q', answer: 'yes', confirmedBy: 'admin', confirmedAt: new Date().toISOString(), provenance: 'test', factType: null };
    assert.equal((await post('/candidate-answers', answer)).status, 200);
    assert.equal((await post('/candidate-answers', { ...answer, answer: 'changed' })).status, 409);
    const job = seed(store, 123, 'APPLY');
    store.db.prepare("UPDATE resume_artifacts SET pipeline_mode='live'").run();
    context = await launchBrowser(config, root);
    const page = await newPage(context);
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: FORM_HTML }));
    pending = applyToJob({ page, job, profile, config, store, rootDir: root, logger: { info() {}, warn() {}, error() {} } });
    const path = '/applications/' + job.id;
    let snapshot;
    for (let n = 0; n < 100; n++) {
      snapshot = (await (await fetch(base + path, { headers })).json()).application;
      if (snapshot?.reviewId) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(snapshot?.blockers, []);
    const request = { applicationId: String(job.id), reviewId: snapshot.reviewId, approvedAt: new Date().toISOString(),
      approvedBy: 'admin', approvalMessageId: 'msg-123', idempotencyKey: 'key-123' };
    const submit = async body => (await post(path + '/submit', body)).json();
    assert.equal((await submit({ ...request, approvedAt: '2000-01-01T00:00:00.000Z' })).status, 'blocked');
    const receipt = await submit(request);
    assert.equal(receipt.status, 'submitted');
    assert.equal((await pending).status, 'submitted');
    assert.deepEqual(await submit(request), receipt);
    assert.equal((await submit({ ...request, idempotencyKey: 'different' })).status, 'blocked');
    assert.equal(store.countSubmittedToday(), 1);
  } finally {
    if (context) await context.close();
    await pending;
    await new Promise(resolve => server.close(resolve));
    store.close();
    delete process.env.TEST_REVIEW_TOKEN;
  }
});

test('fallback cover letters require manual review with an otherwise valid APPLY verdict', async () => {
  const root = tmpRoot();
  const store = new Store(path.join(root, 'test.sqlite'));
  const config = baseConfig(root);
  const job = seed(store, 124, 'APPLY');
  const file = store.getLatestResumeArtifactByJobId(job.id).manifest_path;
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), degraded_roles: ['cover_letter'] }));
  const context = await launchBrowser(config, root);
  try {
    const page = await newPage(context);
    await page.setContent(FORM_HTML);
    const result = await prepareApplication({ page, job, profile, config, store, rootDir: root, logger: console });
    assert.equal(result.report.canSubmit, false);
    assert.match(result.report.blockers.join(' '), /fallback letter/);
  } finally {
    await context.close();
    store.close();
  }
});
