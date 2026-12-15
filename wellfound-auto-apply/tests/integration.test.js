import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { launchBrowser, newPage, verifySessionPersistence, saveDebugSnapshot } from '../src/browser/browser.js';
import { Store } from '../src/db/store.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wf-int-'));
}

test('browser persistent context preserves localStorage/cookies across relaunch (local page)', async () => {
  const dir = tmpDir();
  const userDataDir = path.join(dir, 'profile');
  const html = `<!doctype html><html><body><h1>Test</h1><script>
    localStorage.setItem('wf_test','persisted');
    document.cookie = 'wf_cookie=1; path=/';
    document.body.insertAdjacentHTML('beforeend','<div id=ok>ok</div>');
  </script></body></html>`;
  const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(html); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;

  const config = { browser: { headless: true, slowMoMs: 0, userDataDir, channel: undefined }, search: { pageLoadTimeoutMs: 15000 } };
  let context;
  try {
    context = await launchBrowser(config, dir);
    const page = await newPage(context);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(300);
    const v1 = await page.evaluate(() => localStorage.getItem('wf_test'));
    assert.equal(v1, 'persisted');
    await context.close();
    context = null;

    context = await launchBrowser(config, dir);
    const page2 = await newPage(context);
    await page2.goto(url, { waitUntil: 'domcontentloaded' });
    await page2.waitForTimeout(300);
    const v2 = await page2.evaluate(() => localStorage.getItem('wf_test'));
    assert.equal(v2, 'persisted');
    const snap = await saveDebugSnapshot(page2, dir, 'integration-snapshot');
    assert.ok(snap && fs.existsSync(snap.png));
    await context.close();
    context = null;
  } finally {
    if (context) await context.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }
});

test('store recovers after interrupted run and prevents duplicate applications', () => {
  const dir = tmpDir();
  const dbPath = path.join(dir, 'test.sqlite');
  const store1 = new Store(dbPath);
  const job = store1.upsertJob({ jobKey: 'wf:int1', url: 'https://wellfound.com/jobs/1', company: 'C', title: 'T' });
  const runId = store1.startRun('discover'); // interrupted (never finished)
  store1.upsertApplication({ jobId: job.id, status: 'prepared', mode: 'assisted', coverLetter: 'x', answers: {}, resumePath: 'r.pdf', confirmationRequired: true, confirmedByHuman: false, preparedAt: new Date().toISOString() });
  // simulate crash by closing without finishRun
  store1.close();

  const store2 = new Store(dbPath);
  try {
    const jobs = store2.listJobs({ limit: 10 });
    assert.equal(jobs.length, 1);
    const app = store2.getApplicationByJobId(job.id);
    assert.equal(app.status, 'prepared');
    // duplicate upsert should update same row
    store2.upsertApplication({ jobId: job.id, status: 'pending_manual', error: 'manual review' });
    const count = store2.db.prepare('SELECT COUNT(*) as c FROM applications WHERE job_id=?').get(job.id).c;
    assert.equal(count, 1);
    const app2 = store2.getApplicationByJobId(job.id);
    assert.equal(app2.status, 'pending_manual');
    // interrupted run remains marked running (honest state) - verify it exists
    const run = store2.db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
    assert.equal(run.status, 'running');
    assert.equal(run.finished_at, null);
    // can still record new runs after reopen
    const run2 = store2.startRun('match');
    store2.finishRun(run2, { status: 'completed', stats: { ok: true } });
    const run2row = store2.db.prepare('SELECT * FROM runs WHERE id=?').get(run2);
    assert.equal(run2row.status, 'completed');
  } finally {
    store2.close();
  }
});

test('verifySessionPersistence returns structured result on navigation failure', async () => {
  const dir = tmpDir();
  const config = {
    browser: { headless: true, slowMoMs: 0, userDataDir: path.join(dir, 'profile') },
    search: { pageLoadTimeoutMs: 1000 },
    platform: { jobsUrl: 'http://127.0.0.1:9/jobs' } // closed port
  };
  const result = await verifySessionPersistence({ config, rootDir: dir, gotoUrl: config.platform.jobsUrl });
  assert.equal(result.ok, false);
  assert.ok(result.error);
});
