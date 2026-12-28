import { z } from 'zod';
import type { ControllerConfig } from '../config.js';
import type { ControllerStore } from '../db/store.js';
import { evaluateApprovalGates } from '../domain/gates.js';
import {
  ApplicationSnapshotSchema,
  EmployerUpdateDataSchema,
  WELLFOUND_EVENT_TYPES,
  type ApplicationSnapshot,
  type WellfoundEventEnvelope,
  type WellfoundEventType,
} from '../domain/schemas.js';
import { approvalRequiredText, blockedText, employerAlertText, failedText, preparedText, questionText, submittedText, verdictLabel } from '../domain/templates.js';
import { CandidateQuestionDataSchema } from '../domain/schemas.js';
import type { Logger } from '../logger.js';
import type { NotificationService } from './notificationService.js';

const LooseRecord = z.record(z.string(), z.unknown());

function asString(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s.length > 0 ? s : null;
}
function asVerdict(v: unknown): 'APPLY' | 'STRETCH' | 'SKIP' | null {
  const s = asString(v)?.toUpperCase();
  return s === 'APPLY' || s === 'STRETCH' || s === 'SKIP' ? s : null;
}
function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
}

type JobExtract = {
  jobId: string;
  company: string | null;
  role: string | null;
  url: string | null;
  verdict: string | null;
  jdHash: string | null;
  fitScore: number | null;
  assessmentStatus: string | null;
  outcome: string | null;
  blocked: boolean;
  error: string | null;
  resumeVerification: string | null;
};

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function extractJobs(data: Record<string, unknown>): JobExtract[] {
  const candidates: unknown[] = [];
  if (Array.isArray(data['jobs'])) candidates.push(...(data['jobs'] as unknown[]));
  if (Array.isArray(data['discovered'])) candidates.push(...(data['discovered'] as unknown[]));
  if (data['job'] && typeof data['job'] === 'object') candidates.push(data['job']);
  if (data['jobId'] != null || data['id'] != null) candidates.push(data);

  const out: JobExtract[] = [];
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    const o = c as Record<string, unknown>;
    const jobId = asString(o['jobId'] ?? o['id'] ?? o['applicationId']);
    if (!jobId) continue;
    const assessmentStatus = asString(o['assessmentStatus']);
    out.push({
      jobId,
      company: asString(o['company'] ?? o['company_name']),
      role: asString(o['role'] ?? o['title']),
      url: asString(o['url'] ?? o['jobUrl']),
      verdict: asVerdict(o['fitVerdict'] ?? o['verdict']),
      jdHash: asString(o['jdHash'] ?? o['jd_hash']),
      fitScore: asNumber(o['fitScore'] ?? o['keyword_coverage'] ?? o['keywordCoverage']),
      assessmentStatus,
      outcome: asString(o['outcome']),
      blocked: o['blocked'] === true || assessmentStatus === 'blocked',
      error: asString(o['error']),
      resumeVerification: asString(o['resumeVerification']),
    });
  }
  return out;
}

