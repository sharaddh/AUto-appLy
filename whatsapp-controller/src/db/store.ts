import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ApplicationSnapshot } from '../domain/schemas.js';
import { nowIso } from '../domain/time.js';

export type ApprovalStatus =
  | 'NOT_REQUESTED'
  | 'PENDING'
  | 'APPROVED'
  | 'SUBMITTING'
  | 'SUBMITTED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'BLOCKED'
  | 'FAILED'
  | 'CANCELLED';

export type NotificationStatus = 'QUEUED' | 'SENDING' | 'SENT' | 'RETRYING' | 'FAILED' | 'DEAD_LETTER';
export type QuestionStatus = 'OPEN' | 'ANSWERED' | 'APPLIED' | 'EXPIRED' | 'CANCELLED' | 'NEEDS_CLARIFICATION';

const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone_e164 TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'admin',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inbound_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_message_id TEXT NOT NULL UNIQUE,
  sender_raw TEXT,
  sender_e164 TEXT,
  chat_id TEXT,
  message_type TEXT,
  body TEXT,
  received_at TEXT,
  processing_status TEXT NOT NULL DEFAULT 'received',
  command_type TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbound_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  event_id TEXT,
  recipient_e164 TEXT NOT NULL,
  type TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  attempts INTEGER NOT NULL DEFAULT 0,
  provider_message_id TEXT,
  next_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbound_due ON outbound_notifications(status, next_attempt_at);
CREATE TABLE IF NOT EXISTS wellfound_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  processing_status TEXT NOT NULL DEFAULT 'received',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id TEXT NOT NULL UNIQUE,
  job_id TEXT,
  company TEXT,
  role TEXT,
  url TEXT,
  verdict TEXT,
  jd_hash TEXT,
  prepared_jd_hash TEXT,
  resume_name TEXT,
  resume_source TEXT,
  resume_verification TEXT,
  cover_letter_present INTEGER,
  cover_letter_name TEXT,
  blockers_json TEXT NOT NULL DEFAULT '[]',
  application_status TEXT,
  approval_status TEXT NOT NULL DEFAULT 'NOT_REQUESTED',
  approval_requested_at TEXT,
  prepared_at TEXT,
  submitted_at TEXT,
  session_valid INTEGER,
  snapshot_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_applications_approval ON applications(approval_status);
CREATE INDEX IF NOT EXISTS idx_applications_job ON applications(job_id);
CREATE TABLE IF NOT EXISTS approval_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  admin_phone TEXT,
  inbound_message_id TEXT,
  validation_snapshot_json TEXT,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_approval_audit_app ON approval_audit(application_id);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL UNIQUE,
  company TEXT,
  role TEXT,
  url TEXT,
  verdict TEXT,
  jd_hash TEXT,
  discovered_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS candidate_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id TEXT NOT NULL UNIQUE,
  prompt TEXT NOT NULL,
  context TEXT,
  answer_type TEXT,
  options_json TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN',
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS candidate_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id TEXT NOT NULL,
  answer TEXT NOT NULL,
  fact_type TEXT,
  confirmed_by TEXT,
  confirmed_at TEXT NOT NULL,
  provenance TEXT,
  delivered INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS employer_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  application_id TEXT,
  company TEXT,
  role TEXT,
  update_type TEXT,
  excerpt TEXT,
  confidence REAL,
  evidence_ref TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  detected_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS system_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  result TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    sql: `
CREATE TABLE IF NOT EXISTS lid_mappings (
  lid TEXT PRIMARY KEY,
  phone_e164 TEXT NOT NULL,
  source TEXT NOT NULL,
  resolved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 3,
    sql: `
