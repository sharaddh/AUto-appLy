import { BridgeNotConfiguredError } from '../adapters/wellfound.js';
import type { WellfoundAdapter } from '../adapters/wellfound.js';
import type { ControllerStore } from '../db/store.js';
import { maskPhone } from '../domain/phone.js';
import { isPast, nowIso } from '../domain/time.js';
import type { Logger } from '../logger.js';

export type AnswerOutcome = { reply: string; outcome: 'ANSWERED' | 'NEEDS_CLARIFICATION' | 'NOT_FOUND' | 'EXPIRED' | 'ALREADY_ANSWERED' };

/**
 * Candidate Q&A (SRD FR-07).
 * Provenance is always stored. A bare YES/NO must never be turned into
 * professional/project experience or years of experience: for experience-typed
 * questions a bare yes/no requires clarification instead of being "applied".
 */
export class QuestionService {
  constructor(
    private store: ControllerStore,
    private wellfound: WellfoundAdapter,
    private logger: Logger,
  ) {}

  static isBareYesNo(answer: string): boolean {
    return /^(yes|y|no|n|yeah|nope)\.?$/i.test(answer.trim());
  }

  static needsExperienceClarification(answerType: string | null, answer: string): boolean {
    if (!answerType) return false;
    const t = answerType.toLowerCase();
    const experienceTyped =
      t.includes('experience') || t.includes('project') || t.includes('professional') || t.includes('years');
    return experienceTyped && QuestionService.isBareYesNo(answer);
  }

  async answer(questionId: string, answerText: string, adminPhone: string, inboundMessageId: string): Promise<AnswerOutcome> {
    const q = this.store.getQuestion(questionId);
    if (!q) {
      this.store.audit('question.answer', 'not_found', { actor: maskPhone(adminPhone), target: questionId });
      return {
        reply: `Question ${questionId} is not known to the controller. Send QUESTIONS to list open questions.`,
        outcome: 'NOT_FOUND',
      };
    }
    if (q.status === 'ANSWERED' || q.status === 'APPLIED') {
      return {
        reply: `Question ${questionId} was already answered. Answers are not overwritten — ask Wellfound to re-issue the question if needed.`,
        outcome: 'ALREADY_ANSWERED',
      };
    }
    if (q.status === 'EXPIRED' || isPast(q.expiresAt)) {
      if (q.status === 'OPEN' || q.status === 'NEEDS_CLARIFICATION') this.store.setQuestionStatus(questionId, 'EXPIRED');
      return { reply: `Question ${questionId} has expired. Nothing was recorded.` , outcome: 'EXPIRED' };
    }

    const confirmedAt = nowIso();
    const provenance = `whatsapp:${inboundMessageId}`;
    const factType = q.answerType ?? 'free_text';

    if (QuestionService.needsExperienceClarification(q.answerType, answerText)) {
      // Store the literal reply with provenance, but do NOT classify it as
      // professional/project experience and do NOT deliver it as an answer.
      this.store.insertAnswer({
        questionId,
        answer: answerText,
        factType: 'unclassified_clarification_needed',
        confirmedBy: adminPhone,
        confirmedAt,
        provenance,
        delivered: false,
      });
      this.store.setQuestionStatus(questionId, 'NEEDS_CLARIFICATION');
      this.store.audit('question.answer', 'needs_clarification', { actor: maskPhone(adminPhone), target: questionId });
      return {
        reply:
          `Question ${questionId} needs a clearer answer: a bare "${answerText.trim()}" is not recorded as experience.\n` +
          `Question: ${q.prompt}\n` +
          `Reply ANSWER ${questionId} <detail>, e.g. "Yes — built X with Kubernetes for 6 months in personal project Y" or "Theoretical knowledge only, no project use".`,
        outcome: 'NEEDS_CLARIFICATION',
      };
    }

    this.store.insertAnswer({
      questionId,
      answer: answerText,
      factType,
      confirmedBy: adminPhone,
      confirmedAt,
      provenance,
      delivered: false,
    });
    this.store.setQuestionStatus(questionId, 'ANSWERED');

    let deliveryNote = 'Delivered to Wellfound.';
    try {
      await this.wellfound.sendCandidateAnswer({
        questionId,
        answer: answerText,
        factType,
        confirmedBy: adminPhone,
        confirmedAt,
        provenance,
      });
      this.store.setAnswerDelivered(questionId, true);
      this.store.setQuestionStatus(questionId, 'APPLIED');
    } catch (err) {
      if (err instanceof BridgeNotConfiguredError) {
        deliveryNote = 'Stored locally with provenance; Wellfound delivery is pending the bridge (docs/WELLFOUND_BRIDGE.md).';
      } else {
        deliveryNote = `Stored locally with provenance; delivery to Wellfound failed (${err instanceof Error ? err.message : String(err)}).`;
      }
      this.logger.warn({ questionId }, 'Candidate answer stored but Wellfound delivery failed');
    }
    this.store.audit('question.answer', 'answered', { actor: maskPhone(adminPhone), target: questionId, metadata: { factType } });
    return {
      reply: `Answer recorded for ${questionId} (type: ${factType}, by ${maskPhone(adminPhone)}). ${deliveryNote}`,
      outcome: 'ANSWERED',
    };
  }
}
