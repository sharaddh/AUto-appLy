import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/db/store.js';
import {
  buildAssessmentEventData,
  emitAssessmentEvent,
  flushControllerOutbox,
  getBridgeConfig,
} from '../src/controllerBridge/emit.js';
import { loadConfig } from '../src/config.js';

const TOKEN = 'test-controller-token-do-not-print';
process.env.TEST_CTRL_TOKEN = TOKEN;

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-outbox-'));
  return { dir, dbPath: path.join(dir, 'test.sqlite') };
}

function captureLogger() {
  const lines = [];
  const push = (level) => (msg, meta) => lines.push(`${level}: ${msg} ${meta ? JSON.stringify(meta) : ''}`);
  return { lines, info: push('info'), warn: push('warn'), error: push('error') };
}

function bridgeConfig(baseUrl, enabled = true) {
  return {
    controllerBridge: {
      enabled,
      controllerBaseUrl: baseUrl,
      tokenEnv: 'TEST_CTRL_TOKEN',
      flushIntervalMs: 5000,
    },
  };
}

/** Stub WhatsApp Controller: dedupes by eventId like the real endpoint, counts notifications. */
async function startStubController() {
  const received = [];
  const notifications = new Map();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      }
      const envelope = JSON.parse(body);
      received.push({ auth: req.headers.authorization, envelope });
      const duplicate = notifications.has(envelope.eventId);
      if (!duplicate) notifications.set(envelope.eventId, 1);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, duplicate }));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    received,
    notifications,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

function sampleJob() {
  return { id: 61, company: 'SalesDuo', title: 'Software Engineer Intern', url: 'https://wellfound.com/jobs/1' };
}

test('buildAssessmentEventData: APPLY with verified resume + fit score', (t) => {
  const { dir } = makeTempDb();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resumePath = path.join(dir, 'resume.pdf');
  const manifestPath = path.join(dir, 'run_manifest.json');
  const reportPath = path.join(dir, 'report.json');
  fs.writeFileSync(resumePath, '%PDF-fake');
  fs.writeFileSync(manifestPath, '{}');
  fs.writeFileSync(reportPath, '{}');

  const data = buildAssessmentEventData({
    job: sampleJob(),
    jdHash: 'sha256:abc',
    verdict: 'APPLY',
    reasons: ['Strong match'],
    metrics: { keyword_coverage: 82, outcome: 'APPLY' },
    assessmentStatus: 'completed',
    artifact: {
      selectedResumePath: resumePath, selectedResumeFormat: 'pdf', sourceType: 'generated',
      coverLetterPath: path.join(dir, 'cover_letter.txt'), manifestPath, reportPath,
    },
    matchScore: 77,
  });

  assert.equal(data.jobId, '61');
  assert.equal(data.verdict, 'APPLY');
  assert.equal(data.fitScore, 82);
  assert.equal(data.matchScore, 77);
  assert.equal(data.jdHash, 'sha256:abc');
  assert.equal(data.resumeVerification, 'verified');
  assert.equal(data.artifactAvailability.resume, true);
  assert.equal(data.artifactAvailability.coverLetter, true);
  assert.equal(data.assessmentStatus, 'completed');
});

test('buildAssessmentEventData: SKIP and blocked represented accurately', (t) => {
  const { dir } = makeTempDb();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const skip = buildAssessmentEventData({
    job: sampleJob(), jdHash: 'sha256:x', verdict: 'SKIP', reasons: ['Missing must-haves: Kubernetes'],
    metrics: { keyword_coverage: 20, outcome: 'SKIP' }, assessmentStatus: 'completed',
    artifact: { selectedResumePath: null, sourceType: 'generated' },
  });
  assert.equal(skip.verdict, 'SKIP');
  assert.equal(skip.resumeVerification, 'unknown');
  assert.equal(skip.artifactAvailability.resume, false);
  assert.equal(skip.applicationStatus, 'blocked');

  const blocked = buildAssessmentEventData({
    job: sampleJob(), jdHash: 'sha256:x', verdict: null, reasons: [],
    metrics: null, assessmentStatus: 'blocked', error: 'D:/apply run is blocked/DRAFT',
    artifact: {},
  });
  assert.equal(blocked.verdict, null);
  assert.equal(blocked.assessmentStatus, 'blocked');
  assert.equal(blocked.blocked, true);
  assert.match(blocked.error, /blocked/i);
});

