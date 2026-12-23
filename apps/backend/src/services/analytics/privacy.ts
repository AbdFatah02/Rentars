/**
 * Privacy rules for administrative analytics (#1178).
 *
 * This module is the single source for the rules that decide what an
 * administrator may see:
 *
 *   - Aggregates only. A group smaller than the minimum cohort is suppressed so
 *     it cannot single out an individual.
 *   - Bounded time windows, and an allowlist of query keys and filters. Arbitrary
 *     filters (by user, IP, exact coordinates, full query strings) are refused.
 *   - Raw events are not part of the standard surface. The elevated raw view
 *     requires a stated purpose and a ticket reference, has a shorter window and
 *     row cap, and strips identifying fields from every row it returns.
 *
 * Everything here is pure, so the rules can be tested without a database.
 */

import { normalizeSearchQuery } from '@/utils/searchMetrics.js';

/** Floor for the minimum cohort size. Configuration may raise it but never lower it. */
export const MIN_COHORT_FLOOR = 10;
/** Upper bound on an aggregate time window, in days. */
export const MAX_ANALYTICS_WINDOW_DAYS = 90;
/** Upper bound on a raw-event window, in days. */
export const RAW_MAX_WINDOW_DAYS = 7;
/** Maximum rows returned by one raw read. */
export const RAW_MAX_ROWS = 100;
/** Minimum length of the documented purpose for a raw read. */
export const RAW_PURPOSE_MIN_LENGTH = 20;

/** Query keys accepted by the aggregate endpoints. */
export const AGGREGATE_QUERY_KEYS: ReadonlySet<string> = new Set(['start_date', 'end_date', 'limit']);
/** Query keys accepted by the raw endpoint. */
export const RAW_QUERY_KEYS: ReadonlySet<string> = new Set([
  'start_date',
  'end_date',
  'limit',
  'purpose',
  'ticket',
]);

/** Filters the aggregate endpoints accept. Anything else is refused. */
export const ALLOWED_ANALYTICS_FILTERS = ['event', 'property_id'] as const;

/** Fields stripped from raw rows, and from nested `properties` objects. */
const IDENTIFYING_KEY =
  /(^ip$|ip_?address|user_?agent|email|phone|^(lat|lng|latitude|longitude)$|coord|^query$|full_?query|search_?text|user_?id|wallet|address)/i;

/**
 * Minimum cohort size: the configured value, never below MIN_COHORT_FLOOR.
 * Read from ADMIN_ANALYTICS_MIN_COHORT.
 */
export function getMinCohortSize(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env.ADMIN_ANALYTICS_MIN_COHORT ?? '', 10);
  if (!Number.isFinite(parsed)) return MIN_COHORT_FLOOR;
  return Math.max(MIN_COHORT_FLOOR, parsed);
}

/** Returns the query keys that are not on `allowed`. */
export function findDisallowedKeys(query: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(query).filter((key) => !allowed.has(key));
}

/**
 * Validates an aggregate window: valid ISO datetimes, end after start, and no
 * longer than `maxDays`. Returns an error message, or null when valid.
 */
export function validateAnalyticsWindow(
  startDate: string,
  endDate: string,
  maxDays: number = MAX_ANALYTICS_WINDOW_DAYS,
): string | null {
  const start = Date.parse(startDate);
  const end = Date.parse(endDate);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return 'start_date and end_date must be valid ISO 8601 datetimes';
  }
  if (end <= start) {
    return 'end_date must be after start_date';
  }
  if (end - start > maxDays * 24 * 60 * 60 * 1000) {
    return `Time window exceeds the maximum of ${maxDays} days`;
  }
  return null;
}

/** Validates allowlisted filters. Returns an error message, or null when valid. */
export function validateFilters(filters?: Record<string, unknown>): string | null {
  if (!filters) return null;
  const allowed = new Set<string>(ALLOWED_ANALYTICS_FILTERS);
  for (const [key, value] of Object.entries(filters)) {
    if (!allowed.has(key)) return `Filter "${key}" is not permitted`;
    if (value !== undefined && (typeof value !== 'string' || value.length > 128)) {
      return `Filter "${key}" must be a string of at most 128 characters`;
    }
  }
  return null;
}

/**
 * Drops groups below the minimum cohort size. Returns the groups that may be
 * shown, and how many were suppressed (a count only, never their contents).
 */
export function suppressSmallCohorts<T>(
  rows: readonly T[],
  countOf: (row: T) => number,
  minCohort: number = getMinCohortSize(),
): { items: T[]; suppressed: number } {
  const items: T[] = [];
  let suppressed = 0;
  for (const row of rows) {
    if (countOf(row) >= minCohort) items.push(row);
    else suppressed += 1;
  }
  return { items, suppressed };
}

/**
 * Normalizes a query into a bucket label for aggregation. Email addresses and
 * phone numbers are redacted by normalizeSearchQuery. Returns null for an empty
 * query, which is not counted.
 */
export function normalizeQueryBucket(query: string): string | null {
  const normalized = normalizeSearchQuery(query ?? '');
  return normalized ? normalized : null;
}

/**
 * Returns a raw event with identifying fields removed: IP addresses, exact
 * coordinates, user agents, full query strings, and user identifiers. Nested
 * `properties` are filtered the same way. The event name, timestamp, pseudonymous
 * session id, and non-identifying properties are kept.
 */
export function projectRawEvent(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (IDENTIFYING_KEY.test(key)) continue;
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(value as Record<string, unknown>)) {
        if (!IDENTIFYING_KEY.test(pk)) props[pk] = pv;
      }
      out[key] = props;
      continue;
    }
    out[key] = value;
  }
  return out;
}

export type RawRequest =
  | { ok: true; start: string; end: string; limit: number; purpose: string; ticket: string }
  | { ok: false; error: string };

/**
 * Validates the elevated raw-read request. A raw read must state its purpose
 * and reference a ticket, cover at most RAW_MAX_WINDOW_DAYS, and return at most
 * RAW_MAX_ROWS rows. Unknown keys are refused.
 */
export function validateRawRequest(query: Record<string, unknown>): RawRequest {
  const disallowed = findDisallowedKeys(query, RAW_QUERY_KEYS);
  if (disallowed.length > 0) {
    return { ok: false, error: `Unsupported query parameters: ${disallowed.join(', ')}` };
  }

  const purpose = typeof query.purpose === 'string' ? query.purpose.trim() : '';
  if (purpose.length < RAW_PURPOSE_MIN_LENGTH || purpose.length > 300) {
    return {
      ok: false,
      error: `purpose must describe the reason for access (${RAW_PURPOSE_MIN_LENGTH}-300 characters)`,
    };
  }

  const ticket = typeof query.ticket === 'string' ? query.ticket.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(ticket)) {
    return { ok: false, error: 'ticket must reference an approved access request' };
  }

  const startDate = typeof query.start_date === 'string' ? query.start_date : '';
  const endDate = typeof query.end_date === 'string' ? query.end_date : '';
  const windowError = validateAnalyticsWindow(startDate, endDate, RAW_MAX_WINDOW_DAYS);
  if (windowError) return { ok: false, error: windowError };

  const limitRaw = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > RAW_MAX_ROWS) {
    return { ok: false, error: `limit must be an integer between 1 and ${RAW_MAX_ROWS}` };
  }

  return {
    ok: true,
    start: new Date(startDate).toISOString(),
    end: new Date(endDate).toISOString(),
    limit: limitRaw,
    purpose,
    ticket,
  };
}
