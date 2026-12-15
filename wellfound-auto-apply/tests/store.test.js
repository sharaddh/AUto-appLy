import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/db/store.js';

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfbot-'));
  return { dir, dbPath: path.join(dir, 'test.sqlite') };
}

test('upsertJob dedupes by job key and preserves discovered record', () => {
  const { dbPath } = makeTempDb();
  const store = new Store(dbPath);
  try {
    const job = {
      jobKey: 'wellfound:123-test',
      url: 'https://wellfound.com/jobs/123-test',
      company: 'Acme',
      title: 'Frontend Intern',
      location: 'Remote',
      description: 'Short'
    };
    const first = store.upsertJob(job);
    const second = store.upsertJob({ ...job, description: 'Longer description that should be kept', location: 'Remote - India' });
    assert.equal(first.id, second.id);
    assert.equal(second.company_name, 'Acme');
    assert.equal(second.location, 'Remote - India');
    assert.match(second.description, /Longer description/);

    const jobs = store.listJobs({ limit: 10 });
    assert.equal(jobs.length, 1);
  } finally {
    store.close();
  }
});

test('upsertJob derives company from title when explicit company is missing', () => {
  const { dbPath } = makeTempDb();
  const store = new Store(dbPath);
  try {
    const job = store.upsertJob({
      jobKey: 'wellfound:co-title',
      url: 'https://wellfound.com/jobs/5302717-software-engineer-intern',
      company: null,
      title: 'Software Engineer Intern at SalesDuo',
      description: 'JD'
    });
    assert.equal(job.company_name, 'SalesDuo');

    const explicit = store.upsertJob({
      jobKey: 'wellfound:co-explicit',
      url: 'https://wellfound.com/jobs/1-explicit',
      company: 'ExplicitCo',
      title: 'Engineer at TitleCo',
      description: 'JD'
    });
    assert.equal(explicit.company_name, 'ExplicitCo');

    const uncertain = store.upsertJob({
      jobKey: 'wellfound:co-uncertain',
      url: 'https://wellfound.com/jobs/2-uncertain',
      company: null,
      title: 'Software Engineer (3D AI)',
      description: 'JD'
    });
    assert.equal(uncertain.company_name, null);
  } finally {
    store.close();
  }
});

test('legacy null-company rows are backfilled from title on DB open', () => {
  const { dbPath } = makeTempDb();
  const store1 = new Store(dbPath);
  const job = store1.upsertJob({
    jobKey: 'wellfound:co-legacy',
    url: 'https://wellfound.com/jobs/3-legacy',
    company: 'LegacyCo',
    title: 'Frontend Developer at ABC',
    description: 'JD'
  });
  // Simulate a pre-fix row: company_name null despite title-embedded company.
  store1.db.prepare('UPDATE jobs SET company_name = NULL WHERE id = ?').run(job.id);
  assert.equal(store1.getJobById(job.id).company_name, null);
  store1.close();

  const store2 = new Store(dbPath);
  try {
    assert.equal(store2.getJobById(job.id).company_name, 'ABC');
  } finally {
    store2.close();
  }
});

test('application records are unique per job and status updates persist', () => {
  const { dbPath } = makeTempDb();
  const store = new Store(dbPath);
  try {
    const job = store.upsertJob({
      jobKey: 'wellfound:999-test',
      url: 'https://wellfound.com/jobs/999-test',
      company: 'Beta',
      title: 'Backend Intern'
    });

    const created = store.upsertApplication({
      jobId: job.id,
      status: 'prepared',
      mode: 'assisted',
      coverLetter: 'hello',
      answers: { a: 1 },
      resumePath: 'C:/resume.pdf',
      confirmationRequired: true,
      confirmedByHuman: false,
      preparedAt: new Date().toISOString()
    });
    assert.equal(created.status, 'prepared');

    const updated = store.upsertApplication({
      jobId: job.id,
      status: 'submitted',
      submittedAt: new Date().toISOString(),
      confirmedByHuman: true
    });
    assert.equal(updated.status, 'submitted');
    assert.equal(updated.confirmed_by_human, 1);

    // No duplicate application rows
    const rows = store.db.prepare('SELECT COUNT(*) AS c FROM applications WHERE job_id = ?').get(job.id);
    assert.equal(rows.c, 1);
  } finally {
    store.close();
  }
});

test('countSubmittedToday and stats reflect submissions', () => {
  const { dbPath } = makeTempDb();
  const store = new Store(dbPath);
  try {
    const job = store.upsertJob({ jobKey: 'wellfound:1', url: 'https://wellfound.com/jobs/1', company: 'A', title: 'T' });
    store.upsertApplication({ jobId: job.id, status: 'submitted', submittedAt: new Date().toISOString(), confirmationRequired: true, confirmedByHuman: true });
    const stats = store.getStats();
    assert.equal(stats.submitted, 1);
    assert.equal(stats.submitted_today, 1);
    assert.equal(store.countSubmittedToday(), 1);
  } finally {
    store.close();
  }
});

test('repeated discovery upserts do not create duplicate jobs (idempotent rerun)', () => {
  const { dbPath } = makeTempDb();
  const store = new Store(dbPath);
  try {
    const payload = {
      jobKey: 'wellfound:555-repeat',
      url: 'https://wellfound.com/jobs/555-repeat',
      company: 'RepeatCo',
      title: 'Frontend Intern',
      location: 'Remote',
      description: 'First pass'
    };
    const a = store.upsertJob(payload);
    const b = store.upsertJob({ ...payload, description: 'Second pass longer description' });
    const c = store.upsertJob({ ...payload, title: 'Frontend Intern (Updated)' });
    assert.equal(a.id, b.id);
    assert.equal(b.id, c.id);
    const count = store.db.prepare('SELECT COUNT(*) AS c FROM jobs WHERE job_key = ?').get(payload.jobKey).c;
    assert.equal(count, 1);
    const final = store.getJobByKey(payload.jobKey);
    assert.equal(final.title, 'Frontend Intern (Updated)');
    assert.match(final.description, /Second pass longer description/);
  } finally {
    store.close();
  }
});