test('emit + flush delivers authenticated envelope to controller exactly once', async (t) => {
  const { dir, dbPath } = makeTempDb();
  const stub = await startStubController();
  t.after(async () => { await stub.close(); });
  const store = new Store(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const logger = captureLogger();
  const config = bridgeConfig(stub.baseUrl);
  const savedJob = store.upsertJob({ jobKey: 'wf:61', url: sampleJob().url, company: 'SalesDuo', title: 'Software Engineer Intern', description: 'JD' });
  store.saveScore({ jobId: savedJob.id, score: 77, eligible: true, reasons: [], breakdown: {} });
  const job = { ...sampleJob(), id: savedJob.id };

  const result = await emitAssessmentEvent({
    store, config, logger, job, jdHash: 'sha256:abc',
    pipelineAssessment: { verdict: 'APPLY', reasons: ['Strong match'], metrics: { keyword_coverage: 82, outcome: 'APPLY' } },
    assessmentStatus: 'completed',
    artifact: { selectedResumePath: null, sourceType: 'generated' },
  });

  assert.equal(result.emitted, true);
  assert.equal(stub.received.length, 1);
  assert.equal(stub.received[0].auth, `Bearer ${TOKEN}`);
  const env = stub.received[0].envelope;
  assert.equal(env.schemaVersion, '1.0');
  assert.equal(env.source, 'wellfound-auto-apply');
  assert.equal(env.eventType, 'job.assessed');
  assert.equal(env.data.verdict, 'APPLY');
  assert.equal(env.data.fitScore, 82);
  assert.equal(env.data.matchScore, 77);
  assert.equal(stub.notifications.get(env.eventId), 1);

  const rows = store.listDueControllerOutbox(new Date(Date.now() + 24 * 3600 * 1000).toISOString(), 10);
  assert.equal(rows.length, 0, 'delivered rows are no longer due');
  const again = await flushControllerOutbox({ store, config, logger });
  assert.equal(again.delivered, 0);
  assert.equal(stub.received.length, 1, 'second flush does not redeliver');
  assert.ok(!JSON.stringify(logger.lines).includes(TOKEN), 'token never logged');
});

test('controller unavailable: event stays queued with backoff, then retry delivers once', async (t) => {
  const { dir, dbPath } = makeTempDb();
  const store = new Store(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const logger = captureLogger();

  // Reserve then release a port so the controller is genuinely unreachable.
  const probe = await startStubController();
  const deadPort = probe.port;
  await probe.close();

  const config = bridgeConfig(`http://127.0.0.1:${deadPort}`);
  const emitted = await emitAssessmentEvent({
    store, config, logger, job: sampleJob(), jdHash: 'sha256:abc',
    pipelineAssessment: { verdict: 'STRETCH', reasons: ['Gaps'], metrics: { keyword_coverage: 55, outcome: 'STRETCH' } },
    assessmentStatus: 'completed',
    artifact: { selectedResumePath: null },
  });
  assert.equal(emitted.emitted, true);

  let rows = store.listDueControllerOutbox(new Date(Date.now() + 24 * 3600 * 1000).toISOString(), 10);
  // Due-check with a far-future clock also respects attempts<20; inspect the raw row directly:
  const raw = store.db.prepare('SELECT * FROM controller_outbox WHERE event_id = ?').get(emitted.eventId);
  assert.ok(raw, 'outbox row exists');
  assert.equal(raw.delivered_at, null);
  assert.ok(Number(raw.attempts) >= 1, 'failed attempt recorded');
  assert.ok(raw.next_attempt_at > new Date().toISOString(), 'backoff scheduled in the future');
  assert.ok(!String(raw.last_error).includes(TOKEN), 'token not in stored error');
  assert.ok(!JSON.stringify(logger.lines).includes(TOKEN), 'token not in logs');
  rows = store.listDueControllerOutbox(new Date().toISOString(), 10);
  assert.equal(rows.length, 0, 'not due again until backoff passes');

  // Controller recovers on the same port; force due and flush.
  const stub = await startStubControllerOn(deadPort);
  t.after(async () => { await stub.close(); });
  store.db.prepare('UPDATE controller_outbox SET next_attempt_at = NULL WHERE event_id = ?').run(emitted.eventId);
  const retry = await flushControllerOutbox({ store, config, logger });
  assert.equal(retry.delivered, 1);
  assert.equal(stub.notifications.get(emitted.eventId), 1, 'exactly one notification after retry');
});

async function startStubControllerOn(port) {
  const received = [];
  const notifications = new Map();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const envelope = JSON.parse(body);
      received.push(envelope);
      if (!notifications.has(envelope.eventId)) notifications.set(envelope.eventId, 1);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, duplicate: false }));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { server, received, notifications, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

test('duplicate delivery of same envelope yields one notification', async (t) => {
  const { dir, dbPath } = makeTempDb();
  const stub = await startStubController();
  t.after(async () => { await stub.close(); });
  const store = new Store(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const logger = captureLogger();
  const config = bridgeConfig(stub.baseUrl);

  const emitted = await emitAssessmentEvent({
    store, config, logger, job: sampleJob(), jdHash: 'sha256:abc',
    pipelineAssessment: { verdict: 'APPLY', reasons: [], metrics: { keyword_coverage: 90, outcome: 'APPLY' } },
    assessmentStatus: 'completed', artifact: {},
  });
  assert.equal(stub.notifications.get(emitted.eventId), 1);

  // Simulate a transport-level duplicate of the exact same envelope.
  const raw = store.db.prepare('SELECT payload_json FROM controller_outbox WHERE event_id = ?').get(emitted.eventId);
  const dupRes = await fetch(`${stub.baseUrl}/api/v1/events/wellfound`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: raw.payload_json,
  });
  assert.equal(dupRes.status, 200);
  assert.equal((await dupRes.json()).duplicate, true);
  assert.equal(stub.notifications.get(emitted.eventId), 1, 'still exactly one notification');
});

test('pending outbox survives store restart and delivers afterwards', async (t) => {
  const { dir, dbPath } = makeTempDb();
  const logger = captureLogger();

  const probe = await startStubController();
  const deadPort = probe.port;
  await probe.close();
  const config = bridgeConfig(`http://127.0.0.1:${deadPort}`);

  let store = new Store(dbPath);
  const emitted = await emitAssessmentEvent({
    store, config, logger, job: sampleJob(), jdHash: 'sha256:abc',
    pipelineAssessment: { verdict: 'SKIP', reasons: ['No fit'], metrics: { keyword_coverage: 10, outcome: 'SKIP' } },
    assessmentStatus: 'completed', artifact: {},
  });
  assert.equal(emitted.emitted, true);
  store.close();

  // "Restart": reopen the same DB, controller now up on the same port.
  store = new Store(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const stub = await startStubControllerOn(deadPort);
  t.after(async () => { await stub.close(); });
  store.db.prepare('UPDATE controller_outbox SET next_attempt_at = NULL WHERE event_id = ?').run(emitted.eventId);
  const res = await flushControllerOutbox({ store, config, logger });
  assert.equal(res.delivered, 1);
  assert.equal(stub.notifications.get(emitted.eventId), 1);
  assert.equal(stub.received[0].data.verdict, 'SKIP');
});

test('loaded config with controllerBridge.enabled inserts assessment event into outbox (root-cause regression)', async (t) => {
  const { dir, dbPath } = makeTempDb();
  const store = new Store(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const logger = captureLogger();

  // Write a real config.json through loadConfig (the exact path that used to
  // strip controllerBridge, silently disabling emit before insert).
  const rawConfig = {
    jobTitles: ['Software Engineer Intern'],
    locations: ['Remote'],
    remotePreference: 'any',
    experienceLevel: 'internship_or_fresher',
    skills: ['JS'],
    minimumSalary: 0,
    minimumMatchScore: 60,
    dailyApplicationLimit: 5,
    search: { maxPagesPerRun: 1, resultsPerPage: 10, delayMinMs: 0, delayMaxMs: 0 },
    application: { mode: 'assisted', autoSubmit: false, requireManualConfirmation: true, pauseBeforeSubmitMs: 0, maxApplicationsPerRun: 1, dailyLimit: 5 },
    browser: { headless: true, slowMoMs: 0, userDataDir: './profiles/wellfound', channel: 'chrome' },
    llm: { enabled: false, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY', maxTokens: 200 },
    dashboard: { port: 3141 },
    candidate: { profilePath: './data/candidate-profile.json', resumePath: './resumes/resume.pdf' },
    platform: { baseUrl: 'https://wellfound.com', jobsUrl: 'https://wellfound.com/jobs' },
    controllerBridge: {
      enabled: true,
      controllerBaseUrl: 'http://127.0.0.1:9',
      port: 3143,
      tokenEnv: 'TEST_CTRL_TOKEN',
      flushIntervalMs: 5000
    }
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(rawConfig));
  const { config } = loadConfig(dir, 'config.json');
  assert.equal(getBridgeConfig(config).enabled, true);

  const emitted = await emitAssessmentEvent({
    store, config, logger, job: sampleJob(), jdHash: 'sha256:abc',
    pipelineAssessment: { verdict: 'APPLY', reasons: [], metrics: { keyword_coverage: 82, outcome: 'APPLY' } },
    assessmentStatus: 'completed', artifact: {},
  });
  assert.equal(emitted.emitted, true);
  assert.equal(emitted.reason, null);
  const raw = store.db.prepare('SELECT * FROM controller_outbox WHERE event_id = ?').get(emitted.eventId);
  assert.ok(raw, 'assessment event row inserted into controller_outbox via loaded config');
  assert.equal(raw.event_type, 'job.assessed');
  assert.equal(raw.delivered_at, null, 'unreachable controller: queued, not delivered');
});

test('disabled bridge and missing token never send; events stay queued when enabled', async (t) => {
  const { dir, dbPath } = makeTempDb();
  const stub = await startStubController();
  t.after(async () => { await stub.close(); });
  const store = new Store(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const logger = captureLogger();

  const disabled = await emitAssessmentEvent({
    store, config: bridgeConfig(stub.baseUrl, false), logger, job: sampleJob(), jdHash: 'sha256:x',
    pipelineAssessment: { verdict: 'APPLY', reasons: [], metrics: {} }, assessmentStatus: 'completed', artifact: {},
  });
  assert.equal(disabled.emitted, false);
  assert.equal(disabled.reason, 'disabled');
  assert.equal(stub.received.length, 0);

  const saved = process.env.TEST_CTRL_TOKEN;
  delete process.env.TEST_CTRL_TOKEN;
  try {
    const noToken = await emitAssessmentEvent({
      store, config: bridgeConfig(stub.baseUrl, true), logger, job: sampleJob(), jdHash: 'sha256:x',
      pipelineAssessment: { verdict: 'APPLY', reasons: [], metrics: {} }, assessmentStatus: 'completed', artifact: {},
    });
    assert.equal(noToken.emitted, true, 'event queued durably even without token');
    assert.equal(stub.received.length, 0, 'nothing sent without token');
    const raw = store.db.prepare('SELECT * FROM controller_outbox WHERE event_id = ?').get(noToken.eventId);
    assert.equal(raw.delivered_at, null);
    assert.equal(Number(raw.attempts), 0);
  } finally {
    process.env.TEST_CTRL_TOKEN = saved;
  }
});
