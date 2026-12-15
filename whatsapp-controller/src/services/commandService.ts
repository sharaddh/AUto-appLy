import type { NormalizedInbound, WahaClient } from '../adapters/waha.js';
import type { WellfoundAdapter } from '../adapters/wellfound.js';
import type { ControllerConfig } from '../config.js';
import type { ControllerStore } from '../db/store.js';
import { parseCommand, type ParsedCommand } from '../domain/commands.js';
import { isLidJid, maskLid, maskPhone } from '../domain/phone.js';
import { buildReport, renderReport } from '../domain/report.js';
import { helpText, verdictLabel } from '../domain/templates.js';
import { dateInTimezone, nowIso } from '../domain/time.js';
import type { Logger } from '../logger.js';
import type { ApprovalService } from './approvalService.js';
import type { NotificationService } from './notificationService.js';
import type { QuestionService } from './questionService.js';

export type InboundOutcome =
  | 'handled'
  | 'duplicate'
  | 'ignored_from_me'
  | 'ignored_media_or_empty'
  | 'rejected_unresolved_sender'
  | 'rejected_unauthorized';

/**
 * Inbound WhatsApp pipeline (SRD FR-02/FR-04):
 * dedupe -> fromMe/media filter -> sender resolution -> allowlist ->
 * deterministic parse -> privileged policy -> handler -> audit -> reply queue.
 * Unauthorized/unresolved senders trigger no action and no reply.
 */
export class CommandService {
  constructor(
    private store: ControllerStore,
    private config: ControllerConfig,
    private waha: WahaClient,
    private wellfound: WellfoundAdapter,
    private approvals: ApprovalService,
    private questions: QuestionService,
    private notifications: NotificationService,
    private logger: Logger,
  ) {}

  private wahaStatusCached(): string {
    return this.store.getState('waha_session_status') ?? 'UNKNOWN';
  }

  /**
   * Resolve a @lid sender via the local cache, then WAHA's authoritative
   * Lids/Contacts APIs. Only WAHA-asserted mappings are cached/used.
   * Logs masked identifiers only — never message content.
   */
  private async resolveLidSender(lidJid: string): Promise<string | null> {
    const cached = this.store.getLidMapping(lidJid);
    if (cached) {
      this.logger.info(
        { lid: maskLid(lidJid), source: 'cache', sender: maskPhone(cached.phoneE164) },
        'Resolved LID sender from cache',
      );
      return cached.phoneE164;
    }
    try {
      const resolved = await this.waha.resolveLidToPhone(lidJid);
      if (!resolved) {
        this.logger.warn({ lid: maskLid(lidJid) }, 'WAHA has no LID→phone mapping for this sender (yet)');
        return null;
      }
      this.store.putLidMapping(lidJid, resolved.e164, resolved.source);
      this.logger.info(
        { lid: maskLid(lidJid), source: resolved.source, sender: maskPhone(resolved.e164) },
        'Resolved LID sender via authoritative WAHA mapping',
      );
      this.store.audit('inbound.lid_resolved', 'ok', {
        actor: maskPhone(resolved.e164),
        target: maskLid(lidJid),
        metadata: { source: resolved.source },
      });
      return resolved.e164;
    } catch (err) {
      const reason = err instanceof Error ? err.name : 'unknown';
      this.logger.warn({ lid: maskLid(lidJid), reason }, 'WAHA LID resolution failed; rejecting sender (fail closed)');
      return null;
    }
  }

  private async probeWaha(): Promise<string> {
    const info = await this.waha.getSession();
    const status = info.reachable ? info.status : 'UNREACHABLE';
    this.store.setState('waha_session_status', status);
    return status;
  }

