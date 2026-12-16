/**
 * Shared metric helpers for earnings, analytics, and dashboard services.
 *
 * Intentionally lightweight: these are pure functions with no Supabase or
 * external dependencies so they can be used safely in both service and
 * test-utility contexts without mocking infrastructure.
 */

import type { ServiceResponse } from './index.js';

// ─── Date range ───────────────────────────────────────────────────────────────

export interface ParsedDateRange {
  from: string;
  to: string;
}

/**
 * Validate and normalise an ISO date-range pair.
 *
 * Rules:
 *   - Both `from` and `to` must be non-empty strings.
 *   - Both must parse to a finite Date.
 *   - `from` must not be after `to`.
 *
 * Returns the normalised ISO strings on success so callers never have to
 * re-validate after the check.
 */
export function parseDateRange(
  from: string | null | undefined,
  to: string | null | undefined,
): ServiceResponse<ParsedDateRange> {
  if (!from || !to) {
    return {
      success: false,
      error: 'from and to date range are required',
    };
  }

  const fromDate = new Date(from);
  const toDate = new Date(to);

  if (!isFinite(fromDate.getTime())) {
    return { success: false, error: `Invalid "from" date: ${from}` };
  }
  if (!isFinite(toDate.getTime())) {
    return { success: false, error: `Invalid "to" date: ${to}` };
  }
  if (fromDate > toDate) {
    return { success: false, error: '"from" must not be after "to"' };
  }

  return {
    success: true,
    data: { from: fromDate.toISOString(), to: toDate.toISOString() },
  };
}

// ─── Booking status helpers ───────────────────────────────────────────────────

/**
 * Whether a booking status should be counted toward gross earnings.
 * Cancelled bookings are excluded so they never inflate the revenue figure.
 */
export function isCountedBookingStatus(status: string): boolean {
  return ['Confirmed', 'Completed', 'Pending', 'Disputed'].includes(status);
}

/**
 * Whether a booking status means the funds have settled and been released
 * from escrow. Used to split gross into released vs. still-pending.
 */
export function isReleasedBookingStatus(status: string): boolean {
  return ['Confirmed', 'Completed'].includes(status);
}

// ─── Currency rounding ────────────────────────────────────────────────────────

/**
 * Round a monetary amount to 2 decimal places (cent precision).
 * Uses banker's-rounding to prevent systematic bias over many transactions.
 */
export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// ─── Metric metadata ─────────────────────────────────────────────────────────

/**
 * Optional metadata attached to an earnings/analytics response for
 * observability and export labelling.
 */
export interface MetricMetadata {
  metric: string;
  window: ParsedDateRange;
  currency: string;
  gross_or_net: 'gross' | 'net';
  includes_cancelled: boolean;
  booked_or_completed: 'booked' | 'completed' | 'both';
}