function snapshotFromData(
  data: Record<string, unknown>,
  existing: ApplicationSnapshot | null,
  occurredAt: string,
): ApplicationSnapshot | null {
  const applicationId = asString(data['applicationId'] ?? data['jobId'] ?? data['id']);
  if (!applicationId) return existing;
  const base: ApplicationSnapshot = existing ?? {
    applicationId,
    jobId: applicationId,
    company: null,
    role: null,
    jobUrl: null,
    fitVerdict: null,
    jdHash: null,
    preparedJdHash: null,
    resume: null,
    coverLetter: null,
    blockers: [],
    applicationStatus: null,
    submittedAt: null,
    preparedAt: null,
    sessionValid: null,
  };
  const merged: ApplicationSnapshot = {
    ...base,
    reviewId: asString(data['reviewId']) ?? base['reviewId'],
    applicationId,
    jobId: asString(data['jobId']) ?? base.jobId ?? applicationId,
    company: asString(data['company']) ?? base.company,
    role: asString(data['role'] ?? data['title']) ?? base.role,
    jobUrl: asString(data['jobUrl'] ?? data['url']) ?? base.jobUrl,
    fitVerdict: asVerdict(data['fitVerdict'] ?? data['verdict']) ?? base.fitVerdict,
    jdHash: asString(data['jdHash'] ?? data['jd_hash']) ?? base.jdHash,
    preparedJdHash: asString(data['preparedJdHash']) ?? base.preparedJdHash ?? asString(data['jdHash'] ?? data['jd_hash']),
    resume:
      data['resume'] && typeof data['resume'] === 'object'
        ? { ...(base.resume ?? {}), ...(data['resume'] as Record<string, unknown>) }
        : base.resume,
    coverLetter:
      data['coverLetter'] && typeof data['coverLetter'] === 'object'
        ? { ...(base.coverLetter ?? {}), ...(data['coverLetter'] as Record<string, unknown>) }
        : base.coverLetter,
    blockers: data['blockers'] != null ? asStringArray(data['blockers']) : (base.blockers ?? []),
    applicationStatus: asString(data['applicationStatus'] ?? data['status']) ?? base.applicationStatus,
    submittedAt: asString(data['submittedAt' ]) ?? base.submittedAt,
    preparedAt: asString(data['preparedAt']) ?? base.preparedAt ?? occurredAt,
    sessionValid: typeof data['sessionValid'] === 'boolean' ? data['sessionValid'] : base.sessionValid,
  };
  const parsed = ApplicationSnapshotSchema.safeParse(merged);
  return parsed.success ? parsed.data : null;
}

/**
 * Authenticated Wellfound event processing (SRD FR-09/FR-11).
 * Idempotent by eventId (store insert is the claim). Unknown types are stored
 * as unsupported and never treated as actions. Notifications are deduplicated
 * per event+recipient by the notification queue.
 */
export class EventService {
  constructor(
    private store: ControllerStore,
    private config: ControllerConfig,
    private notifications: NotificationService,
    private logger: Logger,
  ) {}

  async process(envelope: WellfoundEventEnvelope): Promise<{ duplicate: boolean; unsupported: boolean }> {
    const inserted = this.store.insertWellfoundEvent({
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      occurredAt: envelope.occurredAt,
      payload: envelope,
    });
    if (!inserted) {
      this.logger.info({ eventId: envelope.eventId, eventType: envelope.eventType }, 'Duplicate Wellfound event acknowledged without re-processing');
      return { duplicate: true, unsupported: false };
    }

    const known = (WELLFOUND_EVENT_TYPES as readonly string[]).includes(envelope.eventType);
    if (!known) {
      this.store.setEventStatus(envelope.eventId, 'unsupported');
      this.store.audit('wellfound.event', 'unsupported', { target: envelope.eventId, metadata: { eventType: envelope.eventType } });
      this.logger.warn({ eventId: envelope.eventId, eventType: envelope.eventType }, 'Unsupported Wellfound event type recorded (no action taken)');
      return { duplicate: false, unsupported: true };
    }

    try {
      const data = envelope.data ?? {};
      switch (envelope.eventType as WellfoundEventType) {
        case 'jobs.discovered':
          this.onJobsDiscovered(data, envelope);
          break;
        case 'job.assessed':
          this.onJobAssessed(data, envelope);
          break;
        case 'application.prepared':
          this.onPrepared(data, envelope);
          break;
        case 'application.approval_required':
          this.onApprovalRequired(data, envelope);
          break;
        case 'application.submitted':
          this.onSubmitted(data, envelope);
          break;
        case 'application.blocked':
          this.onBlockedOrFailed(data, envelope, 'blocked');
          break;
        case 'application.failed':
          this.onBlockedOrFailed(data, envelope, 'failed');
          break;
        case 'candidate.question_required':
          this.onQuestion(data, envelope);
          break;
        case 'employer.reply_detected':
        case 'employer.shortlist_detected':
        case 'employer.interview_detected':
          this.onEmployer(data, envelope);
          break;
        case 'automation.state_changed':
          this.onAutomationState(data, envelope);
          break;
      }
      this.store.setEventStatus(envelope.eventId, 'processed');
      this.store.audit('wellfound.event', 'processed', { target: envelope.eventId, metadata: { eventType: envelope.eventType } });
      return { duplicate: false, unsupported: false };
    } catch (err) {
      this.store.setEventStatus(envelope.eventId, 'failed');
      this.logger.error({ eventId: envelope.eventId, err }, 'Wellfound event processing failed');
      throw err;
    }
  }

