import type { ControllerStore } from '../db/store.js';
import { dayRangeUtc } from './time.js';

export type ReportData = {
  date: string;
  timezone: string;
  counts: ReturnType<ControllerStore['reportCounts']>;
  pendingApprovalsNow: number;
  openQuestionsNow: number;
  wahaStatus: string;
  automationState: string;
};

/**
 * Build a report strictly from persisted records (PRD §11 / SRD FR-10).
 * `pendingApprovalsNow` / `openQuestionsNow` are point-in-time state, labelled
 * as such in the rendered text; everything else counts rows in the day range.
 */
export function buildReport(
  store: ControllerStore,
  opts: { date: string; timezone: string; wahaStatus: string },
): ReportData {
  const { start, end } = dayRangeUtc(opts.date, opts.timezone);
  return {
    date: opts.date,
    timezone: opts.timezone,
    counts: store.reportCounts(start, end),
    pendingApprovalsNow: store.countPendingApprovals(),
    openQuestionsNow: store.countOpenQuestions(),
    wahaStatus: opts.wahaStatus,
    automationState: store.isPaused() ? 'PAUSED' : 'RUNNING',
  };
}

export function renderReport(r: ReportData): string {
  const c = r.counts;
  return [
    `*Daily report — ${r.date}* (${r.timezone})`,
    `Automation: ${r.automationState} · WhatsApp session: ${r.wahaStatus}`,
    '',
    `Jobs discovered: ${c.jobsDiscovered} (incomplete JD: ${c.incompleteJd})`,
    `Verdicts: APPLY ${c.verdictApply} · STRETCH ${c.verdictStretch} · SKIP ${c.verdictSkip} · unassessed ${c.verdictUnknown}`,
    `Prepared: ${c.prepared}`,
    `Approved (audit): ${c.approved} · Submitted: ${c.submitted}`,
    `Blocked: ${c.blocked} · Failed: ${c.failed}`,
    `Employer updates: ${c.employerUpdates}`,
    `Wellfound events processed: ${c.eventsProcessed}`,
    '',
    `Pending approvals now: ${r.pendingApprovalsNow}`,
    `Open candidate questions now: ${r.openQuestionsNow}`,
  ].join('\n');
}
