import type { ApplicationSnapshot } from './schemas.js';
import { addMinutesIso } from './time.js';

/**
 * Approval gates (SRD FR-05). Pure function over a *freshly fetched* Wellfound
 * snapshot — the caller must re-fetch at approval time. Wellfound revalidates
 * again at its final action boundary (bridge contract).
 *
 * Fail closed: missing/unknown evidence blocks, never guesses.
 */

export type GateCheck = { name: string; ok: boolean; detail: string };
export type GateResult = {
  ok: boolean;
  blockers: string[];
  checks: GateCheck[];
  isStretch: boolean;
};

export type GateContext = {
  automationPaused: boolean;
  wellfoundPaused?: boolean;
  approvalRequestedAt?: string | null;
  approvalTtlMinutes: number;
  now?: Date;
};

/** Wellfound steady "awaiting human" statuses (see AUDIT_REPORT.md). */
export const APPROVABLE_STATUSES = new Set(['pending_manual', 'prepared']);

export function evaluateApprovalGates(
  snapshot: ApplicationSnapshot | null,
  ctx: GateContext,
): GateResult {
  const checks: GateCheck[] = [];
  const blockers: string[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    checks.push({ name, ok, detail });
    if (!ok) blockers.push(detail);
  };

  if (!snapshot) {
    return {
      ok: false,
      blockers: ['Application not found in Wellfound.'],
      checks: [{ name: 'exists', ok: false, detail: 'Application not found in Wellfound.' }],
      isStretch: false,
    };
  }

  const verdict = snapshot.fitVerdict ?? null;
  const isStretch = verdict === 'STRETCH';

  check('exists', true, 'Application exists.');

  const status = snapshot.applicationStatus ?? '';
  check(
    'status',
    APPROVABLE_STATUSES.has(status),
    snapshot.applicationStatus === 'submitted'
      ? 'Application is already submitted.'
      : `Application status is "${status || 'unknown'}" (expected pending_manual).`,
  );

  if (verdict === 'SKIP') {
    check('verdict', false, 'Fit verdict is SKIP — SKIP applications can never be submitted.');
  } else if (verdict === 'APPLY') {
    check('verdict', true, 'Fit verdict APPLY.');
  } else if (verdict === 'STRETCH') {
    check('verdict', true, 'Fit verdict STRETCH (labelled; manual judgement required).');
  } else {
    check('verdict', false, 'Fit verdict is missing or unknown — cannot verify APPLY/STRETCH.');
  }

  const jdHash = snapshot.jdHash ?? null;
  const preparedJdHash = snapshot.preparedJdHash ?? null;
  if (!jdHash || !preparedJdHash) {
    check('jd_hash', false, 'JD hash or prepared JD hash is missing — cannot verify the JD is unchanged.');
  } else if (jdHash !== preparedJdHash) {
    check('jd_hash', false, 'Stale JD: the current JD hash differs from the prepared JD hash. Re-prepare before approving.');
  } else {
    check('jd_hash', true, 'JD hash matches the prepared version.');
  }

  const resume = snapshot.resume ?? null;
  if (!resume || (!resume.name && !resume.path)) {
    check('resume_present', false, 'No resume document is attached to the prepared application.');
  } else {
    check('resume_present', true, 'Resume document present.');
  }
  check(
    'resume_verified',
    resume?.verification === 'verified',
    resume?.verification === 'verified'
      ? 'Resume source verified.'
      : `Resume verification is "${resume?.verification ?? 'unknown'}" (expected verified).`,
  );

  const critical = (snapshot.blockers ?? []).filter((b) => b && b.trim().length > 0);
  check(
    'no_critical_blockers',
    critical.length === 0,
    critical.length === 0
      ? 'No critical blockers.'
      : `Critical blockers: ${critical.join('; ')}`,
  );

  check(
    'not_submitted',
    status !== 'submitted' && !snapshot.submittedAt,
    snapshot.submittedAt ? 'Application already has a submitted timestamp.' : 'Not already submitted.',
  );

  if (snapshot.sessionValid === false) {
    check('wellfound_session', false, 'Wellfound session/form is not valid (logged out or form unavailable).');
  } else if (snapshot.sessionValid === true) {
    check('wellfound_session', true, 'Wellfound session valid.');
  } else {
    // Unknown (e.g. dashboard read mode cannot observe the browser session):
    // record as a check that passed-with-warning via a non-blocking note.
    checks.push({
      name: 'wellfound_session',
      ok: true,
      detail: 'Wellfound browser session could not be verified from here (unknown); the submit bridge must re-check it.',
    });
  }

  check(
    'automation_running',
    !ctx.automationPaused && !ctx.wellfoundPaused,
    ctx.automationPaused || ctx.wellfoundPaused
      ? 'Automation is PAUSED — approvals are blocked until RESUME.'
      : 'Automation is running.',
  );

  const requestedAt = ctx.approvalRequestedAt ?? snapshot.preparedAt ?? null;
  if (requestedAt) {
    const expiresAt = addMinutesIso(requestedAt, ctx.approvalTtlMinutes);
    const now = ctx.now ?? new Date();
    check(
      'not_expired',
      new Date(expiresAt).getTime() > now.getTime(),
      new Date(expiresAt).getTime() > now.getTime()
        ? 'Approval request has not expired.'
        : `Approval request expired at ${expiresAt} (TTL ${ctx.approvalTtlMinutes} min). Ask Wellfound to re-prepare.`,
    );
  }

  return { ok: blockers.length === 0, blockers, checks, isStretch };
}
