/**
 * Host earnings metric definitions and the single aggregation used by every
 * host widget and export (#1177).
 *
 * Definitions (see docs/HOST_ANALYTICS_METRICS.md):
 *   - Period: a booking belongs to the period its `created_at` falls in, using
 *     the half-open window from date-range.service (start inclusive, end
 *     exclusive, calendar days in the requested timezone).
 *   - Counted: bookings that represent a real booked stay. Cancelled, expired,
 *     and rejected bookings are never counted, so a refund cannot reappear as
 *     pending income.
 *   - Gross: the booking total as paid by the tenant, before platform fees.
 *   - Platform fee: PLATFORM_FEE_RATE of gross.
 *   - Net: gross minus platform fee.
 *   - Released: net of counted bookings whose stay is completed.
 *   - Pending: net of counted bookings still in progress (Pending, Confirmed).
 *   - Disputed: net of bookings on hold in a dispute. Reported on its own, never
 *     inside pending, and not withdrawable.
 *   - Amounts are in the booking currency; the currency is returned with every
 *     aggregate and is never converted implicitly.
 */

import type { DateRangeMetadata } from './date-range.service.js';

export const PLATFORM_FEE_RATE = 0.05;

/** Lower-cased statuses that count toward host earnings. */
const COUNTED_STATUSES = new Set(['pending', 'confirmed', 'completed', 'disputed', 'dispute_resolved']);
/** Statuses whose stay has finished and whose funds are released. */
const RELEASED_STATUSES = new Set(['completed', 'dispute_resolved']);

export function isCountedBookingStatus(status: unknown): boolean {
  return typeof status === 'string' && COUNTED_STATUSES.has(status.toLowerCase());
}

export function isReleasedBookingStatus(status: unknown): boolean {
  return typeof status === 'string' && RELEASED_STATUSES.has(status.toLowerCase());
}

/** Rounds to cents, avoiding binary floating-point drift on sums. */
export function roundMoney(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

export interface BookingFact {
  total_price: number | string | null;
  status: string;
  created_at: string;
}

export interface EarningsAggregate {
  gross: number;
  platform_fees: number;
  net: number;
  pending: number;
  released: number;
  disputed: number;
  counted_bookings: number;
  excluded_bookings: number;
}

/**
 * Aggregates booking facts over a window. The window is applied here, not by
 * the caller, so every consumer applies the same boundary rule.
 */
export function summarizeBookings(
  rows: readonly BookingFact[],
  window: Pick<DateRangeMetadata, 'start' | 'end'>,
): EarningsAggregate {
  const startMs = Date.parse(window.start);
  const endMs = Date.parse(window.end);

  let gross = 0;
  let pendingGross = 0;
  let releasedGross = 0;
  let disputedGross = 0;
  let counted = 0;
  let excluded = 0;

  for (const row of rows) {
    const createdMs = Date.parse(row.created_at);
    if (!Number.isFinite(createdMs) || createdMs < startMs || createdMs >= endMs) {
      excluded += 1;
      continue;
    }
    if (!isCountedBookingStatus(row.status)) {
      excluded += 1;
      continue;
    }
    const price = Number(row.total_price) || 0;
    counted += 1;
    gross += price;
    if (isReleasedBookingStatus(row.status)) {
      releasedGross += price;
    } else if (row.status.toLowerCase() === 'disputed') {
      disputedGross += price;
    } else {
      pendingGross += price;
    }
  }

  const platformFees = roundMoney(gross * PLATFORM_FEE_RATE);
  return {
    gross: roundMoney(gross),
    platform_fees: platformFees,
    net: roundMoney(gross - platformFees),
    pending: roundMoney(pendingGross * (1 - PLATFORM_FEE_RATE)),
    released: roundMoney(releasedGross * (1 - PLATFORM_FEE_RATE)),
    disputed: roundMoney(disputedGross * (1 - PLATFORM_FEE_RATE)),
    counted_bookings: counted,
    excluded_bookings: excluded,
  };
}

/** Published definitions returned in the `metadata.definitions` of earnings responses. */
export const EARNINGS_METRIC_DEFINITIONS = {
  period: {
    basis: 'booking created_at',
    window: 'calendar days, inclusive, in the requested timezone; end exclusive',
  },
  counted_statuses: ['Pending', 'Confirmed', 'Completed', 'Disputed', 'dispute_resolved'],
  excluded_statuses: ['Cancelled', 'Expired', 'Rejected', 'refunded'],
  gross: 'Booking totals as paid by the tenant, before platform fees.',
  platform_fees: `${PLATFORM_FEE_RATE * 100}% of gross.`,
  net: 'gross - platform_fees.',
  pending: 'Net of counted bookings still in progress (Pending, Confirmed). Excludes disputed bookings.',
  released: 'Net of counted bookings whose stay is completed.',
  refunds: 'Refunds issued to tenants in the period, subtracted once from net.',
  paid_out: 'Funds already sent to the host wallet.',
  disputed: 'Net held on disputed bookings. Not withdrawable.',
  available: 'net - paid_out - disputed. The only withdrawable balance.',
  currency: 'Amounts are in the requested currency and are never converted implicitly.',
} as const;
