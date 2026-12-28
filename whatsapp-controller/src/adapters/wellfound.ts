import { z } from 'zod';
import {
  ApplicationSnapshotSchema,
  SubmitResultSchema,
  type ApplicationSnapshot,
  type SubmitRequest,
  type SubmitResult,
} from '../domain/schemas.js';
import type { FetchFn } from './waha.js';

export type CandidateAnswerDelivery = {
  questionId: string;
  answer: string;
  factType: string | null;
  confirmedBy: string;
  confirmedAt: string;
  provenance: string;
};

export interface WellfoundAdapter {
  readonly mode: string;
  /** Current authoritive snapshot, or null when Wellfound has no such application. */
  getApplication(applicationId: string): Promise<ApplicationSnapshot | null>;
  /** Ask Wellfound to submit exactly one previously approved application. Must revalidate gates. */
  submitApproval(req: SubmitRequest): Promise<SubmitResult>;
  /** Deliver a stored candidate answer (best-effort; controller keeps provenance regardless). */
  sendCandidateAnswer(ans: CandidateAnswerDelivery): Promise<void>;
  /** Lightweight reachability probe for RESUME health checks. */
  ping(): Promise<boolean>;
}

export class BridgeNotConfiguredError extends Error {
  constructor(message = 'Wellfound submit bridge is not configured (see docs/WELLFOUND_BRIDGE.md). Submission blocked; nothing was submitted.') {
    super(message);
    this.name = 'BridgeNotConfiguredError';
  }
}

/** In-memory synthetic adapter for tests/offline demo. NEVER submits real applications. */
export class StubWellfoundAdapter implements WellfoundAdapter {
  readonly mode = 'stub';
  readonly applications = new Map<string, ApplicationSnapshot>();
  readonly submitCalls: SubmitRequest[] = [];
  readonly answerCalls: CandidateAnswerDelivery[] = [];
  /** Test hook: force the next submit(s) to return this result/throw. */
  submitBehavior: ((req: SubmitRequest) => SubmitResult | Promise<SubmitResult>) | null = null;
  reachable = true;

  seed(snap: ApplicationSnapshot): void {
    this.applications.set(snap.applicationId, snap);
    if (snap.jobId) this.applications.set(snap.jobId, snap);
  }

  async getApplication(applicationId: string): Promise<ApplicationSnapshot | null> {
    if (!this.reachable) throw new Error('Stub Wellfound is unreachable (configured)');
    const found = this.applications.get(applicationId);
    return found ? structuredClone(found) : null;
  }

  async submitApproval(req: SubmitRequest): Promise<SubmitResult> {
    this.submitCalls.push(structuredClone(req));
    if (this.submitBehavior) return this.submitBehavior(req);
    const snap = this.applications.get(req.applicationId);
    if (snap) {
      snap.applicationStatus = 'submitted';
      snap.submittedAt = new Date().toISOString();
    }
    return { status: 'submitted', submittedAt: new Date().toISOString() };
  }

  async sendCandidateAnswer(ans: CandidateAnswerDelivery): Promise<void> {
    this.answerCalls.push(structuredClone(ans));
  }

  async ping(): Promise<boolean> {
    return this.reachable;
  }
}

/**
 * Versioned bridge adapter (target contract in docs/WELLFOUND_BRIDGE.md):
 *   GET  {base}/api/v1/applications/{id}
 *   POST {base}/api/v1/applications/{id}/submit
 *   POST {base}/api/v1/candidate-answers
 * Auth: Authorization: Bearer <WELLFOUND_API_KEY>
 */
