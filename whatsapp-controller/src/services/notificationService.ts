import type { WahaClient } from '../adapters/waha.js';
import type { ControllerStore } from '../db/store.js';
import type { ControllerConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { sha256Hex } from '../util/crypto.js';

/**
 * Persistent outbound queue (SRD FR-03): rows survive restarts, sends are
 * idempotent by dedupe key, retries use bounded exponential backoff and
 * dead-letter after OUTBOUND_MAX_RETRIES.
 */
export class NotificationService {
  constructor(
    private store: ControllerStore,
    private waha: WahaClient,
    private config: ControllerConfig,
    private logger: Logger,
  ) {}

  private dedupeKey(parts: string[]): string {
    return sha256Hex(parts.join('|')).slice(0, 64);
  }

  /** Notify all configured recipients (dedupe by eventId+type+recipient). */
  notifyAll(type: string, body: string, eventId?: string | null): number {
    if (!this.config.outboundEnabled) return 0;
    let inserted = 0;
    for (const recipient of this.config.notificationRecipients) {
      const key = this.dedupeKey([eventId ?? '', type, recipient, body]);
      if (this.store.enqueueNotification({ dedupeKey: key, eventId: eventId ?? null, recipientE164: recipient, type, body })) {
        inserted++;
      }
    }
    return inserted;
  }

  /** Reply to one admin (command responses). Dedupe by inbound provider message id. */
  replyTo(recipientE164: string, type: string, body: string, dedupePart: string): boolean {
    if (!this.config.outboundEnabled) return false;
    return this.store.enqueueNotification({
      dedupeKey: this.dedupeKey(['reply', dedupePart, type, recipientE164]),
      recipientE164,
      type,
      body,
    });
  }

  async processQueueOnce(now: Date = new Date()): Promise<{ sent: number; retried: number; dead: number }> {
    const due = this.store.dueNotifications(now, 25);
    let sent = 0;
    let retried = 0;
    let dead = 0;
    if (!this.config.outboundEnabled || !due.length) return { sent, retried, dead };
    const session = await this.waha.getSession();
    if (!session.reachable || session.status !== 'WORKING') return { sent, retried, dead };
    for (const n of due) {
      if (!this.store.markNotificationSending(n.id, n.attempts)) continue;
      try {
        const res = await this.waha.sendText(n.recipientE164, n.body);
        this.store.markNotificationSent(n.id, res.providerMessageId);
        sent++;
      } catch (err) {
        const attempts = n.attempts + 1;
        const message = err instanceof Error ? err.message : String(err);
        if (attempts > this.config.outboundMaxRetries) {
          this.store.markNotificationDead(n.id, attempts, message);
          dead++;
          this.logger.error({ notificationId: n.id, type: n.type, attempts }, 'Notification dead-lettered after max retries');
        } else {
          const backoffMs = Math.min(5 * 60_000, 2_000 * 2 ** attempts);
          const next = new Date(now.getTime() + backoffMs).toISOString();
          this.store.markNotificationRetry(n.id, attempts, next, message);
          retried++;
          this.logger.warn({ notificationId: n.id, type: n.type, attempts, nextAttemptAt: next }, 'Notification send failed; queued for retry');
        }
      }
    }
    return { sent, retried, dead };
  }

  startWorker(intervalMs = 2_000): () => void {
    const timer = setInterval(() => {
      void this.processQueueOnce().catch((e) => this.logger.error({ err: e }, 'Notification worker error'));
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }
}