  private onJobsDiscovered(data: Record<string, unknown>, envelope: WellfoundEventEnvelope): void {
    const jobs = extractJobs(data);
    for (const j of jobs) {
      this.store.upsertJob({
        jobId: j.jobId, company: j.company, role: j.role, url: j.url,
        verdict: j.verdict, jdHash: j.jdHash, fitScore: j.fitScore, discoveredAt: envelope.occurredAt,
      });
    }
    if (jobs.length === 0) return;
    const verdicts = jobs.reduce<Record<string, number>>((acc, j) => {
      const k = j.verdict ?? 'unassessed';
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});
    const summary = Object.entries(verdicts)
      .map(([k, n]) => `${k} ${n}`)
      .join(' · ');
    const lines = jobs.slice(0, 10).map((j) => `• ${j.role ?? 'Job'} @ ${j.company ?? 'unknown'} (${j.jobId})${j.verdict ? ` — ${verdictLabel(j.verdict)}` : ''}`);
    this.notifications.notifyAll(
      'jobs.discovered',
      `*Jobs discovered*: ${jobs.length} (${summary})\n${lines.join('\n')}\nReply JOBS for more.`,
      envelope.eventId,
    );
  }

  private onJobAssessed(data: Record<string, unknown>, envelope: WellfoundEventEnvelope): void {
    const jobs = extractJobs(data);
    for (const j of jobs) {
      this.store.upsertJob({
        jobId: j.jobId, company: j.company, role: j.role, url: j.url,
        verdict: j.verdict, jdHash: j.jdHash, fitScore: j.fitScore, discoveredAt: envelope.occurredAt,
      });
    }
    if (jobs.length === 1) {
      const j = jobs[0]!;
      const heading = `${j.role ?? 'Job'} @ ${j.company ?? 'unknown'} (${j.jobId})`;
      let text: string;
      if (j.assessmentStatus === 'blocked' || j.blocked) {
        text = `*Assessment blocked* — ${heading}\n${j.error ?? 'LangGraph final validation blocked this assessment.'}\nNo usable resume was prepared from this assessment.`;
      } else if (j.assessmentStatus === 'failed') {
        text = `*Assessment failed* — ${heading}\n${j.error ?? 'The LangGraph assessment did not complete.'}`;
      } else {
        const details: string[] = [];
        if (j.fitScore != null) details.push(`Fit score: ${Number.isInteger(j.fitScore) ? j.fitScore : j.fitScore.toFixed(1)}`);
        if (j.resumeVerification) details.push(`Resume: ${j.resumeVerification}`);
        text =
          `*Fit verdict* — ${heading}: ${verdictLabel(j.verdict)}` +
          (details.length > 0 ? `\n${details.join(' · ')}` : '') +
          (j.verdict === 'SKIP' ? '\nSKIP — this job will not be prepared or submitted.' : '');
      }
      this.notifications.notifyAll('job.assessed', text, envelope.eventId);
    } else if (jobs.length > 1) {
      const counts = jobs.reduce<Record<string, number>>((acc, j) => {
        const k =
          j.assessmentStatus === 'blocked' || j.blocked
            ? 'blocked'
            : j.assessmentStatus === 'failed'
              ? 'failed'
              : (j.verdict ?? 'unassessed');
        acc[k] = (acc[k] ?? 0) + 1;
        return acc;
      }, {});
      const summary = Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(' · ');
      this.notifications.notifyAll('job.assessed', `*Fit verdicts*: ${jobs.length} assessed (${summary})`, envelope.eventId);
    }
  }

