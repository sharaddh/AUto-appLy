import fs from 'node:fs';
import crypto from 'node:crypto';
import { nowIso } from '../utils/helpers.js';

/**
 * Phase 1 controller integration: durable outbox + event delivery.
 *
 * Events are emitted ONLY after a LangGraph assessment completes (called from
 * cmdGenerateResume outcome sites in src/index.js), persisted in the
 * `controller_outbox` table, and delivered to the WhatsApp Controller's
 * existing authenticated endpoint:
 *   POST {controllerBaseUrl}/api/v1/events/wellfound
 *   Authorization: Bearer <token from env[config.controllerBridge.tokenEnv]>
 * Envelope matches the controller contract exactly:
 *   { schemaVersion: "1.0", eventId, eventType, occurredAt, source, data }
 *
 * Delivery is at-least-once with bounded retries; the controller dedupes by
 * eventId, so retries/duplicates never produce duplicate notifications.
 * No submission functionality lives here (later phases).
 */

export const CONTROLLER_EVENT_SOURCE = 'wellfound-auto-apply';
export const OUTBOX_MAX_ATTEMPTS = 20;
export const OUTBOX_BASE_DELAY_MS = 5_000;
export const OUTBOX_MAX_DELAY_MS = 300_000;
export const OUTBOX_REQUEST_TIMEOUT_MS = 10_000;

export function getBridgeConfig(config) {
  const bridge = config?.controllerBridge || {};
  return {
    enabled: bridge.enabled === true,
    controllerBaseUrl: String(bridge.controllerBaseUrl || 'http://127.0.0.1:4310').replace(/\/$/, ''),
    tokenEnv: String(bridge.tokenEnv || 'CONTROLLER_BRIDGE_TOKEN'),
    flushIntervalMs: Number(bridge.flushIntervalMs) > 0 ? Number(bridge.flushIntervalMs) : 5_000,
  };
}

function getToken(bridgeConfig) {
  const token = process.env[bridgeConfig.tokenEnv];
  return token && token.length > 0 ? token : null;
}

function redact(text, token) {
  let out = String(text || '');
  if (token) out = out.split(token).join('[redacted]');
  return out;
}

export function nextRetryDelayMs(attempts) {
  const exp = Math.max(0, Number(attempts) - 1);
  return Math.min(OUTBOX_MAX_DELAY_MS, OUTBOX_BASE_DELAY_MS * 2 ** exp);
}

/**
 * Build the `job.assessed` event data from a completed assessment outcome.
 * Mirror's Wellfound's own artifact-usability checks for resume verification.
 */
export function buildAssessmentEventData({
  job,
  jdHash,
  verdict,
  reasons = [],
  metrics = null,
  assessmentStatus = 'completed',
  error = null,
  artifact = {},
  matchScore = null,
}) {
  const selectedPath = artifact.selectedResumePath || null;
  const resumeExists = !!(selectedPath && fs.existsSync(selectedPath));
  const ext = selectedPath ? selectedPath.toLowerCase().split('.').pop() : null;
  const uploadableExt = ext === 'pdf' || ext === 'docx';
  const usableVerdict = verdict === 'APPLY' || verdict === 'STRETCH';
  const resumeVerification =
    usableVerdict && resumeExists && uploadableExt && artifact.manifestPath && artifact.reportPath
      ? 'verified'
      : 'unknown';
  const fitScoreRaw = metrics?.keyword_coverage ?? metrics?.match_score ?? null;
  const fitScore = typeof fitScoreRaw === 'number' && Number.isFinite(fitScoreRaw) ? fitScoreRaw : null;

  const data = {
    jobId: String(job.id),
    company: job.company || null,
    role: job.title || null,
    url: job.url || null,
    verdict: verdict || null,
    outcome: metrics?.outcome || null,
    assessmentStatus,
    blocked: assessmentStatus === 'blocked',
    error: error ? String(error).slice(0, 500) : null,
    reasons: (reasons || []).filter(Boolean).slice(0, 8),
    fitScore,
    matchScore: typeof matchScore === 'number' && Number.isFinite(matchScore) ? matchScore : null,
    jdHash: jdHash || null,
    preparedJdHash: jdHash || null,
    resumeVerification,
    resumeSource: artifact.sourceType || null,
    artifactAvailability: {
      resume: resumeExists,
      resumeFormat: artifact.selectedResumeFormat || null,
      coverLetter: !!artifact.coverLetterPath,
      report: !!artifact.reportPath,
      manifest: !!artifact.manifestPath,
    },
  };
  if (verdict === 'SKIP') data.applicationStatus = 'blocked';
  return data;
}

let activeFlush = null;

/**
 * Deliver due outbox rows (oldest first). Never throws; never logs secrets.
 * Returns { delivered, retried, exhausted, skipped }.
 */
