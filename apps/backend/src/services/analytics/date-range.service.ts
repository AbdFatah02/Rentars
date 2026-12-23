/**
 * Shared date-range parsing for host dashboards, earnings, and analytics (#1177).
 *
 * One definition of a "calendar day window" is used everywhere, so a card, a
 * chart, and an export that cover the same dates agree on their boundaries.
 *
 *   - Dates are calendar dates (YYYY-MM-DD) interpreted in a named IANA
 *     timezone. The default is UTC. Each day starts at local midnight in that
 *     zone, which is converted to a UTC instant (DST-aware).
 *   - `from` and `to` are both inclusive calendar days.
 *   - `start` is inclusive and `end` is exclusive, so a window is the half-open
 *     interval [start, end) and a booking at exactly `end` is never counted.
 *   - `toInclusive` (end minus 1 ms) is provided for ledger queries that use a
 *     closed upper bound.
 */

export const DEFAULT_METRIC_TIMEZONE = 'UTC';
/** Upper bound on a single requested window, in days. */
export const MAX_METRIC_WINDOW_DAYS = 366;
/** Window used when only a day count is supplied. */
export const DEFAULT_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface DateRangeMetadata {
  timezone: string;
  /** First calendar day, inclusive (YYYY-MM-DD in `timezone`). */
  from: string;
  /** Last calendar day, inclusive (YYYY-MM-DD in `timezone`). */
  to: string;
  /** Number of calendar days in the window. */
  days: number;
  /** ISO instant at the start of `from` in `timezone` (inclusive). */
  start: string;
  /** ISO instant at the start of the day after `to` (exclusive). */
  end: string;
  /** ISO instant one millisecond before `end`, for closed-interval queries. */
  toInclusive: string;
  windowType: 'calendar_days_inclusive';
  boundary: 'start_inclusive_end_exclusive';
}

export interface ParsedDateRange {
  start: Date;
  end: Date;
  meta: DateRangeMetadata;
}

export type DateRangeResult =
  | { success: true; data: ParsedDateRange; error?: undefined }
  | { success: false; error: string; data?: undefined };

/** True when `tz` is a timezone the runtime understands. */
export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Returns `tz` when valid, otherwise the default metric timezone. */
export function resolveTimezone(tz?: unknown): string {
  return isValidTimezone(tz) ? tz.trim() : DEFAULT_METRIC_TIMEZONE;
}

/** Parses YYYY-MM-DD, rejecting impossible dates such as 2026-02-30. */
export function parseCalendarDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const m = CALENDAR_DATE.exec(value);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) {
    return null;
  }
  return date;
}

/** Calendar date (YYYY-MM-DD) that `instant` falls on in `timezone`. */
export function calendarDateInTz(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
}

/** Inclusive list of calendar dates from `from` to `to`, in UTC date arithmetic. */
export function dateRange(from: string, to: string): string[] {
  const start = parseCalendarDate(from);
  const end = parseCalendarDate(to);
  if (!start || !end || end < start) return [];
  const out: string[] = [];
  for (let t = start.getTime(); t <= end.getTime(); t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** Whether calendar `date` falls in the half-open stay [checkIn, checkOut). */
export function coversDate(rangeStart: string, rangeEnd: string, date: string): boolean {
  return rangeStart <= date && date < rangeEnd;
}

/** Offset in ms of `timezone` from UTC at the given instant. */
function timezoneOffsetMs(instantMs: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instantMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wallClockAsUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return wallClockAsUtc - Math.floor(instantMs / 1000) * 1000;
}

/** The UTC instant of local midnight at the start of `calendarDate` in `timezone`. */
export function startOfDayInTz(calendarDate: string, timezone: string): Date {
  const date = parseCalendarDate(calendarDate);
  if (!date) throw new Error(`invalid calendar date: ${calendarDate}`);
  const guess = date.getTime();
  // Two passes resolve the offset on either side of a DST transition.
  const firstOffset = timezoneOffsetMs(guess, timezone);
  const firstPass = guess - firstOffset;
  const secondOffset = timezoneOffsetMs(firstPass, timezone);
  return new Date(secondOffset === firstOffset ? firstPass : guess - secondOffset);
}

function addDays(calendarDate: string, days: number): string {
  const date = parseCalendarDate(calendarDate);
  if (!date) throw new Error(`invalid calendar date: ${calendarDate}`);
  return new Date(date.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

function todayIn(timezone: string): string {
  return calendarDateInTz(new Date(), timezone);
}

interface RangeInput {
  from?: unknown;
  to?: unknown;
  days?: unknown;
  timezone?: unknown;
}

/**
 * Parses a requested window. Accepts either an object (`{ from, to, timezone,
 * days }`) or positional `(from, to, timezone?)`.
 *
 * If `from` and `to` are omitted, the window is the last `days` calendar days
 * ending today in `timezone`.
 */
export function parseDateRange(input: RangeInput): DateRangeResult;
export function parseDateRange(from: unknown, to: unknown, timezone?: unknown): DateRangeResult;
export function parseDateRange(a: unknown, b?: unknown, c?: unknown): DateRangeResult {
  const input: RangeInput =
    a !== null && typeof a === 'object' ? (a as RangeInput) : { from: a, to: b, timezone: c };

  if (input.timezone !== undefined && input.timezone !== null && !isValidTimezone(input.timezone)) {
    return { success: false, error: 'timezone must be a valid IANA timezone name' };
  }
  const timezone = resolveTimezone(input.timezone);

  let from: string;
  let to: string;
  const hasFrom = input.from !== undefined && input.from !== null && input.from !== '';
  const hasTo = input.to !== undefined && input.to !== null && input.to !== '';

  if (!hasFrom && !hasTo) {
    const days = input.days === undefined ? DEFAULT_WINDOW_DAYS : Number(input.days);
    if (!Number.isInteger(days) || days < 1) {
      return { success: false, error: 'days must be a positive integer' };
    }
    to = todayIn(timezone);
    from = addDays(to, -(days - 1));
  } else {
    if (typeof input.from !== 'string' || typeof input.to !== 'string') {
      return { success: false, error: 'from and to must be YYYY-MM-DD dates' };
    }
    from = input.from;
    to = input.to;
  }

  const fromDate = parseCalendarDate(from);
  const toDate = parseCalendarDate(to);
  if (!fromDate || !toDate) {
    return { success: false, error: 'from and to must be valid YYYY-MM-DD dates' };
  }
  if (toDate < fromDate) {
    return { success: false, error: 'from must be on or before to' };
  }

  const days = Math.round((toDate.getTime() - fromDate.getTime()) / DAY_MS) + 1;
  if (days > MAX_METRIC_WINDOW_DAYS) {
    return { success: false, error: `date range may not exceed ${MAX_METRIC_WINDOW_DAYS} days` };
  }

  const start = startOfDayInTz(from, timezone);
  const end = startOfDayInTz(addDays(to, 1), timezone);

  return {
    success: true,
    data: {
      start,
      end,
      meta: {
        timezone,
        from,
        to,
        days,
        start: start.toISOString(),
        end: end.toISOString(),
        toInclusive: new Date(end.getTime() - 1).toISOString(),
        windowType: 'calendar_days_inclusive',
        boundary: 'start_inclusive_end_exclusive',
      },
    },
  };
}
