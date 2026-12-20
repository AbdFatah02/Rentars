/**
 * Host analytics metric definitions (#1177): calendar-day windows in a named
 * timezone (DST-aware, half-open), and one aggregation over known booking data
 * with cancellations, disputes, and timezone-boundary bookings.
 */
import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_METRIC_TIMEZONE,
  MAX_METRIC_WINDOW_DAYS,
  calendarDateInTz,
  coversDate,
  dateRange,
  parseCalendarDate,
  parseDateRange,
  resolveTimezone,
} from '../../src/services/analytics/date-range.service.js';
import {
  PLATFORM_FEE_RATE,
  isCountedBookingStatus,
  roundMoney,
  summarizeBookings,
  type BookingFact,
} from '../../src/services/analytics/host-metrics.js';

// Known booking fixtures. Each is documented so the expected figures below can
// be checked by hand.
const BOOKINGS: BookingFact[] = [
  { total_price: 200, status: 'Completed', created_at: '2026-03-10T12:00:00Z' }, // counted, released
  { total_price: 100, status: 'Pending', created_at: '2026-03-15T09:00:00Z' }, // counted, pending
  { total_price: 500, status: 'Cancelled', created_at: '2026-03-20T10:00:00Z' }, // never counted
  // 31 March 23:30 in New York is 1 April 03:30 UTC.
  { total_price: 300, status: 'Confirmed', created_at: '2026-04-01T03:30:00Z' },
  { total_price: 50, status: 'Completed', created_at: '2026-04-01T00:00:00Z' }, // April in UTC
  { total_price: 80, status: 'Disputed', created_at: '2026-03-12T08:00:00Z' }, // counted, disputed
  { total_price: 90, status: 'Expired', created_at: '2026-03-14T08:00:00Z' }, // never counted
];

describe('calendar windows', () => {
  it('defaults to UTC and an explicit timezone is preserved', () => {
    expect(resolveTimezone(undefined)).toBe(DEFAULT_METRIC_TIMEZONE);
    expect(resolveTimezone('Not/AZone')).toBe('UTC');
    expect(resolveTimezone('America/New_York')).toBe('America/New_York');
  });

  it('rejects impossible calendar dates', () => {
    expect(parseCalendarDate('2026-02-30')).toBeNull();
    expect(parseCalendarDate('2026-13-01')).toBeNull();
    expect(parseCalendarDate('2026-03-01T00:00:00Z')).toBeNull();
    expect(parseCalendarDate('2026-03-01')).not.toBeNull();
  });

  it('gives a UTC calendar day as a half-open [start, end) instant pair', () => {
    const r = parseDateRange({ from: '2026-03-01', to: '2026-03-31', timezone: 'UTC' });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.meta.start).toBe('2026-03-01T00:00:00.000Z');
    expect(r.data.meta.end).toBe('2026-04-01T00:00:00.000Z');
    expect(r.data.meta.toInclusive).toBe('2026-03-31T23:59:59.999Z');
    expect(r.data.meta.days).toBe(31);
    expect(r.data.meta.boundary).toBe('start_inclusive_end_exclusive');
  });

  it('starts local midnight in the requested timezone, not UTC midnight', () => {
    const r = parseDateRange({ from: '2026-03-01', to: '2026-03-31', timezone: 'America/New_York' });
    if (!r.success) throw new Error(r.error);
    // New York is UTC-5 in early March and UTC-4 after its DST change.
    expect(r.data.meta.start).toBe('2026-03-01T05:00:00.000Z');
    expect(r.data.meta.end).toBe('2026-04-01T04:00:00.000Z');
  });

  it('gives a 23-hour day across the spring-forward transition', () => {
    const r = parseDateRange({ from: '2026-03-08', to: '2026-03-08', timezone: 'America/New_York' });
    if (!r.success) throw new Error(r.error);
    const hours = (Date.parse(r.data.meta.end) - Date.parse(r.data.meta.start)) / 3_600_000;
    expect(hours).toBe(23);
  });

  it('rejects reversed, invalid, and over-long windows', () => {
    expect(parseDateRange({ from: '2026-03-10', to: '2026-03-01' }).success).toBe(false);
    expect(parseDateRange({ from: '2026-02-30', to: '2026-03-01' }).success).toBe(false);
    expect(parseDateRange({ from: '2026-01-01', to: '2026-01-01', timezone: 'Bad/Zone' }).success).toBe(false);
    const tooLong = parseDateRange({ from: '2024-01-01', to: '2026-12-31' });
    expect(tooLong.success).toBe(false);
    expect(MAX_METRIC_WINDOW_DAYS).toBe(366);
  });

  it('derives a trailing window from a day count when no dates are given', () => {
    const r = parseDateRange({ days: 7, timezone: 'UTC' });
    if (!r.success) throw new Error(r.error);
    expect(r.data.meta.days).toBe(7);
    expect(r.data.meta.to).toBe(calendarDateInTz(new Date(), 'UTC'));
  });

  it('lists calendar days inclusively and treats stays as half-open', () => {
    expect(dateRange('2026-02-27', '2026-03-01')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01']);
    expect(coversDate('2026-03-01', '2026-03-03', '2026-03-02')).toBe(true);
    expect(coversDate('2026-03-01', '2026-03-03', '2026-03-03')).toBe(false);
  });

  it('reports a timestamp in the calendar day of the chosen timezone', () => {
    const instant = new Date('2026-04-01T03:30:00Z');
    expect(calendarDateInTz(instant, 'America/New_York')).toBe('2026-03-31');
    expect(calendarDateInTz(instant, 'UTC')).toBe('2026-04-01');
  });
});

