import test from 'node:test';
import assert from 'node:assert/strict';
import { startDashboard } from '../src/dashboard/server.js';

function createMockStore() {
  return {
    getStats() {
      return { total_jobs: 2, matching_jobs: 1, submitted: 0, pending: 1, rejected: 1, failed: 0, submitted_today: 0, today: '2026-12-11' };
    },
    listJobs() {
      return [{ id: 1, title: 'Frontend Intern', company_name: 'Acme', url: 'https://wellfound.com/jobs/1', tags_json: '["React"]', reasons_json: '["ok"]', breakdown_json: '{"total":80}' }];
    },
    listApplications() {
      return [{ id: 1, job_id: 1, status: 'pending_manual', answers_json: '{"a":1}', title: 'Frontend Intern', company_name: 'Acme' }];
    },
    listRecentEvents() {
      return [{ id: 1, event_type: 'discovered', message: 'Found job', meta_json: '{"url":"x"}', created_at: '2026-12-11T00:00:00Z' }];
    }
  };
}

test('dashboard starts, serves API requests, and shuts down cleanly', async () => {
  const store = createMockStore();
  const config = { dashboard: { port: 0 }, llm: { apiKeyEnv: 'OPENAI_API_KEY' } };
  const dashboard = await startDashboard({ store, config, rootDir: process.cwd(), logger: { info() {}, error() {}, warn() {} } });

  try {
    const base = dashboard.url;
    const statsRes = await fetch(`${base}/api/stats`);
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();
    assert.equal(stats.ok, true);
    assert.equal(stats.stats.total_jobs, 2);

    const jobsRes = await fetch(`${base}/api/jobs?limit=10`);
    const jobs = await jobsRes.json();
    assert.equal(jobs.jobs[0].title, 'Frontend Intern');
    assert.deepEqual(jobs.jobs[0].tags, ['React']);

    const appsRes = await fetch(`${base}/api/applications`);
    const apps = await appsRes.json();
    assert.equal(apps.applications[0].status, 'pending_manual');

    const eventsRes = await fetch(`${base}/api/events`);
    const events = await eventsRes.json();
    assert.equal(events.events[0].event_type, 'discovered');

    const cfgRes = await fetch(`${base}/api/config`);
    const cfg = await cfgRes.json();
    assert.equal(cfg.config.llm.apiKeyEnv, 'OPENAI_API_KEY');

    const badRes = await fetch(`${base}/api/stats`, { method: 'POST' });
    assert.equal(badRes.status, 405);
  } finally {
    await dashboard.close();
  }

  // Second close should be safe/no-op.
  await dashboard.close();
});
