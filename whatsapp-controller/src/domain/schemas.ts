import { z } from 'zod';

/** Shared domain snapshots validated at every trust boundary (WAHA, Wellfound, env). */

export const FitVerdictSchema = z.enum(['APPLY', 'STRETCH', 'SKIP']);
export type FitVerdict = z.infer<typeof FitVerdictSchema>;

export const ResumeInfoSchema = z
  .object({
    name: z.string().nullish(),
    path: z.string().nullish(),
    source: z.string().nullish(),
    verification: z.enum(['verified', 'unknown', 'unverified']).nullish(),
  })
  .passthrough();
export type ResumeInfo = z.infer<typeof ResumeInfoSchema>;

export const CoverLetterInfoSchema = z
  .object({
    present: z.boolean().nullish(),
    name: z.string().nullish(),
  })
  .passthrough();

/**
 * Current-state snapshot of one application, as exchanged with Wellfound.
 * `applicationId` is the controller-facing id (Wellfound job_id; see AUDIT_REPORT.md).
 */
export const ApplicationSnapshotSchema = z
  .object({
    applicationId: z.string().min(1),
    jobId: z.string().nullish(),
    company: z.string().nullish(),
    role: z.string().nullish(),
    jobUrl: z.string().nullish(),
    fitVerdict: FitVerdictSchema.nullish(),
    jdHash: z.string().nullish(),
    preparedJdHash: z.string().nullish(),
    resume: ResumeInfoSchema.nullish(),
    coverLetter: CoverLetterInfoSchema.nullish(),
    blockers: z.array(z.string()).default([]),
    applicationStatus: z.string().nullish(),
    submittedAt: z.string().nullish(),
    preparedAt: z.string().nullish(),
    sessionValid: z.boolean().nullish(),
  })
  .passthrough();
export type ApplicationSnapshot = z.infer<typeof ApplicationSnapshotSchema>;

/** Approval-required event data (TRD §4), tolerant of Wellfound naming variants. */
export const ApprovalRequiredDataSchema = z
  .object({
    applicationId: z.union([z.string(), z.number()]).transform(String),
    jobId: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? null : String(v))),
    company: z.string().nullish(),
    role: z.string().nullish(),
    title: z.string().nullish(),
    jobUrl: z.string().nullish(),
    url: z.string().nullish(),
    fitVerdict: FitVerdictSchema.nullish(),
    verdict: FitVerdictSchema.nullish(),
    jdHash: z.string().nullish(),
    preparedJdHash: z.string().nullish(),
    resume: ResumeInfoSchema.nullish(),
    coverLetter: CoverLetterInfoSchema.nullish(),
    blockers: z.array(z.string()).nullish(),
    applicationStatus: z.string().nullish(),
  })
  .passthrough();

export const CandidateQuestionDataSchema = z
  .object({
    questionId: z.string().min(1),
    question: z.string().min(1),
    context: z.string().nullish(),
    answerType: z.string().nullish(),
    options: z.array(z.string()).nullish(),
    expiresAt: z.string().nullish(),
  })
  .passthrough();
export type CandidateQuestionData = z.infer<typeof CandidateQuestionDataSchema>;

export const EmployerUpdateDataSchema = z
  .object({
    applicationId: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? null : String(v))),
    company: z.string().nullish(),
    role: z.string().nullish(),
    updateType: z.enum(['reply', 'shortlist', 'interview']).nullish(),
    excerpt: z.string().nullish(),
    detectedAt: z.string().nullish(),
    confidence: z.number().min(0).max(1).nullish(),
    evidenceRef: z.string().nullish(),
  })
  .passthrough();

/** Versioned Wellfound event envelope (TRD §4). */
export const WellfoundEventEnvelopeSchema = z.object({
  schemaVersion: z.string(),
  eventId: z.string().min(1).max(128),
  eventType: z.string().min(1).max(100),
  occurredAt: z.string().min(1),
  source: z.string().min(1).max(100),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type WellfoundEventEnvelope = z.infer<typeof WellfoundEventEnvelopeSchema>;

export const WELLFOUND_EVENT_TYPES = [
  'jobs.discovered',
  'job.assessed',
  'application.prepared',
  'application.approval_required',
  'application.submitted',
  'application.blocked',
  'application.failed',
  'candidate.question_required',
  'employer.reply_detected',
  'employer.shortlist_detected',
  'employer.interview_detected',
  'automation.state_changed',
] as const;
export type WellfoundEventType = (typeof WELLFOUND_EVENT_TYPES)[number];

/** Result returned by a Wellfound bridge for a one-application submit request. */
export const SubmitResultSchema = z.object({
  status: z.enum(['submitted', 'blocked', 'failed']),
  reason: z.string().nullish(),
  submittedAt: z.string().nullish(),
});
export type SubmitResult = z.infer<typeof SubmitResultSchema>;

export type SubmitRequest = {
  reviewId?: string;
  applicationId: string;
  approvedBy: string;
  approvedAt: string;
  approvalMessageId: string;
  idempotencyKey: string;
};