describe('shared aggregation over known bookings', () => {
  it('counts only real booked stays, and never cancelled, expired, or rejected ones', () => {
    expect(isCountedBookingStatus('Cancelled')).toBe(false);
    expect(isCountedBookingStatus('Expired')).toBe(false);
    expect(isCountedBookingStatus('Completed')).toBe(true);
    expect(isCountedBookingStatus('disputed')).toBe(true);
  });

  it('computes UTC March from the fixtures', () => {
    const r = parseDateRange({ from: '2026-03-01', to: '2026-03-31', timezone: 'UTC' });
    if (!r.success) throw new Error(r.error);
    const agg = summarizeBookings(BOOKINGS, r.data.meta);

    // Counted: Completed 200, Pending 100, Disputed 80. Cancelled and Expired excluded.
    expect(agg.counted_bookings).toBe(3);
    expect(agg.gross).toBe(380);
    expect(agg.platform_fees).toBe(19);
    expect(agg.net).toBe(361);
    expect(agg.released).toBe(190); // 200 * 0.95
    expect(agg.pending).toBe(95); // 100 * 0.95
    expect(agg.disputed).toBe(76); // 80 * 0.95
    // Buckets partition net exactly.
    expect(roundMoney(agg.released + agg.pending + agg.disputed)).toBe(agg.net);
  });

  it('moves a timezone-boundary booking into the local month', () => {
    const r = parseDateRange({ from: '2026-03-01', to: '2026-03-31', timezone: 'America/New_York' });
    if (!r.success) throw new Error(r.error);
    const agg = summarizeBookings(BOOKINGS, r.data.meta);

    // Both 1 April UTC bookings fall on 31 March locally (23:30 and 20:00 New York),
    // so they join March: Completed 200 + 50, Pending 100, Confirmed 300, Disputed 80.
    expect(agg.counted_bookings).toBe(5);
    expect(agg.gross).toBe(730);
    expect(agg.pending).toBe(380); // (100 + 300) * 0.95
    expect(agg.released).toBe(237.5); // (200 + 50) * 0.95
    expect(agg.disputed).toBe(76);
    expect(roundMoney(agg.released + agg.pending + agg.disputed)).toBe(agg.net);
  });

  it('applies the half-open end: a booking exactly at the window end is excluded', () => {
    const atEnd: BookingFact[] = [
      { total_price: 999, status: 'Completed', created_at: '2026-04-01T00:00:00.000Z' },
    ];
    const r = parseDateRange({ from: '2026-03-01', to: '2026-03-31', timezone: 'UTC' });
    if (!r.success) throw new Error(r.error);
    expect(summarizeBookings(atEnd, r.data.meta).counted_bookings).toBe(0);
  });

  it('ignores rows with an unreadable timestamp rather than counting them', () => {
    const r = parseDateRange({ from: '2026-03-01', to: '2026-03-31', timezone: 'UTC' });
    if (!r.success) throw new Error(r.error);
    const agg = summarizeBookings(
      [{ total_price: 10, status: 'Completed', created_at: 'not-a-date' }],
      r.data.meta,
    );
    expect(agg.counted_bookings).toBe(0);
    expect(agg.excluded_bookings).toBe(1);
  });

  it('uses the published fee rate and rounds to cents', () => {
    expect(PLATFORM_FEE_RATE).toBe(0.05);
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
  });
});
