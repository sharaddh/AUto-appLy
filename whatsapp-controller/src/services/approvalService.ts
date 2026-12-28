import { BridgeNotConfiguredError } from '../adapters/wellfound.js';
import type { WellfoundAdapter } from '../adapters/wellfound.js';
import type { ControllerConfig } from '../config.js';
import type { ControllerStore } from '../db/store.js';
import { evaluateApprovalGates } from '../domain/gates.js';
import { maskPhone } from '../domain/phone.js';
import { blockedText, failedText, submittedText } from '../domain/templates.js';
import { nowIso } from '../domain/time.js';
import type { Logger } from '../logger.js';
import type { NotificationService } from './notificationService.js';

export type ApprovalOutcome = {
  /** WhatsApp reply text for the commanding admin. */
  reply: string;
  /** Terminal outcome label for auditing/tests. */
  outcome: 'SUBMITTED' | 'BLOCKED' | 'FAILED' | 'ALREADY_PROCESSED' | 'NOT_FOUND' | 'SUBMIT_UNAVAILABLE';
};

/**
 * Per-application approval (SRD FR-05/FR-06):
 * re-fetch current Wellfound state -> revalidate every gate -> audit ->
 * atomic single-winner claim -> ask Wellfound to submit exactly that one
 * application (Wellfound revalidates again at its final boundary).
 * Never submits SKIP/stale/blocked; duplicate APPROVE can never submit twice.
 */
export class ApprovalService {
  constructor(
    private store: ControllerStore,
    private wellfound: WellfoundAdapter,
    private config: ControllerConfig,
    private notifications: NotificationService,
    private logger: Logger,
  ) {}

