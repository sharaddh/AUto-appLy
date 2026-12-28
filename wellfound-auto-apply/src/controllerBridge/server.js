import http from 'node:http';
import { timingSafeEqual, randomUUID, createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import { sha256Text } from '../integrations/resumePipeline.js';
import { emitControllerEvent } from './emit.js';

const field = z.string().trim().min(1).max(512);
const approval = z.object({
  applicationId: field, reviewId: z.uuid(), approvedBy: field, approvedAt: z.iso.datetime(),
  approvalMessageId: field, idempotencyKey: field
});
const answer = z.object({
  questionId: field, answer: z.string().trim().min(1).max(16000), factType: field.nullable(),
  confirmedBy: field, confirmedAt: z.iso.datetime(), provenance: field
});
const blocked = reason => ({ status: 'blocked', reason });

export function snapshot(store, id) {
  const job = store.getJobById(id);
  const app = store.getApplicationByJobId(id);
  if (!job || !app) return null;
  const art = store.getLatestResumeArtifactByJobId(id);
  const a = JSON.parse(app.answers_json || '{}');
  const review = store.db.prepare('SELECT * FROM controller_reviews WHERE job_id=? AND prepared_at=? ORDER BY rowid DESC LIMIT 1').get(id, app.prepared_at);
  const blockers = [...(a.report?.blockers || [])];
  const hash = sha256Text(String(job.description || '').trim());
  if (!review || review.result || review.expires <= Date.now() || review.heartbeat < Date.now() - 5000) blockers.push('No active browser review');
  if (!job.description?.trim() || hash !== a.jdHash || hash !== art?.jd_hash) blockers.push('Stale JD');
  if (app.status !== 'prepared' || app.submitted_at || !a.report?.canSubmit || a.report.unknownRequired?.length) blockers.push('Form not ready');
  if (!art || art.id !== a.artifactId || art.fit_verdict !== 'APPLY' || !['live', 'ollama'].includes(art.pipeline_mode) ||
      art.selected_resume_path !== app.resume_path || a.resumeVerification !== 'verified') blockers.push('Live APPLY artifact required');
  return {
    applicationId: String(id), jobId: String(id), reviewId: review?.id, company: job.company_name,
    role: job.title, jobUrl: job.url, fitVerdict: art?.fit_verdict, jdHash: hash, preparedJdHash: a.jdHash,
    resume: { name: basename(app.resume_path || ''), verification: a.resumeVerification, source: art?.source_type },
    coverLetter: { present: !!app.cover_letter }, blockers, applicationStatus: app.status,
    submittedAt: app.submitted_at, preparedAt: app.prepared_at, sessionValid: null
  };
}

// Only the process holding the prepared browser page may perform a click.
export async function reviewApplication({ store, config, job, page, prepared, logger, submit }) {
  const id = randomUUID();
  const db = store.db;
  const expires = Date.now() + 300000;
  db.prepare('INSERT INTO controller_reviews(id,job_id,prepared_at,expires,heartbeat) VALUES(?,?,?,?,?)')
    .run(id, job.id, prepared.application.prepared_at, expires, Date.now());
  const active = () => snapshot(store, job.id);
  const initial = active();
  const url = page.url();
  // Compare in memory only. Form values and files must never enter the event payload.
  const fingerprint = async () => {
    const values = await page.locator('input:not([type=hidden]), textarea, select, [contenteditable=true]')
      .evaluateAll(fields => fields.map(el => [
        el.name, el.type, el.value, el.checked, el.isContentEditable ? el.innerText : null,
        Array.from(el.files || [], file => [file.name, file.size, file.lastModified])
      ]));
    return createHash('sha256').update(readFileSync(prepared.application.resume_path))
      .update(JSON.stringify(values)).digest('hex');
  };
  let outcome = blocked('Review closed or expired');
  try {
    if (initial.blockers.length || !config.application.autoSubmit || config.application.mode !== 'assisted' ||
        !config.controllerBridge.enabled || !process.env[config.controllerBridge.tokenEnv] ||
        !/^https:\/\/(www\.)?wellfound\.com\/jobs\//.test(url) || url !== job.url) return { status: 'blocked' };
    const digest = await fingerprint();
    const beat = db.prepare('UPDATE controller_reviews SET heartbeat=? WHERE id=? RETURNING approval');
    await emitControllerEvent({ store, config, logger, eventType: 'application.approval_required', data: initial, flush: false });
    while (!page.isClosed() && Date.now() < expires && page.url() === url) {
      if (beat.get(Date.now(), id).approval) {
        const valid = async () => {
          const current = active();
          return current?.reviewId === id && !current.blockers.length && current.jobUrl === url &&
            current.preparedAt === initial.preparedAt && current.jdHash === initial.jdHash &&
            !page.isClosed() && page.url() === url && await fingerprint() === digest &&
            store.countSubmittedToday() < config.dailyApplicationLimit;
        };
        if (!(await valid())) break;
        outcome = { status: 'failed', reason: 'Unknown result. Check Wellfound before retrying.' };
        const result = await submit(valid);
        if (result.status === 'submitted') outcome = { status: 'submitted', submittedAt: result.application.submitted_at };
        else if (!result.application?.confirmed_by_human) outcome = blocked('Final browser checks failed');
        return result;
      }
      await wait(200);
    }
    return { status: 'blocked' };
  } finally {
    if (outcome.status === 'blocked') {
      db.prepare("UPDATE applications SET status='skipped', error=? WHERE job_id=? AND status='prepared' AND prepared_at=?")
        .run(outcome.reason, job.id, prepared.application.prepared_at);
    }
    db.prepare('UPDATE controller_reviews SET result=? WHERE id=?').run(JSON.stringify(outcome), id);
  }
}

async function accept(store, id, body) {
  const db = store.db;
  const get = db.prepare('SELECT * FROM controller_reviews WHERE id=? AND job_id=?');
  const row = get.get(body.reviewId, id);
  if (!row || body.applicationId !== String(id)) return blocked('Review mismatch');
  if (row.request_key === body.idempotencyKey && row.result) return JSON.parse(row.result);
  const current = snapshot(store, id);
  const age = Date.now() - Date.parse(body.approvedAt);
  if (current?.reviewId !== row.id || current.blockers.length || age < -5000 || age > 30000 ||
      Date.parse(body.approvedAt) < Date.parse(row.prepared_at)) return blocked('Inactive or stale approval');
  const claim = db.prepare('UPDATE OR IGNORE controller_reviews SET request_key=?, message_id=?, approval=? WHERE id=? AND approval IS NULL AND result IS NULL');
  if (!claim.run(body.idempotencyKey, body.approvalMessageId, JSON.stringify(body), row.id).changes) return blocked('Duplicate approval');
  for (let i = 0; i < 200; i++) {
    await wait(100);
    const result = get.get(row.id, id)?.result;
    if (result) return JSON.parse(result);
  }
  return { status: 'failed', reason: 'Result unknown. Check Wellfound before retrying.' };
}

export async function startBridge({ config, store }) {
  const { tokenEnv, port = 3143 } = config.controllerBridge;
  const key = process.env[tokenEnv];
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      const auth = Buffer.from(req.headers.authorization || '');
      const expected = Buffer.from('Bearer ' + key);
      if (!key || auth.length !== expected.length || !timingSafeEqual(auth, expected)) return send(401, {});
      if (req.method === 'GET' && req.url === '/api/v1/status') return send(200, { ok: true, counts: store.getStats() });
      const match = req.url.match(/^\/api\/v1\/applications\/([1-9]\d{0,14})(\/submit)?$/);
      if (req.method === 'GET' && match && !match[2]) {
        const application = snapshot(store, Number(match[1]));
        return send(application ? 200 : 404, { application });
      }
      const saveAnswer = req.url === '/api/v1/candidate-answers';
      if (req.method !== 'POST' || (!match?.[2] && !saveAnswer)) return send(404, {});
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return send(415, {});
      let raw = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        raw += part;
        if (Buffer.byteLength(raw) > 65536) return send(413, {});
      }
      const body = (saveAnswer ? answer : approval).parse(JSON.parse(raw));
      if (saveAnswer) {
        store.db.prepare('INSERT OR IGNORE INTO controller_answers VALUES(?,?)').run(body.questionId, JSON.stringify(body));
        const saved = store.db.prepare('SELECT payload FROM controller_answers WHERE question_id=?').get(body.questionId);
        const ok = saved.payload === JSON.stringify(body);
        return send(ok ? 200 : 409, { ok });
      }
      return send(200, await accept(store, Number(match[1]), body));
    } catch (err) {
      send(err instanceof SyntaxError || err instanceof z.ZodError ? 400 : 500, { ok: false });
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return server;
}