  async handleInbound(msg: NormalizedInbound): Promise<InboundOutcome> {
    const inserted = this.store.insertInbound({
      providerMessageId: msg.providerMessageId,
      senderRaw: msg.senderRaw,
      senderE164: msg.senderE164,
      chatId: msg.chatId,
      text: msg.text,
      receivedAt: msg.receivedAt,
    });
    if (!inserted) {
      this.logger.info({ providerMessageId: msg.providerMessageId }, 'Duplicate WAHA message ignored (deduplicated)');
      return 'duplicate';
    }

    if (msg.fromMe) {
      this.store.setInboundStatus(msg.providerMessageId, 'ignored_from_me');
      return 'ignored_from_me';
    }
    if (msg.hasMedia || !msg.text.trim()) {
      this.store.setInboundStatus(msg.providerMessageId, 'ignored_media_or_empty');
      return 'ignored_media_or_empty';
    }

    // Sender identity: payload PN (if WAHA included it) → authoritative WAHA
    // LID resolution (cache → Lids/Contacts API) → fail closed. A LID alone,
    // message body text, or any user-supplied number is NEVER trusted as proof.
    let senderE164 = msg.senderE164;
    if (senderE164 && msg.senderRaw && isLidJid(msg.senderRaw)) {
      // Payload carried the PN counterpart (engine-supplied): cache it.
      this.store.putLidMapping(msg.senderRaw, senderE164, 'payload_pn');
    }
    if (!senderE164 && msg.senderRaw && isLidJid(msg.senderRaw)) {
      const resolved = await this.resolveLidSender(msg.senderRaw);
      if (resolved) {
        senderE164 = resolved;
        this.store.setInboundSender(msg.providerMessageId, resolved);
      }
    }
    if (!senderE164) {
      this.store.setInboundStatus(msg.providerMessageId, 'rejected_unresolved_sender');
      const lidMasked = msg.senderRaw && isLidJid(msg.senderRaw) ? maskLid(msg.senderRaw) : null;
      this.store.audit('inbound.reject', 'unresolved_sender', { target: msg.providerMessageId, metadata: { lidMasked } });
      this.logger.warn(
        { providerMessageId: msg.providerMessageId, lid: lidMasked },
        'Inbound message rejected: sender unresolved (no authoritative WAHA LID mapping). Ensure NOWEB store sync completed (npm run waha:setup) and the sender is a known contact; diagnostic: npm run cli -- waha-diagnose',
      );
      return 'rejected_unresolved_sender';
    }
    if (!this.store.isAdmin(senderE164)) {
      this.store.setInboundStatus(msg.providerMessageId, 'rejected_unauthorized');
      this.store.audit('inbound.reject', 'unauthorized_sender', { actor: maskPhone(senderE164), target: msg.providerMessageId });
      this.logger.warn({ sender: maskPhone(senderE164) }, 'Inbound command rejected: sender not allowlisted');
      return 'rejected_unauthorized';
    }

    const reply = await this.executeCommand(senderE164, msg.text, msg.providerMessageId);
    this.notifications.replyTo(senderE164, 'command.reply', reply, msg.providerMessageId);
    this.store.setInboundStatus(msg.providerMessageId, 'processed');
    return 'handled';
  }

  /** Execute one allowlisted admin command and return the reply text. */
  async executeCommand(senderE164: string, text: string, providerMessageId: string): Promise<string> {
    const cmd = parseCommand(text);
    this.store.setInboundStatus(providerMessageId, 'processing', cmd.type);
    try {
      const reply = await this.dispatch(cmd, senderE164, providerMessageId);
      this.store.audit('command.execute', 'ok', {
        actor: maskPhone(senderE164),
        target: providerMessageId,
        metadata: { command: cmd.type },
      });
      return reply;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.store.audit('command.execute', 'error', { actor: maskPhone(senderE164), target: providerMessageId, metadata: { command: cmd.type, error: reason } });
      this.logger.error({ command: cmd.type, err }, 'Command execution failed');
      return `Sorry, that command failed (${reason}). Reply HELP for usage.`;
    }
  }

