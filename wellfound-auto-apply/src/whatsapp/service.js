import { questionIdFor } from './knowledgeBase.js';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class WhatsAppService {
  constructor({ knowledgeBase, client, maxRetries = 3, sleepFn = defaultSleep, logger = null }) {
    if (!knowledgeBase) throw new Error('WhatsAppService requires a KnowledgeBase');
    if (!client) throw new Error('WhatsAppService requires a client');
    this.kb = knowledgeBase;
    this.client = client;
    this.maxRetries = Math.max(1, Number(maxRetries) || 1);
    this.sleepFn = sleepFn;
    this.logger = logger;
  }

  async sendWithRetry(to, text) {
    let lastError = null;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        const result = await this.client.sendMessage(to, text);
        return { delivered: true, attempts: attempt, result };
      } catch (err) {
        lastError = err;
        this.logger?.warn?.('WhatsApp send failed; retrying', { to: to || null, attempt, error: err.message });
        if (attempt < this.maxRetries) await this.sleepFn(attempt * 25);
      }
    }
    return { delivered: false, attempts: this.maxRetries, error: lastError?.message || 'send failed' };
  }

  async handleInbound({ from = null, text }) {
    const questionText = String(text || '').trim();
    if (!questionText) return { status: 'empty', questionId: null };
    const questionId = questionIdFor(questionText);
    const found = this.kb.findAnswer(questionText);
    if (found?.entry?.answer) {
      const send = await this.sendWithRetry(from, found.entry.answer);
      if (send.delivered) {
        return { status: 'answered', questionId, answer: found.entry.answer, score: found.score, attempts: send.attempts };
      }
      const pending = this.kb.addPending({ from, text: questionText });
      return { status: 'send_failed', questionId: pending.id, answer: found.entry.answer, attempts: send.attempts, error: send.error };
    }
    const pending = this.kb.addPending({ from, text: questionText });
    this.logger?.info?.('WhatsApp question pending (no learned answer)', { questionId, from: from || null });
    return { status: 'pending', questionId: pending.id, attempts: pending.attempts };
  }

  async learnAndReply({ questionId = null, question = null, answer, from = null }) {
    const answerText = String(answer || '').trim();
    if (!answerText) throw new Error('learnAndReply requires an answer');
    let questionText = question;
    let pending = null;
    if (questionId) pending = this.kb.getPending(questionId);
    if (!questionText && pending) questionText = pending.text;
    if (!questionText) throw new Error('learnAndReply requires questionId of a pending question or explicit question text');
    const to = from || pending?.from || null;
    const entry = this.kb.learn(questionText, answerText, { from: to });
    let send = null;
    if (to) send = await this.sendWithRetry(to, answerText);
    return { status: send?.delivered === false ? 'learned_send_failed' : 'learned', questionId: entry.id, answer: answerText, send };
  }
}