export async function flushControllerOutbox({ store, config, logger = null, limit = 20, requestTimeoutMs = OUTBOX_REQUEST_TIMEOUT_MS, fetchFn = globalThis.fetch } = {}) {
  const bridge = getBridgeConfig(config);
  if (!bridge.enabled) return { delivered: 0, retried: 0, exhausted: 0, skipped: 'disabled' };
  const token = getToken(bridge);
  if (!token) {
    logger?.warn?.(`Controller outbox flush skipped: env ${bridge.tokenEnv} is not set (events remain queued)`);
    return { delivered: 0, retried: 0, exhausted: 0, skipped: 'missing_token' };
  }
  if (activeFlush) return { delivered: 0, retried: 0, exhausted: 0, skipped: 'in_progress' };

  activeFlush = (async () => {
    let delivered = 0;
    let retried = 0;
    let exhausted = 0;
    let rows = [];
    try {
      rows = store.listDueControllerOutbox(nowIso(), limit, OUTBOX_MAX_ATTEMPTS);
    } catch (err) {
      logger?.warn?.(`Controller outbox read failed: ${err?.message || err}`);
      return { delivered: 0, retried: 0, exhausted: 0, skipped: 'store_error' };
    }
    for (const row of rows) {
      const attempts = Number(row.attempts || 0) + 1;
      let failure = null;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
        let res;
        try {
          res = await fetchFn(`${bridge.controllerBaseUrl}/api/v1/events/wellfound`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: row.payload_json,
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (res.ok) {
          store.markControllerOutboxDelivered(row.event_id, attempts);
          delivered += 1;
          logger?.info?.(`Controller event delivered event=${row.event_id} type=${row.event_type} attempts=${attempts}`);
          continue;
        }
        const bodyText = await res.text().catch(() => '');
        failure = `HTTP ${res.status}${bodyText ? `: ${redact(bodyText.slice(0, 160), token)}` : ''}`;
      } catch (err) {
        failure = err?.name === 'AbortError' ? 'timeout' : `network_error: ${redact(err?.message || String(err), token).slice(0, 200)}`;
      }
      if (attempts >= OUTBOX_MAX_ATTEMPTS) {
        store.markControllerOutboxRetry(row.event_id, attempts, nowIso(), `exhausted: ${failure}`);
        exhausted += 1;
        logger?.warn?.(`Controller event exhausted after ${attempts} attempts event=${row.event_id} type=${row.event_type} error=${failure} (row kept for inspection)`);
      } else {
        const next = new Date(Date.now() + nextRetryDelayMs(attempts)).toISOString();
        store.markControllerOutboxRetry(row.event_id, attempts, next, failure);
        retried += 1;
        logger?.warn?.(`Controller event delivery failed event=${row.event_id} type=${row.event_type} attempt=${attempts} next=${next} error=${failure}`);
      }
    }
    return { delivered, retried, exhausted, skipped: null };
  })();
  try {
    return await activeFlush;
  } finally {
    activeFlush = null;
  }
}

/**
 * Persist one event to the outbox, then make a bounded immediate delivery
 * attempt (backlog included). Never throws into the caller.
 */
export async function emitControllerEvent({ store, config, logger = null, eventType, data, flush = true }) {
  const bridge = getBridgeConfig(config);
  if (!bridge.enabled) return { emitted: false, reason: 'disabled' };
  const envelope = {
    schemaVersion: '1.0',
    eventId: crypto.randomUUID(),
    eventType,
    occurredAt: nowIso(),
    source: CONTROLLER_EVENT_SOURCE,
    data,
  };
  let inserted = false;
  try {
    inserted = store.insertControllerOutbox({
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      payload: envelope,
      occurredAt: envelope.occurredAt,
    });
  } catch (err) {
    logger?.warn?.(`Controller outbox insert failed type=${eventType}: ${err?.message || err}`);
    return { emitted: false, reason: 'store_error' };
  }
  logger?.info?.(`Controller event queued event=${envelope.eventId} type=${eventType}`);
  if (flush) {
    try {
      await flushControllerOutbox({ store, config, logger, limit: 10 });
    } catch (err) {
      logger?.warn?.(`Controller outbox flush after emit failed: ${err?.message || err}`);
    }
  }
  return { emitted: inserted, eventId: envelope.eventId, reason: inserted ? null : 'duplicate_event_id' };
}

/**
 * Emit `job.assessed` for a completed LangGraph assessment outcome.
 * pipelineAssessment = { verdict, reasons, metrics } from extractFitAssessment.
 */
export async function emitAssessmentEvent({ store, config, logger = null, job, jdHash, pipelineAssessment, assessmentStatus, error = null, artifact = {} }) {
  const data = buildAssessmentEventData({
    job,
    jdHash,
    verdict: pipelineAssessment?.verdict || null,
    reasons: pipelineAssessment?.reasons || [],
    metrics: pipelineAssessment?.metrics || null,
    assessmentStatus,
    error,
    artifact,
    matchScore: store?.getScoreByJobId?.(job.id)?.score ?? null,
  });
  return emitControllerEvent({ store, config, logger, eventType: 'job.assessed', data });
}