  private async dispatch(cmd: ParsedCommand, sender: string, providerMessageId: string): Promise<string> {
    switch (cmd.type) {
      case 'HELP':
        return helpText();
      case 'PING':
        return `PONG ✓ ${nowIso()} · automation ${this.store.isPaused() ? 'PAUSED' : 'RUNNING'} · WhatsApp: ${this.wahaStatusCached()}`;
      case 'STATUS': {
        const wahaStatus = await this.probeWaha();
        const pending = this.store.countPendingApprovals();
        const openQ = this.store.countOpenQuestions();
        return [
          `*Status*`,
          `Automation: ${this.store.isPaused() ? 'PAUSED (controller)' : 'RUNNING'}${this.store.wellfoundPaused() ? ' · Wellfound reports PAUSED' : ''}`,
          `WhatsApp (WAHA session ${this.config.wahaSessionName}): ${wahaStatus}`,
          `Wellfound mode: ${this.wellfound.mode}`,
          `Pending approvals: ${pending} · Open questions: ${openQ}`,
          `Wellfound API key configured: ${this.config.wellfoundApiKey ? 'yes' : 'no'}`,
        ].join('\n');
      }
      case 'REPORT':
      case 'TODAY': {
        const date = cmd.type === 'REPORT' && cmd.date ? cmd.date : dateInTimezone(new Date(), this.config.timezone);
        const report = buildReport(this.store, { date, timezone: this.config.timezone, wahaStatus: this.wahaStatusCached() });
        return renderReport(report);
      }
      case 'PENDING': {
        const rows = this.store.listApplications({ approvalStatus: 'PENDING', limit: 20 });
        if (rows.length === 0) return 'No applications are pending approval right now.';
        const lines = rows.map(
          (r) => `• ${r.applicationId} — ${r.company ?? 'unknown'} · ${r.role ?? 'unknown'} (${verdictLabel(r.verdict)}, since ${r.approvalRequestedAt ?? r.updatedAt})`,
        );
        return `*Pending approvals (${rows.length})*\n${lines.join('\n')}\nReply DETAILS <id>, APPROVE <id> or REJECT <id>.`;
      }
      case 'JOBS': {
        const jobs = this.store.listRecentJobs(cmd.limit);
        if (jobs.length === 0) return 'No jobs recorded yet. Wellfound discovery events will appear here.';
        const lines = jobs.map(
          (j) =>
            `• ${j.role ?? 'Job'} @ ${j.company ?? 'unknown'} (${j.jobId})${j.verdict ? ` — ${verdictLabel(j.verdict)}` : ''}${j.fitScore != null ? ` (fit ${Number.isInteger(j.fitScore) ? j.fitScore : j.fitScore.toFixed(1)})` : ''}${j.url ? `\n  ${j.url}` : ''}`,
        );
        return `*Latest jobs (${jobs.length})*\n${lines.join('\n')}`;
      }
      case 'DETAILS': {
        const local = this.store.getApplication(cmd.applicationId);
        let freshNote = '';
        let snap = local?.snapshot ?? null;
        try {
          const fresh = await this.wellfound.getApplication(local?.applicationId ?? cmd.applicationId);
          if (fresh) {
            snap = fresh;
            this.store.upsertApplication(fresh, {
              approvalStatus: local?.approvalStatus,
              approvalRequestedAt: local?.approvalRequestedAt ?? null,
              preparedAt: local?.preparedAt ?? fresh.preparedAt ?? null,
            });
          } else {
            freshNote = '\n(Wellfound has no current record for this id; showing controller state.)';
          }
        } catch (err) {
          freshNote = `\n(Could not refresh from Wellfound: ${err instanceof Error ? err.message : String(err)} — showing last known controller state.)`;
        }
        if (!snap && !local) return `Unknown application ${cmd.applicationId}. Reply PENDING to list ids.`;
        const s = snap;
        return [
          `*Application ${local?.applicationId ?? cmd.applicationId}*`,
          `Company: ${s?.company ?? local?.company ?? 'unknown'}`,
          `Role: ${s?.role ?? local?.role ?? 'unknown'}`,
          `Verdict: ${verdictLabel(s?.fitVerdict ?? local?.verdict)}`,
          `Wellfound status: ${s?.applicationStatus ?? local?.applicationStatus ?? 'unknown'}`,
          `Approval status: ${local?.approvalStatus ?? 'NOT_REQUESTED'}`,
          `JD hash: ${s?.jdHash ?? local?.jdHash ?? 'unknown'}${s?.preparedJdHash ? ` (prepared: ${s.preparedJdHash})` : ''}`,
          `Resume: ${s?.resume?.name ?? s?.resume?.path ?? local?.resumeName ?? 'unknown'} (${s?.resume?.source ?? local?.resumeSource ?? '?'}, verification: ${s?.resume?.verification ?? local?.resumeVerification ?? 'unknown'})`,
          `Cover letter: ${s?.coverLetter?.present ?? local?.coverLetterPresent ? 'present' : 'not present'}`,
          `Blockers: ${(s?.blockers?.length ? s!.blockers : local?.blockers ?? []).join('; ') || 'none'}`,
          s?.jobUrl ? `Job: ${s.jobUrl}` : '',
          freshNote,
        ]
          .filter(Boolean)
          .join('\n');
      }
      case 'APPROVE': {
        const outcome = await this.approvals.approve(cmd.applicationId, sender, providerMessageId);
        return outcome.reply;
      }
      case 'APPROVE_ALL':
        this.store.audit('command.execute', 'approve_all_rejected', { actor: maskPhone(sender), target: providerMessageId });
        return 'APPROVE ALL is never accepted. Approve exactly one application per message: APPROVE <id>. Reply PENDING to list them.';
      case 'REJECT':
        return this.approvals.reject(cmd.applicationId, sender, providerMessageId);
      case 'PAUSE': {
        this.store.setState('automation_state', 'paused');
        this.store.audit('automation.pause', 'paused', { actor: maskPhone(sender) });
        return 'Automation PAUSED. New submissions/approvals are blocked at the next safe checkpoint. Reports and read-only commands still work. Reply RESUME to resume.';
      }
      case 'RESUME': {
        const checks: string[] = [];
        const wahaStatus = await this.probeWaha();
        const wahaOk = wahaStatus === 'WORKING';
        checks.push(`WhatsApp session: ${wahaStatus} ${wahaOk ? '✓' : '✗ (must be WORKING)'}`);
        const wellfoundOk = await this.wellfound.ping().catch(() => false);
        checks.push(`Wellfound (${this.wellfound.mode}): ${wellfoundOk ? 'reachable ✓' : 'unreachable ✗'}`);
        if (!wahaOk || !wellfoundOk) {
          this.store.audit('automation.resume', 'health_check_failed', { actor: maskPhone(sender), metadata: { checks } });
          return `Cannot RESUME yet — health checks failed:\n${checks.map((c) => `• ${c}`).join('\n')}\nAutomation stays PAUSED. Fix the issue, then reply RESUME again.`;
        }
        this.store.setState('automation_state', 'running');
        this.store.audit('automation.resume', 'resumed', { actor: maskPhone(sender), metadata: { checks } });
        return `Automation RESUMED ✓\n${checks.map((c) => `• ${c}`).join('\n')}${this.store.wellfoundPaused() ? '\nNote: Wellfound still reports itself paused (automation.state_changed) — approvals stay blocked until Wellfound resumes.' : ''}`;
      }
      case 'QUESTIONS': {
        this.store.expireQuestions(new Date());
        const open = this.store.listOpenQuestions();
        if (open.length === 0) return 'No open candidate questions right now.';
        const lines = open.map((q) => `• ${q.questionId} — ${q.prompt}${q.expiresAt ? ` (expires ${q.expiresAt})` : ''}`);
        return `*Open questions (${open.length})*\n${lines.join('\n')}\nReply ANSWER <question-id> <your answer>.`;
      }
      case 'ANSWER': {
        const outcome = await this.questions.answer(cmd.questionId, cmd.answer, sender, providerMessageId);
        return outcome.reply;
      }
      case 'INVALID':
        return `Invalid command: ${cmd.reason}\nReply HELP for usage.`;
      case 'UNKNOWN':
        return 'Unknown command. Reply HELP to see the available commands.';
    }
  }
}