ALTER TABLE jobs ADD COLUMN fit_score REAL;
`,
  },
];

type Row = Record<string, unknown>;

function str(row: Row, key: string): string | null {
  const v = row[key];
  return v == null ? null : String(v);
}
function num(row: Row, key: string): number | null {
  const v = row[key];
  return v == null ? null : Number(v);
}

export type ApplicationRow = {
  applicationId: string;
  jobId: string | null;
  company: string | null;
  role: string | null;
  url: string | null;
  verdict: string | null;
  jdHash: string | null;
  preparedJdHash: string | null;
  resumeName: string | null;
  resumeSource: string | null;
  resumeVerification: string | null;
  coverLetterPresent: boolean | null;
  coverLetterName: string | null;
  blockers: string[];
  applicationStatus: string | null;
  approvalStatus: ApprovalStatus;
  approvalRequestedAt: string | null;
  preparedAt: string | null;
  submittedAt: string | null;
  sessionValid: boolean | null;
  snapshot: ApplicationSnapshot | null;
  createdAt: string;
  updatedAt: string;
};

export type JobRow = {
  jobId: string;
  company: string | null;
  role: string | null;
  url: string | null;
  verdict: string | null;
  jdHash: string | null;
  fitScore?: number | null;
  discoveredAt: string;
};

export type QuestionRow = {
  questionId: string;
  prompt: string;
  context: string | null;
  answerType: string | null;
  options: string[] | null;
  status: QuestionStatus;
  expiresAt: string | null;
  createdAt: string;
};

export type NotificationRow = {
  id: number;
  dedupeKey: string;
  eventId: string | null;
  recipientE164: string;
  type: string;
  body: string;
  status: NotificationStatus;
  attempts: number;
  nextAttemptAt: string | null;
};

export class ControllerStore {
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    const applied = new Set(
      (this.db.prepare('SELECT version FROM schema_migrations').all() as Row[]).map((r) => Number(r['version'])),
    );
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      this.db.exec('BEGIN');
      try {
        this.db.exec(m.sql);
        this.db
          .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(m.version, nowIso());
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  /** Consistent file-level backup via VACUUM INTO. Destination must not exist. */
  backup(destPath: string): string {
    const dest = path.resolve(destPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest)) throw new Error(`Backup destination already exists: ${dest}`);
    const escaped = dest.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
    return dest;
  }

  // --- system state -------------------------------------------------------
  getState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM system_state WHERE key = ?').get(key) as Row | undefined;
    return row ? String(row['value']) : null;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO system_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, nowIso());
  }

  isPaused(): boolean {
    return this.getState('automation_state') === 'paused';
  }

  wellfoundPaused(): boolean {
    return this.getState('wellfound_automation_state') === 'paused';
  }

  // --- admins -------------------------------------------------------------
  syncAdmins(admins: string[]): void {
    const now = nowIso();
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE admins SET active = 0, updated_at = ? WHERE active = 1').run(now);
      const upsert = this.db.prepare(
        `INSERT INTO admins (phone_e164, role, active, created_at, updated_at) VALUES (?, 'admin', 1, ?, ?)
         ON CONFLICT(phone_e164) DO UPDATE SET active = 1, updated_at = excluded.updated_at`,
      );
      for (const phone of admins) upsert.run(phone, now, now);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  isAdmin(phoneE164: string | null): boolean {
    if (!phoneE164) return false;
    const row = this.db
      .prepare('SELECT id FROM admins WHERE phone_e164 = ? AND active = 1')
      .get(phoneE164) as Row | undefined;
    return !!row;
  }

  // --- audit --------------------------------------------------------------
  audit(action: string, result: string, opts: { actor?: string | null; target?: string | null; metadata?: unknown } = {}): void {
    this.db
      .prepare('INSERT INTO audit_log (actor, action, target, result, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        opts.actor ?? null,
        action,
        opts.target ?? null,
        result,
        opts.metadata == null ? null : JSON.stringify(opts.metadata),
        nowIso(),
      );
  }

  // --- inbound ------------------------------------------------------------
  /** Returns true when newly inserted; false for a duplicate provider message id. */
  insertInbound(msg: {
    providerMessageId: string;
    senderRaw?: string | null;
    senderE164?: string | null;
    chatId?: string | null;
    text?: string | null;
    receivedAt?: string | null;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO inbound_messages (provider_message_id, sender_raw, sender_e164, chat_id, body, received_at, processing_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'received', ?)
         ON CONFLICT(provider_message_id) DO NOTHING`,
      )
      .run(
        msg.providerMessageId,
        msg.senderRaw ?? null,
        msg.senderE164 ?? null,
        msg.chatId ?? null,
        msg.text ?? null,
        msg.receivedAt ?? null,
        nowIso(),
      );
    return Number(res.changes) > 0;
  }

  /** Backfill the resolved sender E.164 (e.g. after LID resolution) on the deduped inbound row. */
  setInboundSender(providerMessageId: string, senderE164: string): void {
    this.db.prepare('UPDATE inbound_messages SET sender_e164 = ? WHERE provider_message_id = ?').run(senderE164, providerMessageId);
  }

  // --- LID mappings (authoritative WAHA resolutions only) ----------------
  getLidMapping(lid: string): { phoneE164: string; source: string; resolvedAt: string } | null {
    const row = this.db.prepare('SELECT phone_e164, source, resolved_at FROM lid_mappings WHERE lid = ?').get(lid) as Row | undefined;
    if (!row) return null;
    return { phoneE164: String(row['phone_e164']), source: String(row['source']), resolvedAt: String(row['resolved_at']) };
  }

  putLidMapping(lid: string, phoneE164: string, source: string): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO lid_mappings (lid, phone_e164, source, resolved_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(lid) DO UPDATE SET phone_e164 = excluded.phone_e164, source = excluded.source, updated_at = excluded.updated_at`,
      )
      .run(lid, phoneE164, source, now, now);
  }

  setInboundStatus(providerMessageId: string, status: string, commandType?: string | null): void {
    this.db
      .prepare('UPDATE inbound_messages SET processing_status = ?, command_type = COALESCE(?, command_type) WHERE provider_message_id = ?')
      .run(status, commandType ?? null, providerMessageId);
  }

  // --- Wellfound events ---------------------------------------------------
  insertWellfoundEvent(e: { eventId: string; eventType: string; occurredAt: string; payload: unknown }): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO wellfound_events (event_id, event_type, occurred_at, payload_json, processing_status, created_at)
         VALUES (?, ?, ?, ?, 'received', ?)
         ON CONFLICT(event_id) DO NOTHING`,
      )
      .run(e.eventId, e.eventType, e.occurredAt, JSON.stringify(e.payload), nowIso());
    return Number(res.changes) > 0;
  }

  setEventStatus(eventId: string, status: string): void {
    this.db.prepare('UPDATE wellfound_events SET processing_status = ? WHERE event_id = ?').run(status, eventId);
  }

  // --- applications -------------------------------------------------------
  upsertApplication(
    snap: ApplicationSnapshot,
    opts: { approvalStatus?: ApprovalStatus; approvalRequestedAt?: string | null; preparedAt?: string | null } = {},
  ): ApplicationRow {
    const now = nowIso();
    const existing = this.getApplication(snap.applicationId);
    const approvalStatus = opts.approvalStatus ?? existing?.approvalStatus ?? 'NOT_REQUESTED';
    const approvalRequestedAt =
      opts.approvalRequestedAt ?? (opts.approvalStatus === 'PENDING' ? now : existing?.approvalRequestedAt ?? null);
    const preparedAt = opts.preparedAt ?? snap.preparedAt ?? existing?.preparedAt ?? null;
    const blockers = snap.blockers ?? [];
    this.db
      .prepare(
        `INSERT INTO applications (
           application_id, job_id, company, role, url, verdict, jd_hash, prepared_jd_hash,
           resume_name, resume_source, resume_verification, cover_letter_present, cover_letter_name,
           blockers_json, application_status, approval_status, approval_requested_at, prepared_at,
           submitted_at, session_valid, snapshot_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(application_id) DO UPDATE SET
           job_id = excluded.job_id, company = excluded.company, role = excluded.role, url = excluded.url,
           verdict = excluded.verdict, jd_hash = excluded.jd_hash, prepared_jd_hash = excluded.prepared_jd_hash,
           resume_name = excluded.resume_name, resume_source = excluded.resume_source,
           resume_verification = excluded.resume_verification,
           cover_letter_present = excluded.cover_letter_present, cover_letter_name = excluded.cover_letter_name,
           blockers_json = excluded.blockers_json, application_status = excluded.application_status,
           approval_status = excluded.approval_status, approval_requested_at = excluded.approval_requested_at,
           prepared_at = excluded.prepared_at, submitted_at = excluded.submitted_at,
           session_valid = excluded.session_valid, snapshot_json = excluded.snapshot_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        snap.applicationId,
        snap.jobId ?? snap.applicationId,
        snap.company ?? null,
        snap.role ?? null,
        snap.jobUrl ?? null,
        snap.fitVerdict ?? null,
        snap.jdHash ?? null,
        snap.preparedJdHash ?? null,
        snap.resume?.name ?? snap.resume?.path ?? null,
        snap.resume?.source ?? null,
        snap.resume?.verification ?? null,
        snap.coverLetter?.present == null ? null : snap.coverLetter.present ? 1 : 0,
        snap.coverLetter?.name ?? null,
        JSON.stringify(blockers),
        snap.applicationStatus ?? null,
        approvalStatus,
        approvalRequestedAt,
        preparedAt,
        snap.submittedAt ?? null,
        snap.sessionValid == null ? null : snap.sessionValid ? 1 : 0,
        JSON.stringify(snap),
        existing?.createdAt ?? now,
        now,
      );
    const row = this.getApplication(snap.applicationId);
    if (!row) throw new Error(`Failed to persist application ${snap.applicationId}`);
    return row;
  }

  private mapApplication(row: Row): ApplicationRow {
    let snapshot: ApplicationSnapshot | null = null;
    try {
      snapshot = row['snapshot_json'] ? (JSON.parse(String(row['snapshot_json'])) as ApplicationSnapshot) : null;
    } catch {
      snapshot = null;
    }
    let blockers: string[] = [];
    try {
      blockers = JSON.parse(String(row['blockers_json'] ?? '[]')) as string[];
    } catch {
      blockers = [];
    }
    return {
      applicationId: String(row['application_id']),
      jobId: str(row, 'job_id'),
      company: str(row, 'company'),
      role: str(row, 'role'),
      url: str(row, 'url'),
      verdict: str(row, 'verdict'),
      jdHash: str(row, 'jd_hash'),
      preparedJdHash: str(row, 'prepared_jd_hash'),
      resumeName: str(row, 'resume_name'),
      resumeSource: str(row, 'resume_source'),
      resumeVerification: str(row, 'resume_verification'),
      coverLetterPresent: num(row, 'cover_letter_present') == null ? null : num(row, 'cover_letter_present') === 1,
      coverLetterName: str(row, 'cover_letter_name'),
      blockers,
      applicationStatus: str(row, 'application_status'),
      approvalStatus: String(row['approval_status']) as ApprovalStatus,
      approvalRequestedAt: str(row, 'approval_requested_at'),
      preparedAt: str(row, 'prepared_at'),
      submittedAt: str(row, 'submitted_at'),
      sessionValid: num(row, 'session_valid') == null ? null : num(row, 'session_valid') === 1,
      snapshot,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    };
  }

  getApplication(applicationId: string): ApplicationRow | null {
    const row = this.db
      .prepare('SELECT * FROM applications WHERE application_id = ? OR job_id = ? ORDER BY (application_id = ?) DESC LIMIT 1')
      .get(applicationId, applicationId, applicationId) as Row | undefined;
    return row ? this.mapApplication(row) : null;
  }

  listApplications(opts: { approvalStatus?: ApprovalStatus; limit?: number } = {}): ApplicationRow[] {
    const limit = Math.min(500, Math.max(1, opts.limit ?? 50));
    const rows = (
      opts.approvalStatus
        ? this.db
            .prepare('SELECT * FROM applications WHERE approval_status = ? ORDER BY updated_at DESC LIMIT ?')
            .all(opts.approvalStatus, limit)
        : this.db.prepare('SELECT * FROM applications ORDER BY updated_at DESC LIMIT ?').all(limit)
    ) as Row[];
    return rows.map((r) => this.mapApplication(r));
  }

  setApprovalStatus(applicationId: string, status: ApprovalStatus): void {
    this.db
      .prepare('UPDATE applications SET approval_status = ?, updated_at = ? WHERE application_id = ?')
      .run(status, nowIso(), applicationId);
  }

  /**
   * Atomic single-winner claim: only one APPROVE delivery may move an
   * application PENDING -> SUBMITTING. Returns true for the winner.
   */
  claimApproval(applicationId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE applications SET approval_status = 'SUBMITTING', updated_at = ?
         WHERE application_id = ? AND approval_status IN ('PENDING', 'APPROVED')`,
      )
      .run(nowIso(), applicationId);
    return Number(res.changes) > 0;
  }

  markSubmitted(applicationId: string, submittedAt: string): void {
    this.db
      .prepare(
        `UPDATE applications SET approval_status = 'SUBMITTED', application_status = 'submitted',
           submitted_at = ?, updated_at = ? WHERE application_id = ?`,
      )
      .run(submittedAt, nowIso(), applicationId);
  }

  insertApprovalAudit(a: {
    applicationId: string;
    decision: string;
    adminPhone?: string | null;
    inboundMessageId?: string | null;
    validationSnapshot?: unknown;
    result: string;
  }): number {
    const res = this.db
      .prepare(
        'INSERT INTO approval_audit (application_id, decision, admin_phone, inbound_message_id, validation_snapshot_json, result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        a.applicationId,
        a.decision,
        a.adminPhone ?? null,
        a.inboundMessageId ?? null,
        a.validationSnapshot == null ? null : JSON.stringify(a.validationSnapshot),
        a.result,
        nowIso(),
      );
    return Number(res.lastInsertRowid);
  }

  // --- jobs ---------------------------------------------------------------
  upsertJob(j: JobRow): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO jobs (job_id, company, role, url, verdict, jd_hash, fit_score, discovered_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           company = COALESCE(excluded.company, jobs.company), role = COALESCE(excluded.role, jobs.role),
           url = COALESCE(excluded.url, jobs.url), verdict = COALESCE(excluded.verdict, jobs.verdict),
           jd_hash = COALESCE(excluded.jd_hash, jobs.jd_hash),
           fit_score = COALESCE(excluded.fit_score, jobs.fit_score), updated_at = excluded.updated_at`,
      )
      .run(j.jobId, j.company, j.role, j.url, j.verdict, j.jdHash, j.fitScore ?? null, j.discoveredAt, now, now);
  }

  listRecentJobs(limit: number): JobRow[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs ORDER BY discovered_at DESC, id DESC LIMIT ?')
      .all(Math.min(100, Math.max(1, limit))) as Row[];
    return rows.map((r) => ({
      jobId: String(r['job_id']),
      company: str(r, 'company'),
      role: str(r, 'role'),
      url: str(r, 'url'),
      verdict: str(r, 'verdict'),
      jdHash: str(r, 'jd_hash'),
      fitScore: num(r, 'fit_score'),
      discoveredAt: String(r['discovered_at']),
    }));
  }

  // --- questions ----------------------------------------------------------
  insertQuestion(q: {
    questionId: string;
    prompt: string;
    context?: string | null;
    answerType?: string | null;
    options?: string[] | null;
    expiresAt?: string | null;
  }): boolean {
    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO candidate_questions (question_id, prompt, context, answer_type, options_json, status, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)
         ON CONFLICT(question_id) DO NOTHING`,
      )
      .run(q.questionId, q.prompt, q.context ?? null, q.answerType ?? null, q.options ? JSON.stringify(q.options) : null, q.expiresAt ?? null, now, now);
    return Number(res.changes) > 0;
  }

  getQuestion(questionId: string): QuestionRow | null {
    const row = this.db.prepare('SELECT * FROM candidate_questions WHERE question_id = ?').get(questionId) as Row | undefined;
    if (!row) return null;
    let options: string[] | null = null;
    try {
      options = row['options_json'] ? (JSON.parse(String(row['options_json'])) as string[]) : null;
    } catch {
      options = null;
    }
    return {
      questionId: String(row['question_id']),
      prompt: String(row['prompt']),
      context: str(row, 'context'),
      answerType: str(row, 'answer_type'),
      options,
      status: String(row['status']) as QuestionStatus,
      expiresAt: str(row, 'expires_at'),
      createdAt: String(row['created_at']),
    };
  }

  listOpenQuestions(): QuestionRow[] {
    const rows = this.db
      .prepare("SELECT question_id FROM candidate_questions WHERE status IN ('OPEN', 'NEEDS_CLARIFICATION') ORDER BY created_at ASC LIMIT 50")
      .all() as Row[];
    return rows.map((r) => this.getQuestion(String(r['question_id']))!).filter(Boolean);
  }

  setQuestionStatus(questionId: string, status: QuestionStatus): void {
    this.db
      .prepare('UPDATE candidate_questions SET status = ?, updated_at = ? WHERE question_id = ?')
      .run(status, nowIso(), questionId);
  }

  expireQuestions(now: Date = new Date()): number {
    const res = this.db
      .prepare(
        `UPDATE candidate_questions SET status = 'EXPIRED', updated_at = ?
         WHERE status IN ('OPEN', 'NEEDS_CLARIFICATION') AND expires_at IS NOT NULL AND expires_at < ?`,
      )
      .run(nowIso(), now.toISOString());
    return Number(res.changes);
  }

  insertAnswer(a: {
    questionId: string;
    answer: string;
    factType?: string | null;
    confirmedBy?: string | null;
    confirmedAt: string;
    provenance?: string | null;
    delivered?: boolean;
  }): void {
    this.db
      .prepare(
        'INSERT INTO candidate_answers (question_id, answer, fact_type, confirmed_by, confirmed_at, provenance, delivered, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(a.questionId, a.answer, a.factType ?? null, a.confirmedBy ?? null, a.confirmedAt, a.provenance ?? null, a.delivered ? 1 : 0, nowIso());
  }

  setAnswerDelivered(questionId: string, delivered: boolean): void {
    this.db.prepare('UPDATE candidate_answers SET delivered = ? WHERE question_id = ?').run(delivered ? 1 : 0, questionId);
  }

  // --- notifications ------------------------------------------------------
  enqueueNotification(n: {
    dedupeKey: string;
    eventId?: string | null;
    recipientE164: string;
    type: string;
    body: string;
  }): boolean {
    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO outbound_notifications (dedupe_key, event_id, recipient_e164, type, body, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'QUEUED', 0, ?, ?, ?)
         ON CONFLICT(dedupe_key) DO NOTHING`,
      )
      .run(n.dedupeKey, n.eventId ?? null, n.recipientE164, n.type, n.body, now, now, now);
    return Number(res.changes) > 0;
  }

  dueNotifications(now: Date = new Date(), limit = 20): NotificationRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbound_notifications
         WHERE status IN ('QUEUED', 'RETRYING') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY id ASC LIMIT ?`,
      )
      .all(now.toISOString(), limit) as Row[];
    return rows.map((r) => ({
      id: Number(r['id']),
      dedupeKey: String(r['dedupe_key']),
      eventId: str(r, 'event_id'),
      recipientE164: String(r['recipient_e164']),
      type: String(r['type']),
      body: String(r['body']),
      status: String(r['status']) as NotificationStatus,
      attempts: Number(r['attempts']),
      nextAttemptAt: str(r, 'next_attempt_at'),
    }));
  }

  markNotificationSending(id: number, attempts: number): boolean {
    return this.db.prepare(`UPDATE outbound_notifications SET status = 'SENDING', updated_at = ?
      WHERE id = ? AND attempts = ? AND status IN ('QUEUED', 'RETRYING')`).run(nowIso(), id, attempts).changes === 1;
  }

  markNotificationSent(id: number, providerMessageId: string | null): void {
    this.db
      .prepare("UPDATE outbound_notifications SET status = 'SENT', provider_message_id = ?, updated_at = ? WHERE id = ?")
      .run(providerMessageId, nowIso(), id);
  }

  markNotificationRetry(id: number, attempts: number, nextAttemptAt: string, error: string): void {
    this.db
      .prepare("UPDATE outbound_notifications SET status = 'RETRYING', attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .run(attempts, nextAttemptAt, error.slice(0, 500), nowIso(), id);
  }

  markNotificationDead(id: number, attempts: number, error: string): void {
    this.db
      .prepare("UPDATE outbound_notifications SET status = 'DEAD_LETTER', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .run(attempts, error.slice(0, 500), nowIso(), id);
  }

  // --- employer updates ---------------------------------------------------
  insertEmployerUpdate(e: {
    eventId: string;
    applicationId?: string | null;
    company?: string | null;
    role?: string | null;
    updateType?: string | null;
    excerpt?: string | null;
    confidence?: number | null;
    evidenceRef?: string | null;
    verified: boolean;
    detectedAt?: string | null;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO employer_updates (event_id, application_id, company, role, update_type, excerpt, confidence, evidence_ref, verified, detected_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_id) DO NOTHING`,
      )
      .run(
        e.eventId,
        e.applicationId ?? null,
        e.company ?? null,
        e.role ?? null,
        e.updateType ?? null,
        e.excerpt ?? null,
        e.confidence ?? null,
        e.evidenceRef ?? null,
        e.verified ? 1 : 0,
        e.detectedAt ?? null,
        nowIso(),
      );
    return Number(res.changes) > 0;
  }

  // --- reporting ------------------------------------------------------------
  reportCounts(startIso: string, endIso: string): {
    jobsDiscovered: number;
    verdictApply: number;
    verdictStretch: number;
    verdictSkip: number;
    verdictUnknown: number;
    incompleteJd: number;
    prepared: number;
    approved: number;
    submitted: number;
    blocked: number;
    failed: number;
    employerUpdates: number;
    eventsProcessed: number;
  } {
    const one = (sql: string, ...params: (string | number | null)[]) => {
      const row = this.db.prepare(sql).get(...params) as Row | undefined;
      return row ? Number(Object.values(row)[0]) : 0;
    };
    const jobsDiscovered = one('SELECT COUNT(*) AS c FROM jobs WHERE discovered_at >= ? AND discovered_at < ?', startIso, endIso);
    const byVerdict = (v: string | null) =>
      v == null
        ? one(
            'SELECT COUNT(*) AS c FROM jobs WHERE verdict IS NULL AND discovered_at >= ? AND discovered_at < ?',
            startIso,
            endIso,
          )
        : one('SELECT COUNT(*) AS c FROM jobs WHERE verdict = ? AND discovered_at >= ? AND discovered_at < ?', v, startIso, endIso);
    return {
      jobsDiscovered,
      verdictApply: byVerdict('APPLY'),
      verdictStretch: byVerdict('STRETCH'),
      verdictSkip: byVerdict('SKIP'),
      verdictUnknown: byVerdict(null),
      incompleteJd: one(
        "SELECT COUNT(*) AS c FROM jobs WHERE (jd_hash IS NULL OR jd_hash = '') AND discovered_at >= ? AND discovered_at < ?",
        startIso,
        endIso,
      ),
      prepared: one(
        'SELECT COUNT(*) AS c FROM applications WHERE prepared_at >= ? AND prepared_at < ?',
        startIso,
        endIso,
      ),
      approved: one(
        "SELECT COUNT(*) AS c FROM approval_audit WHERE decision = 'APPROVE' AND created_at >= ? AND created_at < ?",
        startIso,
        endIso,
      ),
      submitted: one('SELECT COUNT(*) AS c FROM applications WHERE submitted_at >= ? AND submitted_at < ?', startIso, endIso),
      blocked: one(
        "SELECT COUNT(*) AS c FROM applications WHERE application_status = 'blocked' AND updated_at >= ? AND updated_at < ?",
        startIso,
        endIso,
      ),
      failed: one(
        "SELECT COUNT(*) AS c FROM applications WHERE application_status IN ('failed') AND updated_at >= ? AND updated_at < ?",
        startIso,
        endIso,
      ),
      employerUpdates: one(
        'SELECT COUNT(*) AS c FROM employer_updates WHERE created_at >= ? AND created_at < ?',
        startIso,
        endIso,
      ),
      eventsProcessed: one(
        'SELECT COUNT(*) AS c FROM wellfound_events WHERE occurred_at >= ? AND occurred_at < ?',
        startIso,
        endIso,
      ),
    };
  }

  countPendingApprovals(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS c FROM applications WHERE approval_status = 'PENDING'")
      .get() as Row | undefined;
    return row ? Number(row['c']) : 0;
  }

  countOpenQuestions(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS c FROM candidate_questions WHERE status IN ('OPEN', 'NEEDS_CLARIFICATION')")
      .get() as Row | undefined;
    return row ? Number(row['c']) : 0;
  }
}
