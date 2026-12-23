import { supabase } from '@/config/supabase.js';
import type { ServiceResponse } from './index.js';
import {
  getHostLedgerBalanceBreakdown,
  recordBookingSettlement,
  type PeriodFilter,
  type LedgerBalanceBreakdown,
} from './ledger.service.js';
import { parseDateRange, type DateRangeMetadata } from './analytics/date-range.service.js';
import {
  PLATFORM_FEE_RATE,
  isCountedBookingStatus,
  roundMoney,
  summarizeBookings,
  type BookingFact,
} from './analytics/host-metrics.js';

const DEFAULT_CURRENCY = 'USD';

/** A period request. `from`/`to` are calendar dates (YYYY-MM-DD) in `timezone`. */
export interface EarningsPeriod {
  from: string;
  to: string;
  timezone?: string;
  currency?: PeriodFilter['currency'];
}

export interface EarningsSummary {
  gross: number;
  platform_fees: number;
  net: number;
  pending: number;
  released: number;
  /** Refunds returned to tenants (Σ refund_debit). Subtracted once from net. */
  refunds?: number;
  /** Net manual adjustments (Σ adjustment credits − debits). */
  adjustments?: number;
  /** Funds already paid out to the host wallet (Σ escrow_release). */
  paid_out?: number;
  /** Disputed-booking funds on hold — NOT withdrawable. */
  disputed?: number;
  /**
   * Available (withdrawable) balance = net − paid_out − disputed.
   * Includes only funds eligible for payout under policy.
   */
  available?: number;
  currency?: string;
  metadata?: {
    metric: 'earnings';
    window: DateRangeMetadata;
    currency: string;
    gross_or_net: 'net';
    includes_cancelled: false;
    booked_or_completed: 'booked';
  };
}

export class EarningsService {
  /**
   * Gross/net/pending/released earnings for a host over a calendar-day window,
   * computed from bookings (not the ledger). Uses the shared definitions in
   * analytics/host-metrics so the figures match the reconciled view's basis.
   */
  async getHostEarnings(
    hostId: string,
    from: string,
    to: string,
    currency: string = DEFAULT_CURRENCY,
    timezone?: string,
  ): Promise<ServiceResponse<EarningsSummary>> {
    if (!hostId) return { success: false, error: 'hostId is required' };

    const range = parseDateRange({ from, to, timezone });
    if (!range.success) {
      return { success: false, error: range.error };
    }
    const meta = range.data.meta;

    const { data, error } = await supabase
      .from('bookings')
      .select('total_price, status, created_at, properties!inner(owner_id)')
      .eq('properties.owner_id', hostId)
      .gte('created_at', meta.start)
      .lt('created_at', meta.end);

    if (error) return { success: false, error: error.message };

    const aggregate = summarizeBookings((data ?? []) as BookingFact[], meta);

    return {
      success: true,
      data: {
        gross: aggregate.gross,
        platform_fees: aggregate.platform_fees,
        net: aggregate.net,
        pending: aggregate.pending,
        released: aggregate.released,
        currency,
        metadata: {
          metric: 'earnings',
          window: meta,
          currency,
          gross_or_net: 'net',
          includes_cancelled: false,
          booked_or_completed: 'booked',
        },
      },
    };
  }