  private existingSnapshot(applicationId: string): ApplicationSnapshot | null {
    return this.store.getApplication(applicationId)?.snapshot ?? null;
  }

  private onPrepared(data: Record<string, unknown>, envelope: WellfoundEventEnvelope): void {
    const id = asString(data['applicationId'] ?? data['jobId']);
    const snap = snapshotFromData(data, id ? this.existingSnapshot(id) : null, envelope.occurredAt);
    if (!snap) return;
    if (!snap.applicationStatus) snap.applicationStatus = 'prepared';
    this.store.upsertApplication(snap, { preparedAt: envelope.occurredAt });
    this.notifications.notifyAll('application.prepared', preparedText(snap), envelope.eventId);
  }

  private onApprovalRequired(data: Record<string, unknown>, envelope: WellfoundEventEnvelope): void {
    const id = asString(data['applicationId'] ?? data['jobId']);
    const snap = snapshotFromData(data, id ? this.existingSnapshot(id) : null, envelope.occurredAt);
    if (!snap) {
      this.logger.warn({ eventId: envelope.eventId }, 'approval_required event without applicationId; recorded only');
      return;
    }
    snap.applicationStatus = snap.applicationStatus ?? 'pending_manual';
    this.store.upsertApplication(snap, {
      approvalStatus: 'PENDING',
      approvalRequestedAt: envelope.occurredAt,
      preparedAt: envelope.occurredAt,
    });

    const gates = evaluateApprovalGates(snap, {
      automationPaused: this.store.isPaused(),
      wellfoundPaused: this.store.wellfoundPaused(),
      approvalRequestedAt: envelope.occurredAt,
      approvalTtlMinutes: this.config.approvalTtlMinutes,
      now: new Date(envelope.occurredAt),
    });
    // At notification time, informational gate failures (e.g. paused) must not
    // be presented as approvable; SKIP is never offered.
    const canApprove = snap.fitVerdict !== 'SKIP' && !gates.blockers.some((b) => /SKIP|Stale JD|verification|submitted/i.test(b));
    const notes = gates.checks.filter((c) => !c.ok).map((c) => c.detail);
    this.notifications.notifyAll(
      'application.approval_required',
      approvalRequiredText(snap, { canApprove, gateNotes: notes }),
      envelope.eventId,
    );
    if (!canApprove) {
      this.logger.info({ applicationId: snap.applicationId, blockers: gates.blockers }, 'Approval-required event is not currently approvable (gates)');
    }
  }

  private onSubmitted(data: Record<string, unknown>, envelope: WellfoundEventEnvelope): void {
    const id = asString(data['applicationId'] ?? data['jobId']);
    if (!id) return;
    const local = this.store.getApplication(id);
    const snap = snapshotFromData(
      data,
      local?.snapshot ?? null,
      envelope.occurredAt,
    );
    if (snap) {
      snap.applicationStatus = 'submitted';
      snap.submittedAt = asString(data['submittedAt']) ?? envelope.occurredAt;
      this.store.upsertApplication(snap, { approvalStatus: 'SUBMITTED', preparedAt: local?.preparedAt ?? null });
      this.store.markSubmitted(snap.applicationId, snap.submittedAt);
      this.notifications.notifyAll(
        'application.submitted',
        submittedText({ applicationId: snap.applicationId, company: snap.company, role: snap.role }),
        envelope.eventId,
      );
    }
  }

