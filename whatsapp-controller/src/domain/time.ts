/**
 * Timezone helpers (no external tz library).
 * The controller stores UTC ISO timestamps and renders calendar dates in the
 * configured timezone (default Asia/Kolkata).
 */

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** "2026-12-11T10:00:00Z" + "Asia/Kolkata" -> "2026-12-11" (calendar date in tz). */
export function dateInTimezone(iso: string | Date, timeZone: string): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Offset (ms) of `timeZone` relative to UTC at instant `at` (local = UTC + offset). */
function tzOffsetMs(at: Date, timeZone: string): number {
  const asLocal = new Date(at.toLocaleString('en-US', { timeZone }));
  const asUtc = new Date(at.toLocaleString('en-US', { timeZone: 'UTC' }));
  return asLocal.getTime() - asUtc.getTime();
}

/**
 * UTC range [start, end) covering calendar date `yyyy-mm-dd` in `timeZone`.
 * Two-pass offset computation handles DST boundaries correctly for real zones.
 */
export function dayRangeUtc(dateStr: string, timeZone: string): { start: string; end: string } {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  const utcMidnight = Date.UTC(y, m - 1, d, 0, 0, 0);
  let startMs = utcMidnight - tzOffsetMs(new Date(utcMidnight), timeZone);
  // Recompute at the corrected instant (DST-safe), then add one day.
  startMs = utcMidnight - tzOffsetMs(new Date(startMs), timeZone);
  const endMs = startMs + 24 * 60 * 60 * 1000;
  // Correct end boundary if a DST transition fell inside the day.
  const endCorrected = Date.UTC(y, m - 1, d + 1, 0, 0, 0) - tzOffsetMs(new Date(endMs), timeZone);
  return { start: new Date(startMs).toISOString(), end: new Date(endCorrected).toISOString() };
}

/** "20:30" validation. */
export function isValidClockTime(v: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

/** Current HH:MM clock time in timezone. */
export function clockInTimezone(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(at);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function addMinutesIso(iso: string, minutes: number): string {
  return new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();
}

export function isPast(iso: string | null | undefined, at: Date = new Date()): boolean {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) && t < at.getTime();
}
