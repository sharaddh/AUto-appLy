import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDir, nowIso } from '../utils/helpers.js';
import { extractCompanyFromTitle, resolveCompanyName } from '../utils/companyName.js';

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 3000;

CREATE TABLE IF NOT EXISTS controller_reviews (
  id TEXT PRIMARY KEY,
  job_id INTEGER NOT NULL,
  prepared_at TEXT NOT NULL,
  expires INTEGER NOT NULL,
  heartbeat INTEGER NOT NULL,
  request_key TEXT UNIQUE,
  message_id TEXT UNIQUE,
  approval TEXT,
  result TEXT
);
CREATE INDEX IF NOT EXISTS review_job ON controller_reviews(job_id, prepared_at);
CREATE TABLE IF NOT EXISTS controller_answers (
  question_id TEXT PRIMARY KEY, payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL DEFAULT 'wellfound',
  job_key TEXT NOT NULL UNIQUE,
  wellfound_id TEXT,
  url TEXT NOT NULL,
  apply_url TEXT,
  company_name TEXT,
  title TEXT,
  location TEXT,
  remote_type TEXT,
  salary_min INTEGER,
  salary_max INTEGER,
  salary_text TEXT,
  job_type TEXT,
  experience_text TEXT,
  description TEXT,
  tags_json TEXT,
  source_query TEXT,
  discovered_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  raw_json TEXT
);

CREATE TABLE IF NOT EXISTS job_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL UNIQUE,
  score INTEGER NOT NULL,
  eligible INTEGER NOT NULL DEFAULT 0,
  reasons_json TEXT,
  breakdown_json TEXT,
  scored_at TEXT NOT NULL,
  FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL UNIQUE,
  status TEXT NOT NULL,
  mode TEXT,
  cover_letter TEXT,
  answers_json TEXT,
  resume_path TEXT,
  error TEXT,
  confirmation_required INTEGER NOT NULL DEFAULT 1,
  confirmed_by_human INTEGER NOT NULL DEFAULT 0,
  prepared_at TEXT,
  submitted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS application_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id INTEGER,
  job_id INTEGER,
  event_type TEXT NOT NULL,
  message TEXT,
  meta_json TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY(application_id) REFERENCES applications(id) ON DELETE CASCADE,
  FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS resume_artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL,
  jd_hash TEXT NOT NULL,
  pipeline_mode TEXT,
  status TEXT NOT NULL,
  output_dir TEXT,
  resume_tex_path TEXT,
  resume_pdf_path TEXT,
  cover_letter_path TEXT,
  report_path TEXT,
  manifest_path TEXT,
  error TEXT,
  generated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(job_id, jd_hash),
  FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_type TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  stats_json TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_platform_job_key ON jobs(platform, job_key);