  /**
   * Reconciled earnings — derives the host's balances from the append-only
   * ledger (Feature 4 / #770). This is the auditable view: every credit and
   * debit is sourced from a settlement event, not a mutable summary row.
   *
   * Balance model (all ledger-derived unless noted):
   *   gross         Σ booking_payment credits (settled booking revenue)
   *   platform_fees Σ platform_fee debits
   *   refunds       Σ refund_debit debits (subtracted exactly once from net)
   *   adjustments   Σ adjustment credits − Σ adjustment debits
   *   net           gross − platform_fees − refunds + adjustments  (settled net)
   *   paid_out      Σ escrow_release credits (funds sent to the host wallet)
   *   pending       Reserved funds from Pending bookings NOT yet in the ledger
   *                 (in escrow, NOT withdrawable)
   *   disputed      Disputed-booking funds on hold (NOT withdrawable)
   *   available     net − paid_out − disputed  (only funds eligible for payout)
   *   released      Alias of `available`, kept for API/UI backward compatibility.
   *
   * The window is resolved once by the shared date-range parser and handed to
   * both the ledger and the booking query, so every figure uses the same
   * boundaries. See docs/HOST_ANALYTICS_METRICS.md.
   */
  async getReconciledEarnings(
    hostId: string,
    period: EarningsPeriod,
    currency: string = DEFAULT_CURRENCY,
  ): Promise<ServiceResponse<EarningsSummary>> {
    if (!hostId) return { success: false, error: 'hostId is required' };

    const range = parseDateRange({ from: period.from, to: period.to, timezone: period.timezone });
    if (!range.success) {
      return { success: false, error: range.error };
    }
    const meta = range.data.meta;
    const filter: PeriodFilter = {
      from: meta.start,
      to: meta.toInclusive,
      currency: period.currency,
    };

    // 1. Per-entry-type ledger breakdown (gross, fees, refunds, adjustments, paid_out, net).
    const breakdownResult = await getHostLedgerBalanceBreakdown(hostId, filter);
    if (!breakdownResult.success || !breakdownResult.data) {
      return { success: false, error: breakdownResult.error };
    }
    const b: LedgerBalanceBreakdown = breakdownResult.data;

    // 2. Reserved (pending) and disputed funds from bookings NOT yet settled /
    //    on hold. These are NOT in the ledger and must NOT be presented as
    //    withdrawable. Pending = reserved in escrow; Disputed = held.
    const pendingAndDisputed = await this.reservedAndDisputed(hostId, meta);

    const available = roundMoney(b.net - b.paid_out - pendingAndDisputed.disputed);

    return {
      success: true,
      data: {
        gross: b.gross,
        platform_fees: b.platform_fees,
        refunds: b.refunds,
        adjustments: b.adjustments_net,
        net: b.net,
        paid_out: b.paid_out,
        pending: roundMoney(pendingAndDisputed.pending),
        disputed: roundMoney(pendingAndDisputed.disputed),
        available,
        // Backward-compatible alias: "Released" = the withdrawable settled balance.
        released: available,
        currency,
        metadata: {
          metric: 'earnings',
          window: meta,
          currency,
          gross_or_net: 'net',
          includes_cancelled: false,
          booked_or_completed: 'booked',
        },
      },
    };
  }

  /**
   * Compute reserved (Pending) and held (Disputed) booking nets for a window.
   * Pending bookings are not yet in the ledger (funds in escrow); Disputed
   * bookings are settled but held. Neither is withdrawable. Cancelled bookings
   * are excluded so refunded bookings never reappear as "pending".
   */
  private async reservedAndDisputed(
    hostId: string,
    meta: DateRangeMetadata,
  ): Promise<{ pending: number; disputed: number }> {
    const { data, error } = await supabase
      .from('bookings')
      .select('total_price, status, created_at, properties!inner(owner_id)')
      .eq('properties.owner_id', hostId)
      .in('status', ['Pending', 'Disputed'])
      .gte('created_at', meta.start)
      .lt('created_at', meta.end);

    if (error || !data) return { pending: 0, disputed: 0 };

    let pending = 0;
    let disputed = 0;
    for (const row of data as Array<{ total_price: number | string; status: string }>) {
      if (!isCountedBookingStatus(row.status)) continue;
      const price = Number(row.total_price) || 0;
      const net = price * (1 - PLATFORM_FEE_RATE);
      if (row.status === 'Pending') pending += net;
      else if (row.status === 'Disputed') disputed += net;
    }
    return { pending, disputed };
  }
}

// Re-export ledger helpers for convenience
export { recordBookingSettlement };