  private onBlockedOrFailed(data: Record<string, unknown>, envelope: WellfoundEventEnvelope, kind: 'blocked' | 'failed'): void {
    const id = asString(data['applicationId'] ?? data['jobId']);
    const reason = asString(data['reason'] ?? data['error'] ?? data['message']) ?? (kind === 'blocked' ? 'Blocked by Wellfound.' : 'Failed in Wellfound.');
    if (!id) return;
    const local = this.store.getApplication(id);
    const snap = snapshotFromData(data, local?.snapshot ?? null, envelope.occurredAt);
    if (snap) {
      snap.applicationStatus = kind;
      this.store.upsertApplication(snap, {
        approvalStatus: kind === 'blocked' ? 'BLOCKED' : 'FAILED',
        preparedAt: local?.preparedAt ?? null,
      });
    }
    this.notifications.notifyAll(
      kind === 'blocked' ? 'application.blocked' : 'application.failed',
      kind === 'blocked'
        ? blockedText(id, [reason])
        : failedText(id, reason),
      envelope.eventId,
    );
  }

  private onQuestion(data: Record<string, unknown>, envelope: WellfoundEventEnvelope): void {
    const parsed = CandidateQuestionDataSchema.safeParse(data);
    if (!parsed.success) {
      this.logger.warn({ eventId: envelope.eventId, issues: parsed.error.issues.length }, 'Invalid candidate.question_required payload; recorded only');
      return;
    }
    const q = parsed.data;
    const inserted = this.store.insertQuestion({
      questionId: q.questionId,
      prompt: q.question,
      context: q.context ?? null,
      answerType: q.answerType ?? null,
      options: q.options ?? null,
      expiresAt: q.expiresAt ?? null,
    });
    if (!inserted) return;
    this.notifications.notifyAll('candidate.question_required', questionText(q), envelope.eventId);
  }

  private onEmployer(data: Record<string, unknown>, envelope: WellfoundEventEnvelope): void {
    const parsed = EmployerUpdateDataSchema.safeParse(data);
    const d = parsed.success ? parsed.data : null;
    const updateType =
      d?.updateType ??
      (envelope.eventType.includes('shortlist') ? 'shortlist' : envelope.eventType.includes('interview') ? 'interview' : 'reply');
    const evidenceRef = d?.evidenceRef ?? null;
    const confidence = d?.confidence ?? null;
    const verified = !!(evidenceRef && confidence != null && confidence >= 0.5);
    this.store.insertEmployerUpdate({
      eventId: envelope.eventId,
      applicationId: d?.applicationId ?? asString(data['applicationId']),
      company: d?.company ?? asString(data['company']),
      role: d?.role ?? asString(data['role']),
      updateType,
      excerpt: d?.excerpt ?? asString(data['excerpt']),
      confidence,
      evidenceRef,
      verified,
      detectedAt: d?.detectedAt ?? envelope.occurredAt,
    });
    this.notifications.notifyAll(
      envelope.eventType,
      employerAlertText({
        applicationId: d?.applicationId ?? asString(data['applicationId']),
        company: d?.company ?? asString(data['company']),
        role: d?.role ?? asString(data['role']),
        updateType,
        excerpt: d?.excerpt ?? asString(data['excerpt']),
        confidence,
        evidenceRef,
        verified,
      }),
      envelope.eventId,
    );
  }

  private onAutomationState(data: Record<string, unknown>, envelope: WellfoundEventEnvelope): void {
    const raw = asString(data['state'] ?? data['automationState'] ?? data['status'])?.toLowerCase();
    if (!raw) return;
    const paused = raw === 'paused' || raw === 'pause';
    const value = paused ? 'paused' : 'running';
    const previous = this.store.getState('wellfound_automation_state');
    this.store.setState('wellfound_automation_state', value);
    if (previous !== value) {
      this.notifications.notifyAll(
        'automation.state_changed',
        `Wellfound automation is now *${value.toUpperCase()}* (reported by Wellfound).`,
        envelope.eventId,
      );
    }
  }
}

export { LooseRecord };