CREATE INDEX IF NOT EXISTS idx_jobs_discovered_at ON jobs(discovered_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_last_seen_at ON jobs(last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_scores_score ON job_scores(score DESC);
CREATE INDEX IF NOT EXISTS idx_apps_status ON applications(status);
CREATE INDEX IF NOT EXISTS idx_apps_submitted_at ON applications(submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_created_at ON application_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_job_id ON resume_artifacts(job_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_status ON resume_artifacts(status);
`;

export class Store {
  constructor(dbPath) {
    ensureDir(path.dirname(dbPath));
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA_SQL);
    this._migrate();
    this._prepare();
  }

  _migrate() {
    // Additive migrations for existing DBs.
    const columns = [
      ["source_type", "TEXT"],           // 'generated' | 'reused_existing'
      ["source_resume_path", "TEXT"],    // original existing resume path when reused
      ["selected_resume_path", "TEXT"],  // actual file chosen for application upload
      ["selected_resume_format", "TEXT"],// pdf/docx/tex
      ["selection_reason", "TEXT"],      // human-readable reason
      ["selection_meta_json", "TEXT"],   // scores/candidates
      ["available_files_json", "TEXT"],  // all available artifact/resume files
      ["resume_docx_path", "TEXT"],
      ["fit_verdict", "TEXT"],           // APPLY / STRETCH / SKIP
      ["fit_reasons_json", "TEXT"],
      ["fit_metrics_json", "TEXT"],
      ["fit_report_json", "TEXT"]
    ];
    for (const [name, type] of columns) {
      try { this.db.exec(`ALTER TABLE resume_artifacts ADD COLUMN ${name} ${type}`); } catch { /* exists */ }
    }
    // Controller integration outbox (Phase 1): durable queue of events for the
    // WhatsApp Controller. Additive only; rows are never deleted by the flusher
    // (delivered_at marks completion; exhausted rows are kept for inspection).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS controller_outbox (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        delivered_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_controller_outbox_due ON controller_outbox(delivered_at, next_attempt_at, created_at);
    `);
    this._backfillCompanyNames();
  }

  // Legacy rows discovered before title-fallback extraction may have a null
  // company_name while the title embeds it ("<Role> at <Company>"). Backfill
  // only from that unambiguous title pattern; leave uncertain rows null.
  _backfillCompanyNames() {
    try {
      const rows = this.db.prepare('SELECT id, title FROM jobs WHERE company_name IS NULL OR company_name = \'\'').all();
      const update = this.db.prepare('UPDATE jobs SET company_name = ? WHERE id = ?');
      for (const row of rows) {
        const company = extractCompanyFromTitle(row.title);
        if (company) update.run(company, row.id);
      }
    } catch { /* jobs table may not exist on brand-new DBs during schema creation order */ }
  }

  _prepare() {
    this.stmts = {
      upsertJob: this.db.prepare(`
        INSERT INTO jobs (
          platform, job_key, wellfound_id, url, apply_url, company_name, title, location, remote_type,
          salary_min, salary_max, salary_text, job_type, experience_text, description, tags_json,
          source_query, discovered_at, last_seen_at, raw_json
        ) VALUES (
          @platform, @job_key, @wellfound_id, @url, @apply_url, @company_name, @title, @location, @remote_type,
          @salary_min, @salary_max, @salary_text, @job_type, @experience_text, @description, @tags_json,
          @source_query, @discovered_at, @last_seen_at, @raw_json
        )
        ON CONFLICT(job_key) DO UPDATE SET
          wellfound_id=COALESCE(excluded.wellfound_id, jobs.wellfound_id),
          url=excluded.url,
          apply_url=COALESCE(excluded.apply_url, jobs.apply_url),
          company_name=COALESCE(excluded.company_name, jobs.company_name),
          title=COALESCE(excluded.title, jobs.title),
          location=COALESCE(excluded.location, jobs.location),
          remote_type=COALESCE(excluded.remote_type, jobs.remote_type),
          salary_min=COALESCE(excluded.salary_min, jobs.salary_min),
          salary_max=COALESCE(excluded.salary_max, jobs.salary_max),
          salary_text=COALESCE(excluded.salary_text, jobs.salary_text),
          job_type=COALESCE(excluded.job_type, jobs.job_type),
          experience_text=COALESCE(excluded.experience_text, jobs.experience_text),
          description=CASE
            WHEN excluded.description IS NOT NULL AND length(excluded.description) > length(COALESCE(jobs.description, ''))
              THEN excluded.description
            ELSE jobs.description
          END,
          tags_json=CASE
            WHEN excluded.tags_json IS NOT NULL AND excluded.tags_json != '[]' THEN excluded.tags_json
            ELSE jobs.tags_json
          END,
          source_query=COALESCE(excluded.source_query, jobs.source_query),
          last_seen_at=excluded.last_seen_at,
          raw_json=COALESCE(excluded.raw_json, jobs.raw_json)
      `),
      getJobByKey: this.db.prepare('SELECT * FROM jobs WHERE job_key = ?'),
      getJobById: this.db.prepare('SELECT * FROM jobs WHERE id = ?'),
      getScoreByJobId: this.db.prepare('SELECT * FROM job_scores WHERE job_id = ?'),
      upsertScore: this.db.prepare(`
        INSERT INTO job_scores (job_id, score, eligible, reasons_json, breakdown_json, scored_at)
        VALUES (@job_id, @score, @eligible, @reasons_json, @breakdown_json, @scored_at)
        ON CONFLICT(job_id) DO UPDATE SET
          score=excluded.score,
          eligible=excluded.eligible,
          reasons_json=excluded.reasons_json,
          breakdown_json=excluded.breakdown_json,
          scored_at=excluded.scored_at
      `),
      getApplicationByJobId: this.db.prepare('SELECT * FROM applications WHERE job_id = ?'),
      insertApplication: this.db.prepare(`
        INSERT INTO applications (
          job_id, status, mode, cover_letter, answers_json, resume_path, error,
          confirmation_required, confirmed_by_human, prepared_at, submitted_at, created_at, updated_at
        ) VALUES (
          @job_id, @status, @mode, @cover_letter, @answers_json, @resume_path, @error,
          @confirmation_required, @confirmed_by_human, @prepared_at, @submitted_at, @created_at, @updated_at
        )
      `),
      updateApplication: this.db.prepare(`
        UPDATE applications SET
          status=@status,
          mode=@mode,
          cover_letter=@cover_letter,
          answers_json=@answers_json,
          resume_path=@resume_path,
          error=@error,
          confirmation_required=@confirmation_required,
          confirmed_by_human=@confirmed_by_human,
          prepared_at=@prepared_at,
          submitted_at=@submitted_at,
          updated_at=@updated_at
        WHERE job_id=@job_id
      `),
      insertEvent: this.db.prepare(`
        INSERT INTO application_events (application_id, job_id, event_type, message, meta_json, created_at)
        VALUES (@application_id, @job_id, @event_type, @message, @meta_json, @created_at)
      `),
      insertRun: this.db.prepare(`
        INSERT INTO runs (run_type, status, started_at, finished_at, stats_json, error)
        VALUES (@run_type, @status, @started_at, @finished_at, @stats_json, @error)
      `),
      finishRun: this.db.prepare(`
        UPDATE runs SET status=@status, finished_at=@finished_at, stats_json=@stats_json, error=@error WHERE id=@id
      `),
      getResumeArtifactByJobAndHash: this.db.prepare('SELECT * FROM resume_artifacts WHERE job_id = ? AND jd_hash = ?'),
      getLatestResumeArtifactByJobId: this.db.prepare('SELECT * FROM resume_artifacts WHERE job_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1'),
      insertResumeArtifact: this.db.prepare(`
        INSERT INTO resume_artifacts (
          job_id, jd_hash, pipeline_mode, status, output_dir, resume_tex_path, resume_pdf_path,
          cover_letter_path, report_path, manifest_path, error, generated_at, created_at, updated_at,
          source_type, source_resume_path, selected_resume_path, selected_resume_format, selection_reason, selection_meta_json, available_files_json, resume_docx_path,
          fit_verdict, fit_reasons_json, fit_metrics_json, fit_report_json
        ) VALUES (
          @job_id, @jd_hash, @pipeline_mode, @status, @output_dir, @resume_tex_path, @resume_pdf_path,
          @cover_letter_path, @report_path, @manifest_path, @error, @generated_at, @created_at, @updated_at,
          @source_type, @source_resume_path, @selected_resume_path, @selected_resume_format, @selection_reason, @selection_meta_json, @available_files_json, @resume_docx_path,
          @fit_verdict, @fit_reasons_json, @fit_metrics_json, @fit_report_json
        )
      `),
      updateResumeArtifact: this.db.prepare(`
        UPDATE resume_artifacts SET
          pipeline_mode=@pipeline_mode,
          status=@status,
          output_dir=@output_dir,
          resume_tex_path=@resume_tex_path,
          resume_pdf_path=@resume_pdf_path,
          cover_letter_path=@cover_letter_path,
          report_path=@report_path,
          manifest_path=@manifest_path,
          error=@error,
          generated_at=@generated_at,
          updated_at=@updated_at,
          source_type=@source_type,
          source_resume_path=@source_resume_path,
          selected_resume_path=@selected_resume_path,
          selected_resume_format=@selected_resume_format,
          selection_reason=@selection_reason,
          selection_meta_json=@selection_meta_json,
          available_files_json=@available_files_json,
          resume_docx_path=@resume_docx_path,
          fit_verdict=@fit_verdict,
          fit_reasons_json=@fit_reasons_json,
          fit_metrics_json=@fit_metrics_json,
          fit_report_json=@fit_report_json
        WHERE job_id=@job_id AND jd_hash=@jd_hash
      `)
    };
  }

  close() {
    this.db.close();
  }

  upsertJob(job) {
    const now = nowIso();
    const resolvedCompany = resolveCompanyName({ company: job.company || job.company_name || null, title: job.title || null }).company;
    const record = {
      platform: 'wellfound',
      job_key: job.jobKey || job.job_key,
      wellfound_id: job.wellfoundId || job.wellfound_id || null,
      url: job.url,
      apply_url: job.applyUrl || job.apply_url || job.url,
      company_name: resolvedCompany,
      title: job.title || null,
      location: job.location || null,
      remote_type: job.remoteType || null,
      salary_min: job.salaryMin ?? null,
      salary_max: job.salaryMax ?? null,
      salary_text: job.salaryText || null,
      job_type: job.jobType || null,
      experience_text: job.experienceText || null,
      description: job.description || null,
      tags_json: JSON.stringify(job.tags || []),
      source_query: job.sourceQuery || null,
      discovered_at: job.discoveredAt || now,
      last_seen_at: now,
      raw_json: job.raw ? JSON.stringify(job.raw) : null
    };
    this.stmts.upsertJob.run(record);
    return this.stmts.getJobByKey.get(record.job_key);
  }

  saveJobs(jobs) {
    const results = [];
    this.db.exec('BEGIN');
    try {
      for (const job of jobs) results.push(this.upsertJob(job));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return results;
  }

  saveScore({ jobId, score, eligible, reasons, breakdown }) {
    this.stmts.upsertScore.run({
      job_id: jobId,
      score,
      eligible: eligible ? 1 : 0,
      reasons_json: JSON.stringify(reasons || []),
      breakdown_json: JSON.stringify(breakdown || {}),
      scored_at: nowIso()
    });
    return this.stmts.getScoreByJobId.get(jobId);
  }

  getJobByKey(jobKey) {
    return this.stmts.getJobByKey.get(jobKey);
  }

  getJobById(id) {
    return this.stmts.getJobById.get(id);
  }

  getScoreByJobId(jobId) {
    return this.stmts.getScoreByJobId.get(jobId);
  }

  getApplicationByJobId(jobId) {
    return this.stmts.getApplicationByJobId.get(jobId);
  }

  getResumeArtifactByJobAndHash(jobId, jdHash) {
    return this.stmts.getResumeArtifactByJobAndHash.get(jobId, jdHash);
  }

  getLatestResumeArtifactByJobId(jobId) {
    return this.stmts.getLatestResumeArtifactByJobId.get(jobId);
  }

  upsertResumeArtifact(record) {
    const now = nowIso();
    const existing = this.getResumeArtifactByJobAndHash(record.jobId, record.jdHash);
    const payload = {
      job_id: record.jobId,
      jd_hash: record.jdHash,
      pipeline_mode: record.pipelineMode || null,
      status: record.status,
      output_dir: record.outputDir || null,
      resume_tex_path: record.resumeTexPath || null,
      resume_pdf_path: record.resumePdfPath || null,
      cover_letter_path: record.coverLetterPath || null,
      report_path: record.reportPath || null,
      manifest_path: record.manifestPath || null,
      error: record.error || null,
      generated_at: record.generatedAt || null,
      updated_at: now,
      source_type: record.sourceType || null,
      source_resume_path: record.sourceResumePath || null,
      selected_resume_path: record.selectedResumePath || null,
      selected_resume_format: record.selectedResumeFormat || null,
      selection_reason: record.selectionReason || null,
      selection_meta_json: record.selectionMeta ? JSON.stringify(record.selectionMeta) : (record.selectionMetaJson || null),
      available_files_json: record.availableFiles ? JSON.stringify(record.availableFiles) : (record.availableFilesJson || null),
      resume_docx_path: record.resumeDocxPath || null,
      fit_verdict: record.fitVerdict || null,
      fit_reasons_json: record.fitReasons ? JSON.stringify(record.fitReasons) : (record.fitReasonsJson || null),
      fit_metrics_json: record.fitMetrics ? JSON.stringify(record.fitMetrics) : (record.fitMetricsJson || null),
      fit_report_json: record.fitReportJson ? JSON.stringify(record.fitReportJson) : (record.fitReportJsonRaw || (record.fitReport ? JSON.stringify(record.fitReport) : null))
    };
    if (existing) {
      this.stmts.updateResumeArtifact.run(payload);
    } else {
      this.stmts.insertResumeArtifact.run({ ...payload, created_at: now });
    }
    return this.getResumeArtifactByJobAndHash(record.jobId, record.jdHash);
  }

  listResumeArtifacts({ limit = 200, offset = 0 } = {}) {
    return this.db.prepare(`
      SELECT ra.*, j.company_name, j.title, j.url
      FROM resume_artifacts ra
      JOIN jobs j ON j.id = ra.job_id
      ORDER BY ra.updated_at DESC
      LIMIT ? OFFSET ?
    `).all(limit, offset);
  }

  createApplication(record) {
    const now = nowIso();
    this.stmts.insertApplication.run({
      job_id: record.jobId,
      status: record.status,
      mode: record.mode || null,
      cover_letter: record.coverLetter || null,
      answers_json: JSON.stringify(record.answers || {}),
      resume_path: record.resumePath || null,
      error: record.error || null,
      confirmation_required: record.confirmationRequired ? 1 : 0,
      confirmed_by_human: record.confirmedByHuman ? 1 : 0,
      prepared_at: record.preparedAt || null,
      submitted_at: record.submittedAt || null,
      created_at: now,
      updated_at: now
    });
    return this.getApplicationByJobId(record.jobId);
  }

  updateApplication(jobId, patch) {
    const existing = this.getApplicationByJobId(jobId);
    if (!existing) throw new Error(`Application not found for job_id=${jobId}`);
    const merged = {
      job_id: jobId,
      status: patch.status ?? existing.status,
      mode: patch.mode ?? existing.mode,
      cover_letter: patch.coverLetter ?? existing.cover_letter,
      answers_json: JSON.stringify(patch.answers ?? JSON.parse(existing.answers_json || '{}')),
      resume_path: patch.resumePath ?? existing.resume_path,
      error: patch.error === undefined ? existing.error : patch.error,
      confirmation_required: (patch.confirmationRequired ?? !!existing.confirmation_required) ? 1 : 0,
      confirmed_by_human: (patch.confirmedByHuman ?? !!existing.confirmed_by_human) ? 1 : 0,
      prepared_at: patch.preparedAt ?? existing.prepared_at,
      submitted_at: patch.submittedAt ?? existing.submitted_at,
      updated_at: nowIso()
    };
    this.stmts.updateApplication.run(merged);
    return this.getApplicationByJobId(jobId);
  }

  upsertApplication(record) {
    const existing = this.getApplicationByJobId(record.jobId);
    if (!existing) return this.createApplication(record);
    return this.updateApplication(record.jobId, record);
  }

  // --- Controller outbox (Phase 1 integration; see src/controllerBridge/emit.js) ---
  insertControllerOutbox({ eventId, eventType, payload, occurredAt }) {
    const res = this.db.prepare(`
      INSERT INTO controller_outbox (event_id, event_type, payload_json, occurred_at, attempts, next_attempt_at, delivered_at, last_error, created_at)
      VALUES (@event_id, @event_type, @payload_json, @occurred_at, 0, NULL, NULL, NULL, @created_at)
      ON CONFLICT(event_id) DO NOTHING
    `).run({
      event_id: eventId,
      event_type: eventType,
      payload_json: typeof payload === 'string' ? payload : JSON.stringify(payload),
      occurred_at: occurredAt,
      created_at: nowIso()
    });
    return Number(res.changes) > 0;
  }

  listDueControllerOutbox(now = nowIso(), limit = 20, maxAttempts = 20) {
    return this.db.prepare(`
      SELECT * FROM controller_outbox
      WHERE delivered_at IS NULL AND attempts < @max_attempts
        AND (next_attempt_at IS NULL OR next_attempt_at <= @now)
      ORDER BY created_at ASC, event_id ASC
      LIMIT @limit
    `).all({ now, limit: Math.min(100, Math.max(1, Number(limit) || 20)), max_attempts: maxAttempts });
  }

  markControllerOutboxDelivered(eventId, attempts) {
    this.db.prepare(`
      UPDATE controller_outbox SET delivered_at = @now, attempts = @attempts, last_error = NULL, next_attempt_at = NULL
      WHERE event_id = @event_id
    `).run({ now: nowIso(), attempts, event_id: eventId });
  }

  markControllerOutboxRetry(eventId, attempts, nextAttemptAt, lastError) {
    this.db.prepare(`
      UPDATE controller_outbox SET attempts = @attempts, next_attempt_at = @next_attempt_at, last_error = @last_error
      WHERE event_id = @event_id
    `).run({ attempts, next_attempt_at: nextAttemptAt, last_error: lastError ? String(lastError).slice(0, 500) : null, event_id: eventId });
  }

  logEvent({ applicationId = null, jobId = null, eventType, message = null, meta = null }) {
    this.stmts.insertEvent.run({
      application_id: applicationId,
      job_id: jobId,
      event_type: eventType,
      message,
      meta_json: meta ? JSON.stringify(meta) : null,
      created_at: nowIso()
    });
  }

  startRun(runType) {
    const info = this.stmts.insertRun.run({
      run_type: runType,
      status: 'running',
      started_at: nowIso(),
      finished_at: null,
      stats_json: null,
      error: null
    });
    return Number(info.lastInsertRowid);
  }

  finishRun(id, { status = 'completed', stats = null, error = null } = {}) {
    this.stmts.finishRun.run({
      id,
      status,
      finished_at: nowIso(),
      stats_json: stats ? JSON.stringify(stats) : null,
      error
    });
  }

  getStats() {
    const totals = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM jobs) AS total_jobs,
        (SELECT COUNT(*) FROM job_scores WHERE eligible = 1) AS matching_jobs,
        (SELECT COUNT(*) FROM applications WHERE status = 'submitted') AS submitted,
        (SELECT COUNT(*) FROM applications WHERE status IN ('prepared','pending_confirmation','pending_manual','blocked','dry_run')) AS pending,
        (SELECT COUNT(*) FROM applications WHERE status IN ('skipped','rejected','ineligible')) AS rejected,
        (SELECT COUNT(*) FROM applications WHERE status = 'failed') AS failed
    `).get();

    const today = new Date().toISOString().slice(0, 10);
    const todaySubmitted = this.db.prepare(`
      SELECT COUNT(*) AS count FROM applications
      WHERE status='submitted' AND date(submitted_at) = date(?)
    `).get(today);

    return { ...totals, submitted_today: todaySubmitted.count, today };
  }

  listJobs({ limit = 100, offset = 0, eligibleOnly = false } = {}) {
    const where = eligibleOnly ? 'WHERE s.eligible = 1' : '';
    return this.db.prepare(`
      SELECT j.*, s.score, s.eligible, s.reasons_json, s.breakdown_json, s.scored_at,
             a.status AS application_status, a.submitted_at, a.updated_at AS application_updated_at, a.error AS application_error,
             ra.status AS artifact_status, ra.source_type AS artifact_source_type,
             ra.selected_resume_path AS artifact_selected_resume_path,
             ra.selected_resume_format AS artifact_selected_resume_format,
             ra.selection_reason AS artifact_selection_reason,
             ra.available_files_json AS artifact_available_files_json,
             ra.selection_meta_json AS artifact_selection_meta_json,
             ra.cover_letter_path AS artifact_cover_letter_path,
             ra.jd_hash AS artifact_jd_hash,
             ra.fit_verdict AS artifact_fit_verdict,
             ra.fit_reasons_json AS artifact_fit_reasons_json,
             ra.fit_metrics_json AS artifact_fit_metrics_json,
             ra.output_dir AS artifact_output_dir
      FROM jobs j
      LEFT JOIN job_scores s ON s.job_id = j.id
      LEFT JOIN applications a ON a.job_id = j.id
      LEFT JOIN resume_artifacts ra ON ra.id = (
        SELECT id FROM resume_artifacts r2 WHERE r2.job_id = j.id ORDER BY r2.updated_at DESC, r2.id DESC LIMIT 1
      )
      ${where}
      ORDER BY (s.score IS NULL), s.score DESC, j.last_seen_at DESC
      LIMIT ? OFFSET ?
    `).all(limit, offset).map((r) => ({
      ...r,
      artifact_selected_resume_name: r.artifact_selected_resume_path ? String(r.artifact_selected_resume_path).split(/[\\/]/).pop() : null
    }));
  }

  listApplications({ limit = 200, offset = 0 } = {}) {
    return this.db.prepare(`
      SELECT a.*, j.company_name, j.title, j.url, j.location, j.remote_type, s.score,
             ra.status AS artifact_status, ra.source_type AS artifact_source_type,
             ra.selected_resume_path AS artifact_selected_resume_path,
             ra.selected_resume_format AS artifact_selected_resume_format,
             ra.selection_reason AS artifact_selection_reason,
             ra.cover_letter_path AS artifact_cover_letter_path,
             ra.jd_hash AS artifact_jd_hash,
             ra.fit_verdict AS artifact_fit_verdict,
             ra.fit_reasons_json AS artifact_fit_reasons_json
      FROM applications a
      JOIN jobs j ON j.id = a.job_id
      LEFT JOIN job_scores s ON s.job_id = j.id
      LEFT JOIN resume_artifacts ra ON ra.id = (
        SELECT id FROM resume_artifacts r2 WHERE r2.job_id = j.id ORDER BY r2.updated_at DESC, r2.id DESC LIMIT 1
      )
      ORDER BY a.updated_at DESC
      LIMIT ? OFFSET ?
    `).all(limit, offset).map((r) => ({
      ...r,
      artifact_selected_resume_name: r.artifact_selected_resume_path ? String(r.artifact_selected_resume_path).split(/[\\/]/).pop() : null
    }));
  }

  listRecentEvents(limit = 100) {
    return this.db.prepare(`
      SELECT e.*, j.company_name, j.title
      FROM application_events e
      LEFT JOIN jobs j ON j.id = e.job_id
      ORDER BY e.id DESC
      LIMIT ?
    `).all(limit);
  }

  countSubmittedToday() {
    const today = new Date().toISOString().slice(0, 10);
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM applications
      WHERE status='submitted' AND date(submitted_at) = date(?)
    `).get(today);
    return row.count || 0;
  }

  getEligibleUnappliedJobs(minScore, limit = 20) {
    return this.db.prepare(`
      SELECT j.*, s.score, s.reasons_json, s.breakdown_json
      FROM jobs j
      JOIN job_scores s ON s.job_id = j.id
      LEFT JOIN applications a ON a.job_id = j.id
      WHERE s.eligible = 1
        AND s.score >= ?
        AND (a.id IS NULL OR a.status IN ('skipped','failed','pending_manual','blocked','prepared','dry_run'))
        AND (a.status IS NULL OR a.status != 'submitted')
      ORDER BY s.score DESC, j.last_seen_at DESC
      LIMIT ?
    `).all(minScore, limit);
  }
}

export function openStore(rootDir) {
  const dbPath = path.resolve(rootDir, 'data', 'wellfound.sqlite');
  return new Store(dbPath);
}
