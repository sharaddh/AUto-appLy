import { describe, expect, it } from 'vitest';
import {
  BridgeNotConfiguredError,
  DashboardWellfoundAdapter,
  HttpWellfoundAdapter,
  type FetchFn,
} from '../src/adapters/wellfound.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Fixtures shaped exactly like D:\wellfound-auto-apply dashboard responses (audited src/dashboard/server.js). */
const dashboardApps = {
  ok: true,
  applications: [
    {
      id: 901,
      job_id: 61,
      status: 'pending_manual',
      company_name: 'SalesDuo',
      title: 'Software Engineer Intern',
      url: 'https://wellfound.com/jobs/5302717-software-engineer-intern',
      answers_json: JSON.stringify({ jdHash: 'sha256:prepared', report: { blockers: [] } }),
      submitted_at: null,
      prepared_at: '2026-12-11T10:00:00.000Z',
      artifact_fit_verdict: 'APPLY',
      artifact_jd_hash: 'sha256:prepared',
      artifact_source_type: 'generated',
      artifact_selected_resume_path: 'D:/apply/out/resume.pdf',
      artifact_selected_resume_name: 'resume.pdf',
      artifact_cover_letter_path: 'D:/apply/out/cover_letter.docx',
      artifact_status: 'generated',
    },
    {
      id: 902,
      job_id: 62,
      status: 'blocked',
      company_name: 'SkipCo',
      title: 'Role',
      url: 'https://example.com/62',
      answers_json: JSON.stringify({ report: { blockers: ['SF megacorp only'] } }),
      artifact_fit_verdict: 'SKIP',
      artifact_jd_hash: 'sha256:prepared',
      artifact_source_type: 'generated',
      artifact_selected_resume_path: null,
      artifact_selected_resume_name: null,
      artifact_cover_letter_path: null,
      artifact_status: 'skipped_by_fit',
    },
  ],
};
const dashboardJobs = {
  ok: true,
  jobs: [
    { id: 61, current_jd_hash: 'sha256:prepared' },
    { id: 62, current_jd_hash: 'sha256:changed' },
  ],
};

const dashboardFetch: FetchFn = async (input) => {
  const url = String(input);
  if (url.includes('/api/applications')) return jsonResponse(dashboardApps);
  if (url.includes('/api/jobs')) return jsonResponse(dashboardJobs);
  if (url.includes('/api/stats')) return jsonResponse({ ok: true, stats: {} });
  return jsonResponse({}, 404);
};

describe('DashboardWellfoundAdapter (read-only, existing Wellfound API)', () => {
  const adapter = new DashboardWellfoundAdapter('http://127.0.0.1:3141', dashboardFetch);

  it('maps a pending_manual APPLY application (job_id is the controller id)', async () => {
    const snap = await adapter.getApplication('61');
    expect(snap).toMatchObject({
      applicationId: '61',
      jobId: '61',
      company: 'SalesDuo',
      fitVerdict: 'APPLY',
      jdHash: 'sha256:prepared',
      preparedJdHash: 'sha256:prepared',
      applicationStatus: 'pending_manual',
      sessionValid: null,
    });
    expect(snap!.resume).toMatchObject({ name: 'resume.pdf', source: 'generated', verification: 'verified' });
    expect(snap!.blockers).toEqual([]);
  });

  it('also accepts applications.id and maps SKIP/blocked rows', async () => {
    const byPk = await adapter.getApplication('901');
    expect(byPk?.applicationId).toBe('61');
    const skip = await adapter.getApplication('62');
    expect(skip?.fitVerdict).toBe('SKIP');
    expect(skip?.applicationStatus).toBe('blocked');
    expect(skip?.resume?.verification).toBe('unknown');
    expect(skip?.jdHash).toBe('sha256:changed'); // stale vs prepared -> gates block
  });

  it('returns null for unknown ids and fails closed on submit (no bridge)', async () => {
    expect(await adapter.getApplication('999')).toBeNull();
    await expect(
      adapter.submitApproval({
        applicationId: '61',
        approvedBy: '+919876543210',
        approvedAt: new Date().toISOString(),
        approvalMessageId: 'm1',
        idempotencyKey: 'k1',
      }),
    ).rejects.toBeInstanceOf(BridgeNotConfiguredError);
    await expect(adapter.ping()).resolves.toBe(true);
  });
});

describe('HttpWellfoundAdapter (bridge contract)', () => {
  it('reads, submits with auth + idempotency key, and maps 404s', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn: FetchFn = async (input, init) => {
      calls.push({ url: String(input), init });
      const url = String(input);
      if (url.endsWith('/api/v1/applications/61') && (init?.method ?? 'GET') === 'GET') {
        return jsonResponse({
          applicationId: '61',
          jobId: '61',
          company: 'SalesDuo',
          role: 'Intern',
          fitVerdict: 'APPLY',
          jdHash: 'sha256:a',
          preparedJdHash: 'sha256:a',
          resume: { name: 'resume.pdf', source: 'generated', verification: 'verified' },
          coverLetter: { present: true },
          blockers: [],
          applicationStatus: 'pending_manual',
        });
      }
      if (url.endsWith('/api/v1/applications/61/submit')) {
        return jsonResponse({ status: 'submitted', submittedAt: '2026-12-11T11:00:00.000Z' });
      }
      if (url.endsWith('/api/v1/applications/nope/submit')) return jsonResponse({}, 404);
      if (url.endsWith('/api/v1/candidate-answers')) return jsonResponse({ ok: true });
      return jsonResponse({}, 404);
    };
    const adapter = new HttpWellfoundAdapter('http://127.0.0.1:9999', 'bridge-secret', fetchFn);

    const snap = await adapter.getApplication('61');
    expect(snap?.company).toBe('SalesDuo');
    expect(calls[0]!.init?.headers).toMatchObject({ Authorization: 'Bearer bridge-secret' });

    const result = await adapter.submitApproval({
      applicationId: '61',
      approvedBy: '+919876543210',
      approvedAt: '2026-12-11T11:00:00.000Z',
      approvalMessageId: 'msg-1',
      idempotencyKey: 'approval-61-7',
    });
    expect(result.status).toBe('submitted');
    const submitCall = calls.find((c) => c.url.includes('/submit'))!;
    const body = JSON.parse(String(submitCall.init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ applicationId: '61', approvalMessageId: 'msg-1', idempotencyKey: 'approval-61-7' });

    await expect(
      adapter.submitApproval({
        applicationId: 'nope',
        approvedBy: '+919876543210',
        approvedAt: '2026-12-11T11:00:00.000Z',
        approvalMessageId: 'msg-2',
        idempotencyKey: 'k',
      }),
    ).rejects.toBeInstanceOf(BridgeNotConfiguredError);
    expect(await adapter.getApplication('nope')).toBeNull();

    await adapter.sendCandidateAnswer({
      questionId: 'q1',
      answer: 'A',
      factType: 'knowledge',
      confirmedBy: '+919876543210',
      confirmedAt: '2026-12-11T11:00:00.000Z',
      provenance: 'whatsapp:msg-3',
    });
  });
});