export class HttpWellfoundAdapter implements WellfoundAdapter {
  readonly mode = 'http';
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private fetchFn: FetchFn = fetch,
    private timeoutMs = 10_000,
  ) {}

  private async request(pathname: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timeout = pathname.endsWith('/submit') ? Math.max(25000, this.timeoutMs) : this.timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      return await this.fetchFn(`${this.baseUrl}${pathname}`, {
        ...init,
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          ...(init.headers as Record<string, string> | undefined),
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async getApplication(applicationId: string): Promise<ApplicationSnapshot | null> {
    const res = await this.request(`/api/v1/applications/${encodeURIComponent(applicationId)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Wellfound bridge read failed: HTTP ${res.status}`);
    const json = (await res.json()) as { application?: unknown };
    const raw = json.application ?? json;
    return ApplicationSnapshotSchema.parse(raw);
  }

  async submitApproval(req: SubmitRequest): Promise<SubmitResult> {
    const res = await this.request(`/api/v1/applications/${encodeURIComponent(req.applicationId)}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    if (res.status === 404) throw new BridgeNotConfiguredError();
    if (!res.ok) throw new Error(`Wellfound bridge submit failed: HTTP ${res.status}`);
    return SubmitResultSchema.parse(await res.json());
  }

  async sendCandidateAnswer(ans: CandidateAnswerDelivery): Promise<void> {
    const res = await this.request('/api/v1/candidate-answers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ans),
    });
    if (!res.ok) throw new Error(`Wellfound bridge answer delivery failed: HTTP ${res.status}`);
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.request('/api/v1/status');
      return res.ok;
    } catch {
      return false;
    }
  }
}

const DashboardApplicationRow = z
  .object({
    id: z.number().nullish(),
    job_id: z.number().nullish(),
    status: z.string().nullish(),
    company_name: z.string().nullish(),
    title: z.string().nullish(),
    url: z.string().nullish(),
    submitted_at: z.string().nullish(),
    prepared_at: z.string().nullish(),
    created_at: z.string().nullish(),
    updated_at: z.string().nullish(),
    answers: z.unknown().nullish(),
    answers_json: z.string().nullish(),
    artifact_fit_verdict: z.string().nullish(),
    artifact_jd_hash: z.string().nullish(),
    artifact_source_type: z.string().nullish(),
    artifact_selected_resume_path: z.string().nullish(),
    artifact_selected_resume_name: z.string().nullish(),
    artifact_cover_letter_path: z.string().nullish(),
    artifact_status: z.string().nullish(),
  })
  .passthrough();

const DashboardJobRow = z
  .object({ id: z.number().nullish(), current_jd_hash: z.string().nullish() })
  .passthrough();

function parseAnswers(row: z.infer<typeof DashboardApplicationRow>): {
  blockers: string[];
  jdHash: string | null;
} {
  let answers: Record<string, unknown> = {};
  if (row.answers && typeof row.answers === 'object') answers = row.answers as Record<string, unknown>;
  else if (row.answers_json) {
    try {
      answers = JSON.parse(row.answers_json) as Record<string, unknown>;
    } catch {
      answers = {};
    }
  }
  const report = (answers['report'] ?? {}) as Record<string, unknown>;
  const blockersRaw = report['blockers'];
  const blockers = Array.isArray(blockersRaw)
    ? blockersRaw.filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
    : [];
  // Note: Wellfound's application `error` column also carries non-critical
  // pending_manual notes (cover-letter fallback, STRETCH warnings), so it must
  // NOT be treated as critical blockers — those live in answers.report.blockers.
  // Blocked/failed applications are already excluded by the status gate.
  return {
    blockers,
    jdHash: typeof answers['jdHash'] === 'string' ? answers['jdHash'] : null,
  };
}

/**
 * Read-only adapter over Wellfound's existing localhost dashboard API
 * (GET /api/applications, GET /api/jobs — port 3141 by default).
 * Submission/answer delivery require the bridge (fail closed, honestly).
 * Mapping is documented in AUDIT_REPORT.md §3–4.
 */
export class DashboardWellfoundAdapter implements WellfoundAdapter {
  readonly mode = 'dashboard';
  constructor(
    private baseUrl: string,
    private fetchFn: FetchFn = fetch,
    private timeoutMs = 10_000,
  ) {}

  private async getJson(pathname: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(`${this.baseUrl}${pathname}`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`Wellfound dashboard read failed: HTTP ${res.status} (${pathname})`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async getApplication(applicationId: string): Promise<ApplicationSnapshot | null> {
    const [appsJson, jobsJson] = await Promise.all([
      this.getJson('/api/applications?limit=500'),
      this.getJson('/api/jobs?limit=500').catch(() => null),
    ]);
    const appsRaw = z.object({ applications: z.array(DashboardApplicationRow) }).parse(appsJson).applications;
    const row =
      appsRaw.find((r) => String(r.job_id) === applicationId) ?? appsRaw.find((r) => String(r.id) === applicationId);
    if (!row || row.job_id == null) return null;

    const jobId = String(row.job_id);
    let currentJdHash: string | null = null;
    if (jobsJson) {
      const jobs = z.object({ jobs: z.array(DashboardJobRow) }).safeParse(jobsJson);
      if (jobs.success) {
        currentJdHash = jobs.data.jobs.find((j) => String(j.id) === jobId)?.current_jd_hash ?? null;
      }
    }
    const { blockers, jdHash: preparedHashFromAnswers } = parseAnswers(row);
    const verdictRaw = (row.artifact_fit_verdict ?? '').toUpperCase();
    const verdict =
      verdictRaw === 'APPLY' || verdictRaw === 'STRETCH' || verdictRaw === 'SKIP' ? verdictRaw : null;

    // Wellfound's own usability gate (_isArtifactUsableForJob) requires an existing
    // PDF/DOCX selected resume + manifest + report. The dashboard exposes the selected
    // path/status; treat a present selected resume with a generated/reused artifact
    // status as verified, everything else unknown (fail closed).
    const resumePresent = !!(row.artifact_selected_resume_path || row.artifact_selected_resume_name);
    const resumeVerified = resumePresent && (row.artifact_status === 'generated' || row.artifact_status === 'reused');

    return {
      applicationId: jobId,
      jobId,
      company: row.company_name ?? null,
      role: row.title ?? null,
      jobUrl: row.url ?? null,
      fitVerdict: verdict,
      jdHash: currentJdHash,
      preparedJdHash: row.artifact_jd_hash ?? preparedHashFromAnswers,
      resume: {
        name: row.artifact_selected_resume_name ?? (row.artifact_selected_resume_path ? basename(row.artifact_selected_resume_path) : null),
        path: row.artifact_selected_resume_path ?? null,
        source: row.artifact_source_type ?? null,
        verification: resumeVerified ? 'verified' : 'unknown',
      },
      coverLetter: {
        present: !!row.artifact_cover_letter_path,
        name: row.artifact_cover_letter_path ? basename(row.artifact_cover_letter_path) : null,
      },
      blockers,
      applicationStatus: row.status ?? null,
      submittedAt: row.submitted_at ?? null,
      preparedAt: row.prepared_at ?? null,
      // The dashboard cannot observe the Playwright browser session.
      sessionValid: null,
    };
  }

  async submitApproval(_req: SubmitRequest): Promise<SubmitResult> {
    throw new BridgeNotConfiguredError();
  }

  async sendCandidateAnswer(_ans: CandidateAnswerDelivery): Promise<void> {
    throw new BridgeNotConfiguredError(
      'Wellfound answer delivery bridge is not configured (see docs/WELLFOUND_BRIDGE.md). The answer is stored locally with provenance.',
    );
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/stats`, {
        headers: { Accept: 'application/json' },
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

function basename(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}

export function createWellfoundAdapter(opts: {
  mode: 'stub' | 'http' | 'dashboard';
  baseUrl: string;
  apiKey: string;
  fetchFn?: FetchFn;
}): WellfoundAdapter {
  const fetchFn = opts.fetchFn ?? fetch;
  switch (opts.mode) {
    case 'stub':
      return new StubWellfoundAdapter();
    case 'http':
      return new HttpWellfoundAdapter(opts.baseUrl, opts.apiKey, fetchFn);
    case 'dashboard':
      return new DashboardWellfoundAdapter(opts.baseUrl, fetchFn);
  }
}
