import type { ApplicationSnapshot } from './schemas.js';
import { COMMAND_HELP } from './commands.js';
import { maskPhone } from './phone.js';

/**
 * WhatsApp message templates. Plain text with light *bold* markers.
 * Every application message carries the stable application id and an explicit
 * state word; STRETCH is always labelled; SKIP is never offered for approval.
 */

export function verdictLabel(verdict: string | null | undefined): string {
  if (verdict === 'STRETCH') return 'STRETCH ⚠ manual judgement required';
  return verdict ?? 'unknown';
}

export function approvalRequiredText(s: ApplicationSnapshot, opts: { canApprove: boolean; gateNotes?: string[] }): string {
  const lines = [
    `*Approval required* — application ${s.applicationId}`,
    `Company: ${s.company ?? 'unknown'}`,
    `Role: ${s.role ?? 'unknown'}`,
    `Verdict: ${verdictLabel(s.fitVerdict)}`,
    `Resume: ${s.resume?.name ?? s.resume?.path ?? 'unknown'} (${s.resume?.source ?? '?'}, verification: ${s.resume?.verification ?? 'unknown'})`,
    `Cover letter: ${s.coverLetter?.present ? `present (${s.coverLetter.name ?? 'attached'})` : 'not present'}`,
    `State: prepared / pending approval`,
  ];
  if (s.jobUrl) lines.push(`Job: ${s.jobUrl}`);
  for (const n of opts.gateNotes ?? []) lines.push(`• ${n}`);
  if (opts.canApprove) {
    lines.push('', `Reply APPROVE ${s.applicationId} to submit this one application, or REJECT ${s.applicationId}.`);
    lines.push('Approval revalidates the job, JD and resume first. One application only.');
  } else {
    lines.push('', 'This application cannot be approved right now (see blockers above). Do not reply APPROVE.');
  }
  return lines.join('\n');
}

export function preparedText(s: ApplicationSnapshot): string {
  return [
    `Application prepared — ${s.applicationId}`,
    `${s.company ?? 'unknown'} · ${s.role ?? 'unknown'}`,
    `Verdict: ${verdictLabel(s.fitVerdict)}`,
    `State: prepared (approval not yet requested)`,
    s.jobUrl ? `Job: ${s.jobUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function submittedText(s: { applicationId: string; company?: string | null; role?: string | null }): string {
  return [
    `*Submitted* ✓ — application ${s.applicationId}`,
    `${s.company ?? 'unknown'} · ${s.role ?? 'unknown'}`,
    `State: submitted (confirmed by Wellfound)`,
  ].join('\n');
}

export function blockedText(applicationId: string, blockers: string[], ctx?: string): string {
  return [
    `*Blocked* — application ${applicationId} was NOT submitted.`,
    ...blockers.map((b) => `• ${b}`),
    ctx ? `Note: ${ctx}` : 'Fix the blockers in Wellfound, then re-prepare the application.',
  ].join('\n');
}

export function failedText(applicationId: string, reason: string): string {
  return `*Failed* — application ${applicationId} was NOT submitted.\n• ${reason}`;
}

export function questionText(q: {
  questionId: string;
  question: string;
  context?: string | null;
  answerType?: string | null;
  expiresAt?: string | null;
}): string {
  const lines = [
    `*Candidate question* (${q.questionId})`,
    q.question,
  ];
  if (q.context) lines.push(`Context: ${q.context}`);
  if (q.answerType) lines.push(`Type: ${q.answerType}`);
  if (q.expiresAt) lines.push(`Expires: ${q.expiresAt}`);
  lines.push('', `Reply ANSWER ${q.questionId} <your answer>`);
  lines.push('Your answer is stored with provenance and sent to Wellfound. Do not invent experience — answer only what is true.');
  return lines.join('\n');
}

export function employerAlertText(e: {
  applicationId?: string | null;
  company?: string | null;
  role?: string | null;
  updateType: string;
  excerpt?: string | null;
  confidence?: number | null;
  evidenceRef?: string | null;
  verified: boolean;
}): string {
  const label =
    e.updateType === 'shortlist' ? 'Shortlisted' : e.updateType === 'interview' ? 'Interview signal' : 'Employer replied';
  const lines = [
    `*${label}* — ${e.company ?? 'unknown company'}${e.role ? ` · ${e.role}` : ''}`,
  ];
  if (e.applicationId) lines.push(`Application: ${e.applicationId}`);
  if (e.excerpt) lines.push(`Excerpt: ${e.excerpt.slice(0, 300)}`);
  lines.push(
    e.verified
      ? `Evidence: ${e.evidenceRef ?? 'verified by Wellfound'}${e.confidence != null ? ` (confidence ${e.confidence.toFixed(2)})` : ''}`
      : `unverified_signal — no verified evidence yet${e.confidence != null ? ` (confidence ${e.confidence.toFixed(2)})` : ''}. Check Wellfound directly.`,
  );
  lines.push('No automatic reply is sent to employers.');
  return lines.join('\n');
}

export function helpText(): string {
  return COMMAND_HELP;
}

/** Approval receipts go to the commanding admin with their masked number for audit clarity. */
export function senderNote(e164: string): string {
  return `(by ${maskPhone(e164)})`;
}