  async approve(applicationId: string, adminPhone: string, inboundMessageId: string): Promise<ApprovalOutcome> {
    const local = this.store.getApplication(applicationId);
    if (!local) {
      this.store.audit('approval.approve', 'not_found', { actor: maskPhone(adminPhone), target: applicationId });
      return {
        reply: `Application ${applicationId} is not known to the controller. It may not have been prepared yet — check PENDING. Nothing was submitted.`,
        outcome: 'NOT_FOUND',
      };
    }
    const canonicalId = local.applicationId;

    if (local.approvalStatus === 'SUBMITTED' || local.approvalStatus === 'SUBMITTING' || local.approvalStatus === 'APPROVED') {
      this.store.insertApprovalAudit({
        applicationId: canonicalId,
        decision: 'APPROVE',
        adminPhone,
        inboundMessageId,
        result: 'duplicate',
      });
      this.store.audit('approval.approve', 'duplicate_ignored', { actor: maskPhone(adminPhone), target: canonicalId });
      return {
        reply: `Application ${canonicalId} was already ${local.approvalStatus.toLowerCase()} — duplicate approval ignored. It will not be submitted twice.`,
        outcome: 'ALREADY_PROCESSED',
      };
    }
    if (local.approvalStatus === 'REJECTED' || local.approvalStatus === 'EXPIRED' || local.approvalStatus === 'CANCELLED') {
      this.store.insertApprovalAudit({
        applicationId: canonicalId,
        decision: 'APPROVE',
        adminPhone,
        inboundMessageId,
        result: 'blocked_terminal_state',
      });
      return {
        reply: `Application ${canonicalId} is ${local.approvalStatus.toLowerCase()} and cannot be approved. Nothing was submitted. Ask Wellfound to re-prepare it if needed.`,
        outcome: 'BLOCKED',
      };
    }

    // Re-fetch authoritative state at approval time. Fail closed if unavailable.
    let snapshot: Awaited<ReturnType<WellfoundAdapter['getApplication']>>;
    try {
      snapshot = await this.wellfound.getApplication(canonicalId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.store.insertApprovalAudit({
        applicationId: canonicalId,
        decision: 'APPROVE',
        adminPhone,
        inboundMessageId,
        result: 'wellfound_unavailable',
        validationSnapshot: { error: reason },
      });
      this.store.audit('approval.approve', 'wellfound_unavailable', { actor: maskPhone(adminPhone), target: canonicalId });
      return {
        reply: `Cannot approve ${canonicalId}: Wellfound state could not be verified (${reason}). Nothing was submitted.`,
        outcome: 'BLOCKED',
      };
    }
    if (!snapshot) {
      this.store.insertApprovalAudit({
        applicationId: canonicalId,
        decision: 'APPROVE',
        adminPhone,
        inboundMessageId,
        result: 'not_found_in_wellfound',
      });
      return {
        reply: `Application ${canonicalId} was not found in Wellfound (current state). Nothing was submitted.`,
        outcome: 'NOT_FOUND',
      };
    }
    const reviewId = snapshot['reviewId'];
    if (reviewId && (local.approvalStatus !== 'PENDING' || local.snapshot?.['reviewId'] !== reviewId)) {
      this.store.audit('approval.approve', 'review_changed', { target: canonicalId });
      return { reply: 'The prepared application changed. Check the latest review request.', outcome: 'BLOCKED' };
    }
    this.store.upsertApplication(snapshot, {
      approvalStatus: local.approvalStatus === 'PENDING' ? 'PENDING' : local.approvalStatus,
      approvalRequestedAt: local.approvalRequestedAt,
      preparedAt: local.preparedAt ?? snapshot.preparedAt ?? null,
    });

    const gates = evaluateApprovalGates(snapshot, {
      automationPaused: this.store.isPaused(),
      wellfoundPaused: this.store.wellfoundPaused(),
      approvalRequestedAt: local.approvalRequestedAt ?? snapshot.preparedAt ?? null,
      approvalTtlMinutes: this.config.approvalTtlMinutes,
    });

    const auditId = this.store.insertApprovalAudit({
      applicationId: canonicalId,
      decision: 'APPROVE',
      adminPhone,
      inboundMessageId,
      validationSnapshot: { snapshot, gates },
      result: gates.ok ? 'gates_passed' : 'gates_blocked',
    });

    if (!gates.ok) {
      if (gates.blockers.some((b) => /expired/i.test(b))) {
        this.store.setApprovalStatus(canonicalId, 'EXPIRED');
      } else if (local.approvalStatus === 'PENDING') {
        this.store.setApprovalStatus(canonicalId, 'BLOCKED');
      }
      this.store.audit('approval.approve', 'blocked', { actor: maskPhone(adminPhone), target: canonicalId, metadata: { blockers: gates.blockers } });
      return {
        reply: blockedText(canonicalId, gates.blockers) + `\nApproval audit #${auditId} recorded. Nothing was submitted.`,
        outcome: 'BLOCKED',
      };
    }

    // Single-winner claim: a racing/duplicate APPROVE loses here.
    if (!this.store.claimApproval(canonicalId)) {
      const fresh = this.store.getApplication(canonicalId);
      this.store.audit('approval.approve', 'claim_lost', { actor: maskPhone(adminPhone), target: canonicalId });
      return {
        reply: `Application ${canonicalId} is already being processed (${fresh?.approvalStatus ?? 'unknown'}) — duplicate approval ignored. It will not be submitted twice.`,
        outcome: 'ALREADY_PROCESSED',
      };
    }

    const approvedAt = nowIso();
    try {
      const result = await this.wellfound.submitApproval({
        applicationId: canonicalId,
        ...(typeof reviewId === 'string' ? { reviewId } : {}),
        approvedBy: adminPhone,
        approvedAt,
        approvalMessageId: inboundMessageId,
        idempotencyKey: `approval-${canonicalId}-${auditId}`,
      });
      if (result.status === 'submitted') {
        const submittedAt = result.submittedAt ?? approvedAt;
        this.store.markSubmitted(canonicalId, submittedAt);
        this.store.audit('approval.submit', 'submitted', { actor: maskPhone(adminPhone), target: canonicalId });
        const text = submittedText({ applicationId: canonicalId, company: snapshot.company, role: snapshot.role });
        this.notifications.notifyAll('application.submitted', text, `approve-${canonicalId}-${auditId}`);
        return { reply: `${text}\nApproved by ${maskPhone(adminPhone)}. Audit #${auditId}.`, outcome: 'SUBMITTED' };
      }
      if (result.status === 'blocked') {
        this.store.setApprovalStatus(canonicalId, 'BLOCKED');
        this.store.audit('approval.submit', 'blocked_by_wellfound', { actor: maskPhone(adminPhone), target: canonicalId });
        return {
          reply: blockedText(canonicalId, [result.reason ?? 'Wellfound blocked the submission at its final check.']),
          outcome: 'BLOCKED',
        };
      }
      this.store.setApprovalStatus(canonicalId, 'FAILED');
      this.store.audit('approval.submit', 'failed', { actor: maskPhone(adminPhone), target: canonicalId });
      return { reply: failedText(canonicalId, result.reason ?? 'Wellfound reported a submission failure.'), outcome: 'FAILED' };
    } catch (err) {
      if (err instanceof BridgeNotConfiguredError) {
        // Nothing was (or could be) submitted. Hand the application back to
        // PENDING so the same explicit approval can be retried once the
        // bridge exists — the audit row above preserves the attempt.
        this.store.setApprovalStatus(canonicalId, 'PENDING');
        this.store.audit('approval.submit', 'bridge_unavailable', { actor: maskPhone(adminPhone), target: canonicalId });
        this.logger.warn({ applicationId: canonicalId }, 'Approval recorded but submit unavailable (bridge not configured)');
        return {
          reply:
            `Approved ${canonicalId} (audit #${auditId}, gates passed) but NOT submitted: ${err.message}\n` +
            'Reply APPROVE again after the Wellfound bridge is configured (docs/WELLFOUND_BRIDGE.md) — or submit manually in Wellfound.',
          outcome: 'SUBMIT_UNAVAILABLE',
        };
      }
      this.store.setApprovalStatus(canonicalId, 'FAILED');
      const reason = err instanceof Error ? err.message : String(err);
      this.store.audit('approval.submit', 'submit_error', { actor: maskPhone(adminPhone), target: canonicalId, metadata: { error: reason } });
      return {
        reply: failedText(canonicalId, `Wellfound submission could not be completed (${reason}). Verify the application state in Wellfound before retrying.`),
        outcome: 'FAILED',
      };
    }
  }

  reject(applicationId: string, adminPhone: string, inboundMessageId: string): string {
    const local = this.store.getApplication(applicationId);
    if (!local) {
      this.store.audit('approval.reject', 'not_found', { actor: maskPhone(adminPhone), target: applicationId });
      return `Application ${applicationId} is not known to the controller. Nothing was submitted.`;
    }
    const canonicalId = local.applicationId;
    if (local.approvalStatus === 'SUBMITTED') {
      this.store.audit('approval.reject', 'already_submitted', { actor: maskPhone(adminPhone), target: canonicalId });
      return `Application ${canonicalId} is already submitted — REJECT has no effect. (REJECT never submits anything.)`;
    }
    this.store.setApprovalStatus(canonicalId, 'REJECTED');
    this.store.insertApprovalAudit({
      applicationId: canonicalId,
      decision: 'REJECT',
      adminPhone,
      inboundMessageId,
      result: 'rejected',
    });
    this.store.audit('approval.reject', 'rejected', { actor: maskPhone(adminPhone), target: canonicalId });
    return `Rejected application ${canonicalId} (${local.company ?? 'unknown'} · ${local.role ?? 'unknown'}). It will not be submitted. Wellfound state is unchanged.`;
  }
}
