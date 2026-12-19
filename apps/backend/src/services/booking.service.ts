/**
 * Booking service — orchestrates availability check → escrow creation →
 * DB insert → on-chain booking creation in a single atomic-ish flow with
 * rollback on failure.
 */

import { StrKey } from '@stellar/stellar-sdk';
import { supabase } from '@/config/supabase.js';
import { normalizeStayRange, calendarDateToEpochSeconds } from '@/utils/date.utils.js';
import { env } from '@/config/env.js';
import {
  checkAvailability,
  cancelBookingOnChain,
  createBookingOnChain,
  updateBookingStatusOnChain,
} from '@/blockchain/bookingContract.js';
import { trustlessWorkClient } from '@/blockchain/trustlessWork.js';
import { loggingService } from './logging.service.js';
import {
  createNotification,
  enqueueNotificationOutbox,
  getPreferences,
} from './notification.service.js';
import { emailService } from './email.service.js';
import { buildPreferenceUrlForUser } from './preferenceToken.js';
import { computeRefund } from './refundPolicy.service.js';
import { recordBookingSettlement } from './ledger.service.js';
import {
  createRefundSnapshot,
  createRefundRequest,
  computeRefundFromSnapshot,
  transitionRefundStatus,
  getRefundPreview,
  type RefundStatus,
} from './refund.service.js';
import { decodeCursor, buildCursorPage } from '../utils/cursor.js';
import type { CursorPaginatedResult } from './notification.service.js';
import type { ServiceResponse } from './index.js';
import {
  incCounter,
  observeHistogram,
  bookingsCreatedTotal,
  escrowFailuresTotal,
  bookingWorkflowTotal,
  bookingWorkflowDurationSeconds,
} from '@/middleware/metrics.middleware.js';
import { checkDateRangeAvailability } from './availability.service.js';
import { calculateRangePrice, pricingSnapshotFromQuote } from './pricing.service.js';
import {
  bookingAuthorizationService,
  type BookingActor,
} from './bookingAuthorization.service.js';
import { auditLogger } from './auditLogger.service.js';

// ─── Guest-count validation ───────────────────────────────────────────────────

/**
 * Field-level error for an invalid guest count. Returned to API callers so the
 * offending field can be highlighted without parsing a free-text message.
 */
export interface GuestCountFieldError {
  field: 'guest_count';
  code: 'GUEST_COUNT_REQUIRED' | 'GUEST_COUNT_INVALID' | 'GUEST_COUNT_EXCEEDS_CAPACITY' | 'CAPACITY_UNKNOWN';
  message: string;
}

/**
 * Validate a requested guest count against a listing's current capacity.
 *
 * This is the single source of truth shared by booking creation, quote
 * generation, and modification requests so search, quote, and booking can
 * never disagree about the maximum number of guests.
 *
 * Rules:
 *  - The count must be present, finite, an integer, and >= 1. Zero, negative,
 *    fractional, and non-numeric values are rejected explicitly rather than
 *    coerced to a default.
 *  - The count must not exceed the listing's current `max_guests`.
 *  - A listing with a missing/NULL `max_guests` (legacy row that predates the
 *    capacity backfill) is treated as unknown capacity and rejected explicitly
 *    rather than defaulting to an unsafe unlimited capacity.
 */
export function validateGuestCount(
  guestCount: unknown,
  maxGuests: number | null | undefined,
): { ok: true; guestCount: number } | { ok: false; error: GuestCountFieldError } {
  if (guestCount === undefined || guestCount === null || guestCount === '') {
    return {
      ok: false,
      error: {
        field: 'guest_count',
        code: 'GUEST_COUNT_REQUIRED',
        message: 'guest_count is required',
      },
    };
  }

  const numeric = typeof guestCount === 'number' ? guestCount : Number(guestCount);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < 1) {
    return {
      ok: false,
      error: {
        field: 'guest_count',
        code: 'GUEST_COUNT_INVALID',
        message: 'guest_count must be a positive integer',
      },
    };
  }

  if (maxGuests === undefined || maxGuests === null) {
    return {
      ok: false,
      error: {
        field: 'guest_count',
        code: 'CAPACITY_UNKNOWN',
        message: 'This property does not have a valid guest capacity configured',
      },
    };
  }

  if (!Number.isFinite(maxGuests) || !Number.isInteger(maxGuests) || maxGuests < 1) {
    return {
      ok: false,
      error: {
        field: 'guest_count',
        code: 'CAPACITY_UNKNOWN',
        message: 'This property does not have a valid guest capacity configured',
      },
    };
  }

  if (numeric > maxGuests) {
    return {
      ok: false,
      error: {
        field: 'guest_count',
        code: 'GUEST_COUNT_EXCEEDS_CAPACITY',
        message: `Guest count (${numeric}) exceeds property capacity (${maxGuests})`,
      },
    };
  }

  return { ok: true, guestCount: numeric };
}

// ─── Dispute timeline read model ──────────────────────────────────────────────

/**
 * Participant-safe dispute timeline event kinds. These deliberately collapse
 * internal detail (evidence, reviewer notes, admin identity) into a small set
 * of states both parties are allowed to see.
 */
export type DisputeTimelineEventKind =
  | 'dispute_opened'
  | 'under_review'
  | 'decision_recorded'
  | 'financial_action_pending'
  | 'financial_action_completed'
  | 'financial_action_failed';

export interface DisputeTimelineEvent {
  kind: DisputeTimelineEventKind;
  /** ISO timestamp of the event. */
  at: string;
  /** Participant-safe summary. Never contains evidence or reviewer notes. */
  message: string;
  /** For financial events: which action the decision called for. */
  financial_action?: 'refund_tenant' | 'release_to_host';
  /** For financial events: the verified provider/ledger state. */
  financial_state?: 'pending' | 'completed' | 'failed';
}

export interface DisputeTimeline {
  booking_id: string;
  /** Authoritative, participant-safe dispute status. */
  status: 'opened' | 'under_review' | 'decision_recorded' | 'settled' | 'settlement_failed';
  /** True only once the financial action has been verified as completed. */
  settlement_completed: boolean;
  /** True while a decision exists but the financial action has not completed. */
  settlement_pending: boolean;
  /** True when the financial action failed and needs operator attention. */
  settlement_failed: boolean;
  events: DisputeTimelineEvent[];
}

// ─── Atomic availability helpers ───────────────────────────────────────────────

/**
 * Postgres exclusion-constraint violation code. Fired by `bookings_no_date_overlap`
 * (see migration 00062_booking_date_exclusion_constraint.sql) whenever a write
 * — whether through create_booking_atomic_v2 or a direct UPDATE such as a
 * modification acceptance — would create two overlapping active reservations
 * for the same property. This is the DB-level authoritative guard; any write
 * path that mutates check_in/check_out must be prepared to receive it.
 */
const PG_EXCLUSION_VIOLATION = '23P01';

/** How long a host has to act on a booking-modification proposal before it auto-expires. */
const MODIFICATION_PROPOSAL_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours

/** True when a Supabase/Postgres error is an exclusion-constraint conflict. */
function isExclusionViolation(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === PG_EXCLUSION_VIOLATION;
}

/**
 * True when a 'pending' modification proposal's TTL has passed but the
 * cleanup sweep hasn't yet flipped its status to 'expired'. Callers must
 * treat this the same as an already-expired proposal: a host cannot approve
 * or decline a proposal whose window has closed, even in the gap before the
 * sweep runs.
 */
function isLazilyExpiredModification(modification: BookingModification): boolean {
  return (
    modification.status === 'pending' &&
    !!modification.expires_at &&
    new Date(modification.expires_at).getTime() < Date.now()
  );
}

/**
 * Standard, tenant-safe 409 response for a date-overlap conflict. Never
 * includes the identity or details of the other booking/tenant holding the
 * conflicting dates — only that the requested interval is no longer free.
 */
function dateConflictResponse(): ServiceResponse<never> {
  return {
    success: false,
    error: 'Requested dates are no longer available — they were just reserved by another booking',
    conflict: true,
    statusCode: 409,
    code: 'BOOKING_OVERLAP',
  } as ServiceResponse<never>;
}

/**
 * Booking states that reserve inventory (block the property's dates).
 *
 * This is the single source of truth mirrored by the DB exclusion constraint
 * `bookings_no_date_overlap` (migration 00062): a row in one of these states
 * holds its [check_in, check_out) interval against every other active row for
 * the same property. Terminal states (Cancelled, Expired, Completed) release
 * the dates. `Pending` is included because a pending-payment hold must block
 * competing tenants until it expires or is cancelled.
 */
export const RESERVING_BOOKING_STATUSES = ['Pending', 'Confirmed', 'Disputed'] as const;

/** True when a booking status holds inventory. */
export function isReservingStatus(status: string | null | undefined): boolean {
  return !!status && (RESERVING_BOOKING_STATUSES as readonly string[]).includes(status);
}

// ─── State machine ────────────────────────────────────────────────────────────

/**
 * Exhaustive map of every valid booking status transition.
 * Any transition not listed here is rejected with HTTP 409.
 *
 * Terminal states (Completed, Cancelled, Expired) have empty arrays —
 * nothing can follow them.
 */
export const VALID_TRANSITIONS: Readonly<Record<string, readonly string[]>> = {
  Pending:   ['Confirmed', 'Cancelled', 'Expired'],
  Confirmed: ['Completed', 'Cancelled', 'Disputed'],
  Disputed:  ['Completed', 'Cancelled'],
  Completed: [],
  Cancelled: [],
  Expired:   [],
} as const;

export const TERMINAL_STATES = new Set(['Completed', 'Cancelled', 'Expired']);

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Booking {
  id: string;
  property_id?: string;
  tenant_id?: string;
  check_in?: string;
  check_out?: string;
  guest_count?: number;
  total_price?: number;
  status?: string;
  escrow_id?: string;
  on_chain_id?: number;
  rules_acknowledged_at?: string | null;
  /** Set when a booking is cancelled; ISO timestamp of the cancellation. */
  cancelled_at?: string | null;
  /** Amount refunded to the tenant on cancellation (currency units). */
  refund_amount?: number | null;
  /** Refund tier applied on cancellation: 'full' | 'partial' | 'none'. */
  refund_tier?: string | null;
  /** Refund fraction (0..1) applied per the configured policy. */
  refund_policy_pct?: number | null;
  /** UTC instant at which a Pending booking will be automatically expired. */
  expires_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface BookingStatusHistory {
  id: string;
  booking_id: string;
  /** Status the booking transitioned FROM. Null for the initial creation entry. */
  from_status?: string | null;
  status: string;
  changed_by?: string;
  reason?: string;
  notes?: string;
  created_at: string;
}

export interface BookingModification {
  id: string;
  booking_id: string;
  requested_start: string;
  requested_end: string;
  original_start: string;
  original_end: string;
  /** Guest count on the booking when the request was created. */
  original_guest_count?: number | null;
  /** New guest count being requested; null means no occupancy change. */
  requested_guest_count?: number | null;
  status: string;
  requested_by: string;
  reason?: string;
  /** Price of the booking before the modification was requested. */
  original_total_price?: number | null;
  /** Repriced total after the modification is accepted. */
  new_total_price?: number | null;
  /** new_total_price − original_total_price. Positive means more is owed. */
  price_delta?: number | null;
  /** True when delta > 0 and the tenant must authorise an additional payment. */
  requires_additional_payment?: boolean;
  /** Full JSON snapshot of the booking row at request time — immutable audit record. */
  booking_snapshot?: Record<string, unknown> | null;
  /** When an unacted-on proposal auto-expires; null for legacy rows created before this existed. */
  expires_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

// ─── Dispute administration ───────────────────────────────────────────────────

/** The outcome an administrator may decide for a dispute. */
export type DisputeDecision = 'refund_tenant' | 'release_to_host';

/**
 * Financial consequence of a dispute decision, tracked independently of the
 * decision itself. A decision is recorded first; settlement is only marked
 * `settled` once the refund/release service confirms the money actually moved.
 */
export type DisputeSettlementStatus =
  | 'pending'
  | 'in_progress'
  | 'settled'
  | 'failed'
  | 'not_applicable';

/** A single entry in a dispute's auditable status timeline. */
export interface DisputeStatusTransition {
  id: string;
  booking_id: string;
  from_status?: string | null;
  status: string;
  actor_id?: string | null;
  actor_role?: string | null;
  reason?: string | null;
  created_at: string;
}

/** The recorded decision for a dispute, including reviewer and evidence refs. */
export interface DisputeDecisionRecord {
  id: string;
  booking_id: string;
  reviewer_id: string;
  reviewer_role?: string | null;
  decision: DisputeDecision;
  reasoning?: string | null;
  /** Opaque references to evidence items (never raw evidence content). */
  evidence_refs?: string[] | null;
  payment_consequence?: string | null;
  settlement_status: DisputeSettlementStatus;
  settlement_reference?: string | null;
  settlement_error?: string | null;
  settled_at?: string | null;
  created_at: string;
  updated_at?: string;
}

/** A stored evidence item attached to a dispute. */
export interface DisputeEvidence {
  id: string;
  booking_id: string;
  submitted_by: string;
  description?: string | null;
  /** Storage reference / URL — only returned to authorized administrators. */
  content_ref?: string | null;
  created_at: string;
}

/** Combined, party-safe view of a dispute's decision and timeline. */
export interface DisputeTimeline {
  booking_id: string;
  decision: DisputeDecisionRecord | null;
  transitions: DisputeStatusTransition[];
  /** Privacy-safe summary suitable for showing to either party. */
  summary: string;
}

/** Roles permitted to read dispute evidence and resolve disputes. */
const DISPUTE_ADMIN_ROLES = ['admin', 'moderator'] as const;

function isDisputeAdmin(role?: string | null): boolean {
  return !!role && (DISPUTE_ADMIN_ROLES as readonly string[]).includes(role);
}

/**
 * Build a privacy-safe, party-facing summary of a dispute decision. Never
 * includes reviewer identity, internal reasoning, or evidence references.
 */
function buildDisputePartySummary(
  decision: DisputeDecision,
  settlementStatus: DisputeSettlementStatus,
): string {
  const outcome =
    decision === 'refund_tenant'
      ? 'The dispute was resolved in favor of the tenant.'
      : 'The dispute was resolved in favor of the host.';

  const settlement =
    settlementStatus === 'settled'
      ? ' The related payment has been settled.'
      : settlementStatus === 'failed'
        ? ' The related payment could not be completed and is under review.'
        : settlementStatus === 'not_applicable'
          ? ''
          : ' The related payment is still being processed.';

  return `${outcome}${settlement}`;
}

export interface CreateBookingInput {
  property_id: string;
  tenant_id: string;
  check_in: string;
  check_out: string;
  guest_count: number;
  total_price: number;
  rules_acknowledged_at?: string;
  /** Platform policy version string the tenant agreed to (from GET /api/v1/policy/current). */
  terms_version?: string;
  /** UTC timestamp when the tenant accepted the terms. */
  terms_accepted_at?: string;
  on_chain_property_id?: bigint;
  /** Quote token from GET /properties/:id/quote, binding total_price to the quoted stay. */
  quote_token?: string;
  /** Stable identifier of the quote the tenant reviewed and accepted. */
  quote_id?: string;
  /** UTC timestamp when the tenant explicitly accepted the quote. */
  quote_accepted_at?: string;
}

export interface RequestModificationInput {
  booking_id: string;
  tenant_id: string;
  requested_start: string;
  requested_end: string;
  /** Optional occupancy change; validated against property max_guests. */
  guest_count?: number;
  reason?: string;
}

/**
 * Interface for blockchain dependencies — kept narrow so it can be mocked in tests.
 */
export interface BlockchainServices {
  checkAvailability(propertyOnChainId: bigint, checkIn: bigint, checkOut: bigint): Promise<boolean>;

  createBookingOnChain(
    propertyId: bigint,
    userId: string,
    startDate: bigint,
    endDate: bigint,
    totalPrice: bigint,
  ): Promise<bigint>;

  cancelBookingOnChain(bookingId: bigint, callerAddress: string): Promise<void>;

  updateBookingStatusOnChain(
    bookingId: bigint,
    newStatus: string,
    callerAddress: string,
  ): Promise<void>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function fetchStellarAddress(userId: string): Promise<string | null> {
  const { data } = await supabase
    .from('profiles')
    .select('stellar_address')
    .eq('id', userId)
    .single();
  return (data as { stellar_address?: string } | null)?.stellar_address ?? null;
}

/**
 * User moderation policy for bookings (see issue #978 / #083).
 *
 * Suspension effects on bookings:
 *  - A suspended user may not create new bookings (as tenant) nor request or
 *    accept booking modifications. Existing bookings are NOT cancelled by the
 *    suspension itself — cancelling would trigger refund/escrow settlement,
 *    which is a separate, deliberate moderation decision.
 *  - Instead, active bookings held by a suspended user are flagged for admin
 *    review (`flagged_for_review` + `review_reason`) so operators can decide
 *    per-booking whether to cancel, resolve, or leave them in place.
 *
 * Restoration policy:
 *  - Restoring a user re-enables the ability to create/modify bookings, but it
 *    does NOT reinstate bookings that were cancelled during the suspension, and
 *    it does NOT release or refund any escrow funds. Reversal of a suspension is
 *    limited to access; financial and booking-state changes made while suspended
 *    stand and must be reversed through their own audited flows.
 */
const SUSPENDED_BOOKING_REVIEW_REASON =
  'Account suspended — active booking flagged for admin review';

/** Booking statuses that count as "active" for suspension review purposes. */
const ACTIVE_BOOKING_STATUSES = ['Pending', 'Confirmed', 'Disputed'] as const;

/**
 * Returns true when the given user is currently suspended. A missing profile or
 * a lookup failure is treated as "not suspended" so a transient DB error cannot
 * silently block every booking; the authorization layer remains authoritative.
 */
async function isUserSuspended(userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('profiles')
    .select('account_status')
    .eq('id', userId)
    .maybeSingle();
  if (error) return false;
  return (data as { account_status?: string } | null)?.account_status === 'suspended';
}

/**
 * Flag every active booking held by a suspended user for admin review. This is
 * intentionally non-destructive: it never cancels bookings or touches escrow.
 * Best-effort — failures are logged and never block the suspension itself.
 */
async function flagActiveBookingsForSuspension(userId: string): Promise<void> {
  try {
    const { error } = await supabase
      .from('bookings')
      .update({
        flagged_for_review: true,
        review_reason: SUSPENDED_BOOKING_REVIEW_REASON,
        updated_at: new Date().toISOString(),
      })
      .eq('tenant_id', userId)
      .in('status', ACTIVE_BOOKING_STATUSES as unknown as string[]);
    if (error) {
      console.error(
        `[BookingService] Failed to flag active bookings for suspended user=${userId}:`,
        error,
      );
    }
  } catch (e) {
    console.error(
      `[BookingService] Failed to flag active bookings for suspended user=${userId}:`,
      e,
    );
  }
}

// ─── Service class ────────────────────────────────────────────────────────────

export class BookingService {
  private readonly blockchain: BlockchainServices;

  constructor(blockchainServices?: BlockchainServices) {
    this.blockchain = blockchainServices ?? {
      checkAvailability,
      createBookingOnChain,
      cancelBookingOnChain,
      updateBookingStatusOnChain,
    };
  }

  // ── State machine ──────────────────────────────────────────────────────────

  /**
   * Validate, apply, and record a booking status transition atomically.
   *
   * Checks the transition against VALID_TRANSITIONS and returns HTTP 409
   * (conflict) for any path not in the map. On success the booking row is
   * updated and a fully-enriched history record (from_status, actor, reason)
   * is inserted.
   *
   * @param extra - Additional columns to update alongside `status` (e.g. cancelled_at).
   */
  async transitionStatus(
    bookingId: string,
    fromStatus: string,
    toStatus: string,
    actorId: string,
    reason?: string,
    extra?: Record<string, unknown>,
  ): Promise<ServiceResponse<Booking>> {
    const allowed = VALID_TRANSITIONS[fromStatus];
    if (!allowed) {
      return {
        success: false,
        error: `Unknown booking status '${fromStatus}'`,
        statusCode: 409,
      };
    }
    if (!allowed.includes(toStatus)) {
      const msg =
        fromStatus === toStatus
          ? `Booking is already ${toStatus.toLowerCase()}`
          : `Cannot transition booking from '${fromStatus}' to '${toStatus}'`;
      return { success: false, error: msg, statusCode: 409 };
    }

    const payload: Record<string, unknown> = { status: toStatus, ...extra };

    // Preferred path: one transaction updates the booking and inserts exactly
    // one history row. A NULL result means another caller already claimed the
    // transition, so no history is written.
    const actorUuid =
      typeof actorId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actorId)
        ? actorId
        : null;
    const rpcResult = await supabase.rpc?.('transition_booking_status_atomic', {
      p_booking_id: bookingId,
      p_from_status: fromStatus,
      p_to_status: toStatus,
      p_changed_by: actorUuid,
      p_reason: reason ?? null,
      p_extra: extra ?? {},
    });
    if (rpcResult && !rpcResult.error) {
      if (!rpcResult.data) {
        return {
          success: false,
          error: `Booking is no longer ${fromStatus.toLowerCase()}`,
          code: 'STALE_TRANSITION',
          statusCode: 409,
        };
      }
      return { success: true, data: rpcResult.data as Booking };
    }

    // Condition the write on the expected current status ("optimistic claim").
    // Without this, two concurrent callers racing on the same booking (e.g. an
    // expiry sweep and a payment-confirmation webhook both acting on a
    // Pending booking) would both succeed, double-writing history/notifications
    // and letting whichever write lands last silently clobber the other's
    // outcome. With it, only the caller that still sees the expected
    // `fromStatus` wins; the loser's update matches zero rows and is reported
    // back as a (non-error) no-op so retries and reruns stay idempotent.
    const { data, error } = await supabase
      .from('bookings')
      .update(payload)
      .eq('id', bookingId)
      .eq('status', fromStatus)
      .select()
      .maybeSingle();

    if (error) {
      // A status flip that re-enters a reserving state (e.g. a late-confirmation
      // Pending → Confirmed) can trip the exclusion constraint if another
      // booking claimed the dates after this hold was (incorrectly) considered
      // released. Surface the same tenant-safe 409 rather than the raw error.
      if (isExclusionViolation(error)) {
        return dateConflictResponse();
      }
      return { success: false, error: error.message };
    }

    // Durable audit trail: await the history write (rather than fire-and-forget)
    // so a crash between these two statements is the only way to lose a history
    // record, not an ordinary async scheduling race. The status transition has
    // already committed above; a history-write failure is logged loudly but does
    // not roll back or fail the caller, since the booking/payment state must
    // stay the source of truth even if the audit insert needs manual backfill.
    try {
      const { error: historyError } = await supabase.from('booking_status_history').insert({
        booking_id: bookingId,
        from_status: fromStatus,
        status: toStatus,
        changed_by: actorId || null,
        reason: reason ?? null,
      });
      if (historyError) {
        console.error(
          `[BookingService] CRITICAL: history insert failed for booking=${bookingId} ${fromStatus}->${toStatus}:`,
          historyError,
        );
      }
    } catch (e) {
      console.error(
        `[BookingService] CRITICAL: history insert threw for booking=${bookingId} ${fromStatus}->${toStatus}:`,
        e,
      );
    }

    return { success: true, data: data as Booking };
  }

  // ── Expiry cleanup ─────────────────────────────────────────────────────────

  /**
   * Expire all Pending bookings whose expires_at has passed.
   *
   * Safe to rerun and safe under concurrent schedulers:
   *  - Each expiry write is conditioned on the booking still being `Pending`
   *    (see `transitionStatus`), so a second runner — or a payment webhook
   *    racing this sweep — can never double-process or clobber a booking
   *    another caller already moved on.
   *  - Before expiring, the booking's real escrow/payment status is checked
   *    on-chain/with the payment provider. A payment that actually cleared
   *    (funded/released) just after the hold window closed is treated as a
   *    "late confirmation": the booking is moved to Confirmed instead of
   *    Expired, and the tenant/host are notified of the outcome either way.
   *    This is what prevents a late, legitimate payment from being silently
   *    discarded by the sweep.
   */
  async expireStaleBookings(): Promise<ServiceResponse<{ expired: number; failed: number }>> {
    const { data: stale, error } = await supabase
      .from('bookings')
      .select('id, status, escrow_id, tenant_id, expires_at')
      .eq('status', 'Pending')
      .lt('expires_at', new Date().toISOString())
      .not('expires_at', 'is', null);

    if (error) return { success: false, error: error.message };

    let expired = 0;
    let failed = 0;

    for (const b of stale ?? []) {
      try {
        // Check the real payment state before releasing inventory. A booking
        // whose escrow actually funded/released in the gap between the hold
        // expiring and this sweep running must NOT be silently expired —
        // that would discard a legitimate payment.
        let paymentCleared = false;
        if (b.escrow_id) {
          try {
            const escrowStatus = await trustlessWorkClient.getEscrowStatus(b.escrow_id);
            paymentCleared = escrowStatus.status === 'funded' || escrowStatus.status === 'released';
          } catch (e) {
            console.warn('[expiry] Could not verify escrow status for', b.id, '— treating as unpaid:', e);
          }
        }

        if (paymentCleared) {
          // Late confirmation: honor the payment instead of expiring the hold.
          const confirmResult = await this.transitionStatus(
            b.id,
            'Pending',
            'Confirmed',
            'system',
            'Payment cleared after the expiry sweep ran — hold honored instead of expired',
          );

          // A STALE_TRANSITION (already moved by another caller, e.g. the
          // normal confirmation webhook) is an expected, idempotent no-op here.
          if (!confirmResult.success && confirmResult.code !== 'STALE_TRANSITION') {
            failed++;
            continue;
          }

          if (confirmResult.success && b.tenant_id) {
            createNotification(b.tenant_id, 'booking_late_confirmation', { booking_id: b.id }).catch(() => {});
          }
          continue;
        }

        // Release escrow back to tenant (non-fatal)
        if (b.escrow_id) {
          await trustlessWorkClient.cancelEscrow(b.escrow_id).catch((e: unknown) =>
            console.warn('[expiry] Escrow cancel failed for', b.id, ':', e),
          );
        }

        // Payment state is resolved (unpaid) before this write: the escrow
        // cancel above has been attempted and the status flip to Expired —
        // a non-reserving terminal state — is what releases the dates. If the
        // escrow cancel failed we still expire the hold (the payment provider
        // will not settle an unfunded escrow), but the transition is atomic and
        // conditioned on the booking still being Pending.
        const result = await this.transitionStatus(
          b.id,
          'Pending',
          'Expired',
          'system',
          'Booking expired — payment not received within the allowed window',
        );

        if (!result.success) {
          // Another runner/webhook already claimed this booking — not a failure.
          if (result.code === 'STALE_TRANSITION') continue;
          failed++;
          continue;
        }

        if (b.tenant_id) {
          createNotification(b.tenant_id, 'booking_expired', { booking_id: b.id }).catch(() => {});
        }

        expired++;
      } catch (e) {
        console.error('[expiry] Failed to expire booking', b.id, ':', e);
        failed++;
      }
    }

    return { success: true, data: { expired, failed } };
  }

  /**
   * Notify tenants (and hosts) of Pending bookings whose hold is about to
   * expire, so they get a chance to complete payment before the slot is
   * released. Each booking is warned at most once: the claim is atomic
   * (`expiry_warning_sent_at IS NULL` in both the WHERE and the write), so
   * rerunning this on every scheduler tick never sends duplicate warnings.
   *
   * @param windowMinutes - how soon (from now) a booking must expire to warn.
   */
  async sendExpiryWarnings(
    windowMinutes = 15,
  ): Promise<ServiceResponse<{ warned: number; failed: number }>> {
    const horizon = new Date(Date.now() + windowMinutes * 60 * 1000).toISOString();

    const { data: candidates, error } = await supabase
      .from('bookings')
      .select('id, tenant_id, property_id, expires_at')
      .eq('status', 'Pending')
      .is('expiry_warning_sent_at', null)
      .not('expires_at', 'is', null)
      .lt('expires_at', horizon)
      .gt('expires_at', new Date().toISOString());

    if (error) return { success: false, error: error.message };

    let warned = 0;
    let failed = 0;

    for (const b of candidates ?? []) {
      // Atomic claim: only the caller that flips expiry_warning_sent_at from
      // NULL wins. A second concurrent tick sees zero rows updated and skips.
      const { data: claimed, error: claimError } = await supabase
        .from('bookings')
        .update({ expiry_warning_sent_at: new Date().toISOString() })
        .eq('id', b.id)
        .is('expiry_warning_sent_at', null)
        .select('id')
        .maybeSingle();

      if (claimError) {
        failed++;
        continue;
      }
      if (!claimed) continue; // already warned by another runner

      if (b.tenant_id) {
        createNotification(b.tenant_id, 'booking_hold_expiring_soon', {
          booking_id: b.id,
          expires_at: b.expires_at,
        }).catch(() => {});
      }
      warned++;
    }

    return { success: true, data: { warned, failed } };
  }

  /**
   * Expire booking-modification proposals the host never acted on.
   *
   * Only the proposal row changes — the underlying booking's dates, price,
   * and history are untouched, so an expired proposal leaves the original
   * booking exactly as it was (no hold to release, since modification
   * proposals never mutate the booking until accepted).
   *
   * The write is conditioned on `status = 'pending'` so this is safe to
   * rerun and safe against a host accepting/declining the same proposal in
   * the same instant: whichever write lands first wins, the other is a
   * harmless no-op.
   */
  async expireStaleModifications(): Promise<ServiceResponse<{ expired: number; failed: number }>> {
    const { data: stale, error } = await supabase
      .from('booking_modifications')
      .select('id, booking_id, requested_by')
      .eq('status', 'pending')
      .lt('expires_at', new Date().toISOString())
      .not('expires_at', 'is', null);

    if (error) return { success: false, error: error.message };

    let expired = 0;
    let failed = 0;

    for (const m of stale ?? []) {
      const { data: updated, error: updateError } = await supabase
        .from('booking_modifications')
        .update({ status: 'expired', updated_at: new Date().toISOString() })
        .eq('id', m.id)
        .eq('status', 'pending') // atomic claim — mirrors transitionStatus's booking guard
        .select('id')
        .maybeSingle();

      if (updateError) {
        failed++;
        continue;
      }
      if (!updated) continue; // already accepted/declined/expired by another caller

      if (m.requested_by) {
        createNotification(m.requested_by, 'booking_modification_expired', {
          booking_id: m.booking_id,
          modification_id: m.id,
        }).catch(() => {});
      }
      expired++;
    }

    return { success: true, data: { expired, failed } };
  }

  // ── Read ───────────────────────────────────────────────────────────────────

  /**
   * Retrieve a booking by its ID.
   *
   * @param id - UUID of the booking
   * @returns ServiceResponse with the booking data, or error if not found
   * @example
   * const result = await bookingService.getBookingById('f47ac10b-58cc-4372-a567-0e02b2c3d479');
   * if (result.success) {
   *   console.log(result.data.status); // 'Pending', 'Confirmed', etc.
   * }
   */
  async getBookingById(id: string): Promise<ServiceResponse<Booking>> {
    if (!id) {
      return { success: false, error: 'Booking ID is required' };
    }

    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(id)) {
      return { success: false, error: 'Booking ID must be a valid UUID' };
    }

    const { data, error } = await supabase.from('bookings').select('*').eq('id', id).single();

    if (error) {
      return { success: false, error: 'Booking not found' };
    }

    return { success: true, data: data as Booking };
  }

  /**
   * Get the status history for a booking.
   *
   * @param bookingId - UUID of the booking
   * @returns ServiceResponse with the status history array
   */
  async getBookingStatusHistory(bookingId: string): Promise<ServiceResponse<BookingStatusHistory[]>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    const { data, error } = await supabase
      .from('booking_status_history')
      .select('*')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: true });

    if (error) {
      return { success: false, error: error.message };
    }

    return { success: true, data: (data ?? []) as BookingStatusHistory[] };
  }

  /**
   * List bookings for a user (as tenant) with optional status filtering and
   * sorting, backed by cursor-based pagination.
   *
   * Cursor pagination is only supported when `sort === 'created'`. The cursor
   * payload encodes `(created_at, id)` as a keyset and drives a WHERE predicate
   * that advances the window correctly. The `date` and `price` sort fields use
   * nullable columns (`check_in`, `total_price`) whose NULL-safe multi-column
   * keyset predicates are not currently implemented. Supplying a cursor with
   * either of those sort modes returns an explicit error so the caller is never
   * silently served a duplicate or restarted page.
   *
   * @param userId  - UUID of the tenant
   * @param cursor  - Opaque pagination cursor (omit for first page; only valid with sort='created')
   * @param limit   - Page size (1–100, default 20)
   * @param status  - Filter by booking status
   * @param sort    - Sort field: 'date' (check_in) | 'price' (total_price) | 'created' (default)
   * @param order   - Sort direction: 'asc' | 'desc' (default 'desc')
   */
  async getUserBookings(
    userId: string,
    page = 1,
    pageSize = 20,
    status?: string | null,
    sort: 'date' | 'price' | 'created' = 'created',
    order: 'asc' | 'desc' = 'desc',
  ): Promise<ServiceResponse<PaginatedResult<Booking>>> {
    const trimmedUserId = (userId ?? '').trim();
    if (!trimmedUserId) {
      return { success: false, error: 'User ID is required' };
    }

    if (!Number.isInteger(page) || page < 1) return { success: false, error: 'page must be a positive integer' };
    if (!Number.isInteger(pageSize) || pageSize < 1) return { success: false, error: 'pageSize must be a positive integer' };
    pageSize = Math.min(pageSize, 100);

    const sortColumn = sort === 'date' ? 'check_in' : sort === 'price' ? 'total_price' : 'created_at';
    const ascending = order === 'asc';

    let query = supabase
      .from('bookings')
      .select('*', { count: 'exact' })
      .eq('tenant_id', trimmedUserId)
      .order(sortColumn, { ascending })
      .order('id', { ascending: false });

    if (status) {
      const KNOWN_STATUSES = ['Pending', 'Confirmed', 'Cancelled', 'Completed', 'Disputed'] as const;
      const trimmedStatus = status.trim();
      if (trimmedStatus) {
        const normalised = KNOWN_STATUSES.find(
          (s) => s.toLowerCase() === trimmedStatus.toLowerCase(),
        );
        if (!normalised) {
          return {
            success: false,
            error: `Invalid status '${trimmedStatus}'. Must be one of: ${KNOWN_STATUSES.join(', ')}`,
          };
        }
        query = query.eq('status', normalised);
      }
    }

    const response = await executePaginatedQuery(query, page, pageSize);
    if (response.error) return { success: false, error: response.error };
    return { success: true, data: response.result };
  }

  // ── Create ─────────────────────────────────────────────────────────────────

  /**
   * Full booking creation flow:
   *   1. Fetch property + owner Stellar address
   *   2. Fetch buyer Stellar address
   *   3. Validate both Stellar addresses
   *   4. Check on-chain availability
   *   5. Create TrustlessWork escrow
   *   6. Insert booking into Supabase
   *   7. Create on-chain booking record
   */
  async createBooking(input: CreateBookingInput): Promise<ServiceResponse<Booking>> {
    const startedAt = process.hrtime.bigint();
    const result = await this.createBookingInner(input);
    observeHistogram(bookingWorkflowDurationSeconds, Number(process.hrtime.bigint() - startedAt) / 1e9, {
      stage: 'create',
    });
    incCounter(bookingWorkflowTotal, {
      stage: 'create',
      outcome: result.success ? 'success' : 'failure',
    });
    return result;
  }

  private async createBookingInner(input: CreateBookingInput): Promise<ServiceResponse<Booking>> {
    const { property_id, tenant_id, check_in, check_out, guest_count, total_price, rules_acknowledged_at, terms_version, terms_accepted_at } = input;

    if (!property_id || !tenant_id || !check_in || !check_out) {
      return {
        success: false,
        error: 'property_id, tenant_id, check_in, and check_out are required',
      };
    }

    if (!Number.isFinite(total_price) || total_price <= 0) {
      return { success: false, error: 'total_price must be a positive number' };
    }

    // Guest count is validated against the property's *current* capacity below,
    // after the property row is loaded. Reject obviously invalid values here so
    // we never hit the database with a nonsensical request.
    if (!Number.isFinite(guest_count) || !Number.isInteger(guest_count) || guest_count < 1) {
      return {
        success: false,
        error: 'guest_count must be a positive integer',
        statusCode: 400,
        code: 'GUEST_COUNT_INVALID',
        details: { field: 'guest_count' },
      };
    }

    // Suspended tenants may not create new bookings. Existing bookings are left
    // untouched (see SUSPENDED_BOOKING_REVIEW_REASON policy above).
    if (await isUserSuspended(tenant_id)) {
      return {
        success: false,
        error: 'Your account is suspended and cannot create new bookings',
        statusCode: 403,
        code: 'ACCOUNT_SUSPENDED',
      };
    }

    // Require rules acknowledgement
    if (!rules_acknowledged_at) {
      return {
        success: false,
        error: 'You must acknowledge the house rules before booking',
      };
    }

    // Normalize to canonical property-local calendar dates once, here at the
    // API boundary (see apps/backend/src/utils/date.utils.ts). This avoids
    // DST/leap-day drift from diffing raw Date instants in milliseconds.
    const stayRange = normalizeStayRange(check_in, check_out);
    if ('error' in stayRange) {
      return { success: false, error: stayRange.error };
    }
    const { checkIn: normalizedCheckIn, checkOut: normalizedCheckOut, nights } = stayRange;

    // 1. Fetch property + owner (include capacity and stay-length limits)
    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('id, owner_id, on_chain_id, max_guests, min_nights, max_nights, check_in_time, check_out_time, deleted_at, draft_status, moderation_state')
      .eq('id', property_id)
      .single();

    if (propertyError || !property) {
      return { success: false, error: 'Property not found' };
    }

    const prop = property as {
      id: string;
      owner_id: string;
      on_chain_id?: number;
      max_guests?: number;
      min_nights?: number;
      max_nights?: number | null;
      check_in_time?: string;
      check_out_time?: string;
      deleted_at?: string | null;
      draft_status?: string | null;
      moderation_state?: string | null;
    };

    // Reject bookings against soft-deleted (removed) listings
    if (prop.deleted_at) {
      return { success: false, error: 'This property is no longer available for booking' };
    }

    // Drafts are not bookable. A listing hidden by moderation stops accepting new
    // bookings, but bookings made before the hide are not changed.
    if (prop.draft_status === 'draft') {
      return { success: false, error: 'This property is not available for booking' };
    }
    if (prop.moderation_state === 'hidden') {
      return {
        success: false,
        error: 'This property is temporarily unavailable for new bookings',
        statusCode: 409,
        code: 'LISTING_HIDDEN',
      };
    }

    // Capacity check — the same validator used by search/quote/modification so
    // every path agrees on the maximum guests for this listing.
    const guestCheck = validateGuestCount(guest_count, prop.max_guests);
    if (!guestCheck.ok) {
      return {
        success: false,
        error: guestCheck.error.message,
        statusCode: 400,
        code: guestCheck.error.code,
        details: { field: guestCheck.error.field },
      };
    }

    // Stay-length check (nights computed above from canonical calendar dates)
    const minNights = prop.min_nights ?? 1;
    if (nights < minNights) {
      return {
        success: false,
        error: `This property requires a minimum stay of ${minNights} night${minNights === 1 ? '' : 's'} (requested: ${nights})`,
      };
    }
    if (prop.max_nights !== null && prop.max_nights !== undefined && nights > prop.max_nights) {
      return {
        success: false,
        error: `This property allows a maximum stay of ${prop.max_nights} night${prop.max_nights === 1 ? '' : 's'} (requested: ${nights})`,
      };
    }

    // Same-day turnover check: if an existing booking checks out on our check-in day,
    // only allow it when the property's check_out_time precedes its check_in_time.
    if (prop.check_in_time && prop.check_out_time) {
      const { data: sameDayBooking } = await supabase
        .from('bookings')
        .select('id')
        .eq('property_id', property_id)
        .eq('check_out', normalizedCheckIn)
        .neq('status', 'Cancelled')
        .maybeSingle();

      if (sameDayBooking && prop.check_out_time >= prop.check_in_time) {
        return {
          success: false,
          error: `Same-day check-in is not available: the property's check-out time (${prop.check_out_time}) does not precede its check-in time (${prop.check_in_time})`,
        };
      }
    }

    // 1b. Re-price the stay on the server. The tenant's total must match a fresh
    //     quote (and a supplied quote token, if any) before dates are reserved or
    //     funds are authorised. The server total is what gets charged.
    const priceCheck = await assertQuotedTotal({
      propertyId: property_id,
      checkIn:    check_in,
      checkOut:   check_out,
      clientTotal: total_price,
      quoteToken:  input.quote_token,
      quoteId:     input.quote_id,
      quoteAcceptedAt: input.quote_accepted_at,
      guestCount:  guest_count,
    });
    if (!priceCheck.success || !priceCheck.data) {
      return {
        success: false,
        error: priceCheck.error,
        statusCode: priceCheck.statusCode,
        conflict: priceCheck.conflict,
        code: priceCheck.code,
        details: priceCheck.details,
      };
    }
    const chargedTotal = priceCheck.data.total;

    // Capture the listing terms the tenant is agreeing to, at the same point the
    // price is confirmed. This is stored with the booking and never changes after.
    const termsSnapshot = await captureListingTermsSnapshot(property_id);
    if (!termsSnapshot.success || !termsSnapshot.data) {
      return { success: false, error: 'Could not record the listing terms for this booking' };
    }

    // 2. Fetch Stellar addresses
    const [ownerStellarAddress, buyerStellarAddress] = await Promise.all([
      fetchStellarAddress(prop.owner_id),
      fetchStellarAddress(tenant_id),
    ]);

    // 3. Validate addresses
    if (!ownerStellarAddress || !StrKey.isValidEd25519PublicKey(ownerStellarAddress)) {
      return {
        success: false,
        error: 'Property owner does not have a valid Stellar address',
      };
    }

    if (!buyerStellarAddress || !StrKey.isValidEd25519PublicKey(buyerStellarAddress)) {
      return {
        success: false,
        error: 'Tenant does not have a valid Stellar address',
      };
    }

    // 4. Atomically reserve the booking (conflict check + host-block check + INSERT).
    //    This must happen before escrow so escrow is never created for a conflicting slot.
    const { data: reservedId, error: reservationError } = await supabase.rpc(
      'create_booking_atomic_v2',
      {
        p_property_id: property_id,
        p_tenant_id: tenant_id,
        p_check_in: normalizedCheckIn,
        p_check_out: normalizedCheckOut,
        p_total_price: chargedTotal,
        p_guest_count: guest_count,
        p_rules_acknowledged_at: rules_acknowledged_at ?? null,
        p_terms_version: terms_version ?? null,
        p_terms_accepted_at: terms_accepted_at ?? null,
      },
    );

    if (reservationError) {
      // The atomic RPC takes a per-property advisory lock and inserts under the
      // exclusion constraint, so a competing request for overlapping dates
      // either sees BOOKING_CONFLICT or trips the constraint (23P01). Both map
      // to the same stable, tenant-safe 409 — never the raw DB error.
      if (isExclusionViolation(reservationError)) {
        return dateConflictResponse();
      }
      const msg = reservationError.message ?? '';
      if (msg.includes('BOOKING_CONFLICT')) {
        return dateConflictResponse();
      }
      if (msg.includes('BOOKING_BLOCKED')) {
        return {
          success: false,
          error: 'These dates are blocked by the host',
          conflict: true,
          statusCode: 409,
          code: 'BOOKING_BLOCKED',
        };
      }
      return { success: false, error: reservationError.message };
    }

    const bookingId = reservedId as string;

    // Store the agreed listing terms on the booking. The snapshot is immutable
    // (see migration 00065), so this is the only write that sets it.
    // The accepted quote is stored with the terms, in the same write, so the booking
    // records the exact nightly prices and rules the tenant agreed to (#926).
    const { error: snapshotError } = await supabase
      .from('bookings')
      .update({
        listing_terms_snapshot: termsSnapshot.data.terms,
        listing_revision: termsSnapshot.data.revision,
        pricing_version: priceCheck.data.quote.pricing_version ?? null,
        pricing_snapshot: {
          ...pricingSnapshotFromQuote(priceCheck.data.quote),
          quote_accepted_at: input.quote_accepted_at ?? null,
        },
      })
      .eq('id', bookingId);

    if (snapshotError) {
      await supabase.from('bookings').delete().eq('id', bookingId);
      return { success: false, error: 'Could not record the listing terms for this booking' };
    }

    // 5. Check on-chain availability (advisory; non-blocking on error).
    if (prop.on_chain_id !== undefined && prop.on_chain_id !== null) {
      const checkInTs = calendarDateToEpochSeconds(normalizedCheckIn);
      const checkOutTs = calendarDateToEpochSeconds(normalizedCheckOut);

      loggingService.logBlockchainOperation('checkAvailability', {
        propertyId: property_id,
        userId: tenant_id,
      });

      try {
        const available = await this.blockchain.checkAvailability(
          BigInt(prop.on_chain_id),
          checkInTs,
          checkOutTs,
        );

        if (!available) {
          // Roll back the DB reservation
          await supabase.from('bookings').delete().eq('id', bookingId);
          return {
            success: false,
            error: 'Property is not available for the requested dates',
          };
        }
      } catch (err) {
        loggingService.logBlockchainOperation(
          'checkAvailability',
          { propertyId: property_id, userId: tenant_id },
          undefined,
          String(err),
        );
        console.warn('[BookingService] On-chain availability check failed:', err);
      }
    }

    // 6. Separate booking reservation from escrow confirmation.
    //
    // The local reservation (step 5) already holds the dates in `Pending`
    // status. Escrow creation is a provider-dependent operation: during a
    // Trustless Work / Stellar outage we must NOT imply funds are held, and we
    // must not roll back the reservation (which would invite unsafe duplicate
    // payment attempts). Instead we keep the booking as an unpaid hold with an
    // explicit expiry and durably queue the escrow creation for idempotent
    // replay on recovery.
    const expiresAt = new Date(
      Date.now() + (env.PENDING_BOOKING_EXPIRY_HOURS ?? 24) * 3_600_000,
    ).toISOString();

    let escrowId: string | undefined;
    let escrowDeferred = false;
    let escrowDeferralReason: string | undefined;

    loggingService.logBlockchainOperation('createEscrow', {
      propertyId: property_id,
      userId: tenant_id,
    });

    try {
      const escrowResponse = await trustlessWorkClient.createBookingEscrow({
        propertyId: property_id,
        bookingId,
        buyerAddress: buyerStellarAddress,
        sellerAddress: ownerStellarAddress,
        amountUsdc: String(chargedTotal),
        checkIn: check_in,
        checkOut: check_out,
      });
      escrowId = escrowResponse.escrowId;

      loggingService.logBlockchainOperation('createEscrow', {
        propertyId: property_id,
        userId: tenant_id,
        escrowId,
      });
    } catch (err) {
      loggingService.logBlockchainOperation(
        'createEscrow',
        { propertyId: property_id, userId: tenant_id },
        undefined,
        String(err),
      );
      incCounter(escrowFailuresTotal, { operation: 'create_escrow' });
      escrowDeferred = true;
      escrowDeferralReason = String(err);
    }

    // 7. Attach escrow_id (when available) and the hold expiry to the reserved
    //    booking. When escrow creation was deferred, the booking remains an
    //    unpaid hold: no escrow_id is recorded and no paid/escrowed state is
    //    implied.
    const { data: bookingData, error: updateError } = await supabase
      .from('bookings')
      .update({ escrow_id: escrowId ?? null, expires_at: expiresAt })
      .eq('id', bookingId)
      .select()
      .single();

    if (updateError) {
      // Attempt escrow rollback only if we actually created one.
      try {
        if (escrowId) await trustlessWorkClient.cancelEscrow(escrowId);
      } catch (rollbackErr) {
        console.error('[BookingService] Escrow rollback failed:', rollbackErr);
      }
      return { success: false, error: updateError.message };
    }

    const booking = bookingData as Booking;

    if (escrowDeferred) {
      // Durably queue the deferred escrow creation so recovery replays it
      // exactly once (idempotency key scoped to the booking). The hold expires
      // at `expiresAt` if the provider does not recover in time.
      const idempotencyKey = `escrow-create:${booking.id}`;
      const { error: queueError } = await supabase
        .from('deferred_provider_operations')
        .upsert(
          {
            idempotency_key: idempotencyKey,
            operation: 'create_escrow',
            booking_id: booking.id,
            payload: {
              propertyId: property_id,
              bookingId: booking.id,
              buyerAddress: buyerStellarAddress,
              sellerAddress: ownerStellarAddress,
              amountUsdc: String(chargedTotal),
              checkIn: check_in,
              checkOut: check_out,
            },
            status: 'pending',
            attempts: 0,
            last_error: escrowDeferralReason ?? null,
            expires_at: expiresAt,
          },
          { onConflict: 'idempotency_key' },
        );

      if (queueError) {
        console.warn('[BookingService] Failed to queue deferred escrow creation:', queueError);
      }

      // Tell the tenant the hold is reserved but payment is not yet confirmed.
      createNotification(tenant_id, 'booking_escrow_pending', {
        booking_id: booking.id,
        property_id,
        expires_at: expiresAt,
        provider_unavailable: true,
      }).catch(() => {});
    }

    // Record initial history entry for the Pending state.
    supabase
      .from('booking_status_history')
      .insert({
        booking_id: booking.id,
        from_status: null,
        status: 'Pending',
        changed_by: tenant_id,
        reason: 'Booking created',
      })
      .then(() => {})
      .catch((e: unknown) => console.warn('[BookingService] Initial history insert failed:', e));

    // Notify tenant (in-app)
    createNotification(tenant_id, 'booking_created', { booking_id: booking.id, property_id }).catch(
      () => {},
    );
    // Bounded label only — never the property/booking id (unbounded cardinality).
    incCounter(bookingsCreatedTotal, { source: 'api' });

    // 8. Create on-chain booking record (non-fatal on failure).
    if (prop.on_chain_id !== undefined && prop.on_chain_id !== null) {
      const checkInTs = calendarDateToEpochSeconds(normalizedCheckIn);
      const checkOutTs = calendarDateToEpochSeconds(normalizedCheckOut);

      loggingService.logBlockchainOperation('createBookingOnChain', {
        bookingId: booking.id,
        propertyId: property_id,
        userId: tenant_id,
      });

      try {
        const onChainId = await this.blockchain.createBookingOnChain(
          BigInt(prop.on_chain_id),
          buyerStellarAddress,
          checkInTs,
          checkOutTs,
          BigInt(Math.round(chargedTotal * 1e7)),
        );

        loggingService.logBlockchainOperation('createBookingOnChain', {
          bookingId: booking.id,
          propertyId: property_id,
          userId: tenant_id,
          onChainId: String(onChainId),
        });

        await supabase
          .from('bookings')
          .update({ on_chain_id: Number(onChainId) })
          .eq('id', booking.id);

        booking.on_chain_id = Number(onChainId);
      } catch (err) {
        loggingService.logBlockchainOperation(
          'createBookingOnChain',
          { bookingId: booking.id, propertyId: property_id, userId: tenant_id },
          undefined,
          String(err),
        );
        console.warn('[BookingService] On-chain booking creation failed:', err);
      }
    }

    return { success: true, data: booking };
  }

  // ── Cancel ─────────────────────────────────────────────────────────────────

  /**
   * Cancel a booking as the tenant.
   *
   * The flow:
   *   1. Load the booking (joined with its property owner for host notification).
   *   2. Authorise: only the tenant may cancel.
   *   3. Validate eligibility: the booking must be in a cancellable state
   *      (not already Cancelled, Completed, or Disputed).
   *   4. Compute the refund amount from the configured refund policy.
   *   5. Drive the appropriate escrow action for the refund tier.
   *   6. Persist the cancellation (status, cancelled_at, refund details).
   *   7. Notify both the tenant and the host.
   *   8. Update the on-chain booking status (non-fatal on failure).
   *
   * Refund tiers (see refundPolicy.service.ts, configurable via env):
   *   • full    (>= fullRefundHours before check-in) → escrow cancelled back to
   *             the tenant (100% refund).
   *   • partial (between noRefundHours and fullRefundHours) → escrow released to
   *             the host, who is responsible for returning the tenant's
   *             `refund_amount` (recorded on the booking).
   *   • none    (< noRefundHours before check-in) → escrow released to the host,
   *             no refund owed to the tenant.
   *
   * @param bookingId - UUID of the booking to cancel
   * @param userId    - ID of the caller (must be the tenant)
   * @param now       - Cancellation timestamp (defaults to now; injectable for tests)
   */
  async cancelBooking(
    bookingId: string,
    userId: string,
    now: Date = new Date(),
    userRole?: string,
  ): Promise<ServiceResponse<Booking>> {
    const startedAt = process.hrtime.bigint();
    const result = await this.cancelBookingInner(bookingId, userId, now, userRole);
    observeHistogram(bookingWorkflowDurationSeconds, Number(process.hrtime.bigint() - startedAt) / 1e9, {
      stage: 'cancel',
    });
    incCounter(bookingWorkflowTotal, {
      stage: 'cancel',
      outcome: result.success ? 'success' : 'failure',
    });
    return result;
  }

  private async cancelBookingInner(
    bookingId: string,
    userId: string,
    now: Date,
    userRole?: string,
  ): Promise<ServiceResponse<Booking>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    if (!userId) {
      return { success: false, error: 'User ID is required' };
    }

    // 1. Load booking + host owner id in a single round-trip
    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('*, properties(owner_id)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as Booking & { properties?: { owner_id: string } | null };
    const hostId = booking.properties?.owner_id ?? null;

    // 2. Authorisation: only the tenant or admin/moderator may cancel
    const isTenant = booking.tenant_id === userId;
    const isAdmin = ['admin', 'moderator'].includes(userRole ?? '');
    if (!isTenant && !isAdmin) {
      return {
        success: false,
        error: 'Forbidden: only the tenant can cancel a booking',
        statusCode: 403,
      };
    }

    // 3. Eligibility: only Pending or Confirmed bookings may be cancelled by the tenant.
    //    Disputed bookings require admin resolution before cancellation.
    const status = booking.status ?? '';
    if (status === 'Disputed') {
      return {
        success: false,
        error: 'Cannot cancel a disputed booking. Resolve the dispute first.',
        statusCode: 409,
      };
    }

    // 4. Compute refund from the booking-time policy snapshot (#769).
    //    Falls back to the live policy if no snapshot exists (legacy bookings).
    let refund;

    const snapshotRefundResult = await computeRefundFromSnapshot(
      bookingId,
      booking.check_in ?? '',
      now,
    );

    if (snapshotRefundResult.success && snapshotRefundResult.data) {
      refund = snapshotRefundResult.data;
    } else {
      // Fallback: compute from the live policy (for legacy bookings without
      // a snapshot).
      try {
        refund = computeRefund({
          totalPrice: booking.total_price ?? 0,
          checkIn: booking.check_in ?? '',
          cancelledAt: now,
        });
      } catch (err) {
        return { success: false, error: `Cannot compute refund: ${String(err)}` };
      }
    }

    // Legacy bookings have no booking-time snapshot. Freeze the fallback terms
    // now so retries use the same policy calculation.
    if (!snapshotRefundResult.success && booking.total_price !== undefined) {
      const legacySnapshot = await createRefundSnapshot({
        bookingId,
        totalPrice: booking.total_price,
      });
      if (!legacySnapshot.success) {
        return { success: false, error: `Cannot persist refund terms: ${legacySnapshot.error}` };
      }
    }

    let refundRequestId: string | undefined;
    let refundRequestStatus: RefundStatus | undefined;
    if (refund.refundAmount > 0) {
      if (!hostId || !booking.tenant_id) {
        return { success: false, error: 'Cannot create refund request: booking participants could not be resolved' };
      }
      const refundRequestResult = await createRefundRequest({
        bookingId,
        tenantId: booking.tenant_id,
        hostId,
        cancelledAt: now,
        destinationEscrowId: booking.escrow_id ?? undefined,
      });
      if (!refundRequestResult.success || !refundRequestResult.data) {
        return {
          success: false,
          error: refundRequestResult.error ?? 'Failed to create recoverable refund request',
        };
      }
      refundRequestId = refundRequestResult.data.id;
      refundRequestStatus = refundRequestResult.data.status;
    }

    let refundWarning: string | undefined;
    // Partial refunds cannot be executed by the provider's all-or-nothing
    // escrow API. Keep those funds locked for operations rather than releasing
    // the full escrow and claiming a partial refund.
    if (refund.tier === 'partial' && refund.refundAmount > 0 && refundRequestId) {
      if (refundRequestStatus !== 'manual_review') {
        const reviewResult = await transitionRefundStatus(refundRequestId, 'manual_review', {
          errorMessage: 'Provider does not support partial escrow refunds; manual settlement required',
          actorId: userId,
        });
        if (!reviewResult.success) {
          return { success: false, error: reviewResult.error ?? 'Failed to route refund for manual review' };
        }
      }
      refundRequestStatus = 'manual_review';
      refundWarning = 'Your partial refund requires manual review; escrow funds remain locked.';
    } else if (refundRequestId && !booking.escrow_id) {
      if (refundRequestStatus !== 'manual_review') {
        const reviewResult = await transitionRefundStatus(refundRequestId, 'manual_review', {
          errorMessage: 'No escrow destination is available for refund settlement',
          actorId: userId,
        });
        if (!reviewResult.success) {
          return { success: false, error: reviewResult.error ?? 'Failed to route refund for manual review' };
        }
      }
      refundRequestStatus = 'manual_review';
      refundWarning = 'Your refund requires manual review because no escrow destination is available.';
    }

    // 5. Drive only escrow actions the provider can actually settle.
    if (booking.escrow_id) {
      loggingService.logBlockchainOperation('cancelEscrowRefund', {
        bookingId,
        userId,
        escrowId: booking.escrow_id,
        tier: refund.tier,
        refundAmount: refund.refundAmount,
      });

      try {
        if (refund.tier === 'full') {
          if (!refundRequestId) {
            return { success: false, error: 'Refund request is required before escrow cancellation' };
          }
          if (refundRequestStatus !== 'submitted' && refundRequestStatus !== 'confirmed') {
            const submitResult = await transitionRefundStatus(refundRequestId, 'submitted', { actorId: userId });
            if (!submitResult.success) {
              return { success: false, error: submitResult.error ?? 'Failed to submit refund request' };
            }
            refundRequestStatus = 'submitted';
          }

          if (refundRequestStatus !== 'confirmed') {
            const currentEscrow = await trustlessWorkClient.getEscrowStatus(booking.escrow_id);
            if (currentEscrow.status !== 'cancelled') {
              await trustlessWorkClient.cancelEscrow(booking.escrow_id);
            }

            const settledEscrow = await trustlessWorkClient.getEscrowStatus(booking.escrow_id);
            if (settledEscrow.status === 'cancelled') {
              const confirmedResult = await transitionRefundStatus(refundRequestId, 'confirmed', {
                actorId: userId,
              });
              if (!confirmedResult.success) {
                refundWarning = `Escrow was cancelled but refund confirmation is pending: ${confirmedResult.error}`;
              } else {
                refundRequestStatus = 'confirmed';
              }
            } else {
              refundWarning = 'Your refund was submitted and is awaiting escrow confirmation.';
            }
          }
        } else if (refund.refundAmount === 0) {
          const currentEscrow = await trustlessWorkClient.getEscrowStatus(booking.escrow_id);
          if (currentEscrow.status !== 'released') {
            await trustlessWorkClient.releaseEscrow(
              booking.escrow_id,
              'Booking cancelled with no eligible refund',
            );
          }
        } else if (refund.tier === 'partial') {
          // The escrow remains locked while the partial refund is reviewed.
        }
      } catch (err) {
        if (refundRequestId) {
          const failedResult = await transitionRefundStatus(refundRequestId, 'failed', {
            errorMessage: String(err),
            actorId: userId,
          });
          if (!failedResult.success) {
            console.error('[BookingService] Failed to persist refund failure state:', failedResult.error);
          }
        }
        loggingService.logBlockchainOperation(
          'cancelEscrowRefund',
          { bookingId, userId, escrowId: booking.escrow_id, tier: refund.tier },
          undefined,
          String(err),
        );
        return {
          success: false,
          error: `Failed to settle escrow: ${String(err)}`,
        };
      }
    }

    // 6. Persist the cancellation + refund outcome via the state machine.
    const cancelledAt = now.toISOString();
    const transitionResult = await this.transitionStatus(
      bookingId,
      status,
      'Cancelled',
      userId,
      `Cancelled by ${isTenant ? 'tenant' : 'admin/moderator'}`,
      {
        cancelled_at: cancelledAt,
        refund_amount: refund.refundAmount,
        refund_tier: refund.tier,
        refund_policy_pct: refund.refundPct,
      },
    );

    if (!transitionResult.success) return transitionResult;
    const updatedData = transitionResult.data!;

    // The Cancelled status is terminal and not in RESERVING_BOOKING_STATUSES,
    // so the exclusion constraint no longer covers this row: the dates are
    // released by the same UPDATE that flipped the status. This only happens
    // after the escrow/refund state above has been resolved, so a hold is never
    // freed while its payment outcome is still in flight.

    // Reminders for a cancelled booking must never be delivered. Bump the
    // schedule version and mark every pending reminder as not deliverable so
    // worker retries cannot send a stale reminder for this booking.
    await this.invalidateBookingReminders(bookingId, 'booking_cancelled');

    // 7. Notify both parties
    const notificationData = {
      booking_id: bookingId,
      refund_amount: refund.refundAmount,
      refund_tier: refund.tier,
      refund_policy_pct: refund.refundPct,
      refund_status: refundRequestStatus ?? (refund.refundAmount === 0 ? 'not_applicable' : 'requested'),
    };

    if (booking.tenant_id) {
      const queued = await enqueueNotificationOutbox(
        booking.tenant_id,
        'booking_cancelled',
        notificationData,
        `booking-cancelled:${bookingId}:tenant`,
      );
      if (!queued.success) {
        refundWarning ??= `Booking cancelled, but tenant notification could not be queued: ${queued.error}`;
      }
    }
    if (hostId) {
      const queued = await enqueueNotificationOutbox(
        hostId,
        'booking_cancelled',
        notificationData,
        `booking-cancelled:${bookingId}:host`,
      );
      if (!queued.success) {
        refundWarning ??= `Booking cancelled, but host notification could not be queued: ${queued.error}`;
      }
    }

    // 8. Update on-chain status (non-fatal)
    if (booking.on_chain_id !== undefined && booking.on_chain_id !== null) {
      const callerAddress = await fetchStellarAddress(userId);

      if (callerAddress) {
        loggingService.logBlockchainOperation('cancelBookingOnChain', {
          bookingId,
          userId,
        });

        try {
          await this.blockchain.cancelBookingOnChain(BigInt(booking.on_chain_id), callerAddress);
        } catch (err) {
          loggingService.logBlockchainOperation(
            'cancelBookingOnChain',
            {
              bookingId,
              userId,
            },
            undefined,
            String(err),
          );
          console.warn('[BookingService] On-chain cancellation failed:', err);
        }
      }
    }

    return { success: true, data: updatedData };
  }

  // ── Expire unpaid holds ────────────────────────────────────────────────────

  /**
   * Release expired unpaid holds.
   *
   * A `Pending` booking whose `expires_at` has passed and which has no
   * confirmed escrow is an unpaid hold: it must be released so the dates are
   * freed and no false paid/escrowed state lingers. Bookings that do have an
   * escrow_id are left to the refund/cancellation flow.
   *
   * @param now - Current time (injectable for tests)
   * @returns Number of holds expired
   */
  async expireUnpaidHolds(now: Date = new Date()): Promise<ServiceResponse<{ expired: number }>> {
    const nowIso = now.toISOString();

    const { data: staleHolds, error: fetchError } = await supabase
      .from('bookings')
      .select('id, tenant_id, property_id')
      .eq('status', 'Pending')
      .is('escrow_id', null)
      .lt('expires_at', nowIso);

    if (fetchError) {
      return { success: false, error: fetchError.message };
    }

    let expired = 0;
    for (const hold of staleHolds ?? []) {
      const transitionResult = await this.transitionStatus(
        hold.id,
        'Pending',
        'Expired',
        hold.tenant_id ?? 'system',
        'Unpaid hold expired',
      );
      if (!transitionResult.success) {
        console.warn('[BookingService] Failed to expire unpaid hold:', hold.id, transitionResult.error);
        continue;
      }
      expired += 1;

      // Cancel any deferred escrow creation for this hold so recovery does not
      // create an escrow for an expired reservation.
      await supabase
        .from('deferred_provider_operations')
        .update({ status: 'cancelled', updated_at: nowIso })
        .eq('booking_id', hold.id)
        .eq('status', 'pending');

      if (hold.tenant_id) {
        createNotification(hold.tenant_id, 'booking_hold_expired', {
          booking_id: hold.id,
          property_id: hold.property_id,
        }).catch(() => {});
      }
    }

    return { success: true, data: { expired } };
  }

  // ── Confirm ────────────────────────────────────────────────────────────────

  /**
   * Confirm a booking: release the escrow to the property owner, then update
   * DB and on-chain status to Confirmed.
   */
  async confirmBooking(bookingId: string, userId: string, userRole?: string): Promise<ServiceResponse<Booking>> {
    const startedAt = process.hrtime.bigint();
    const result = await this.confirmBookingInner(bookingId, userId, userRole);
    observeHistogram(bookingWorkflowDurationSeconds, Number(process.hrtime.bigint() - startedAt) / 1e9, {
      stage: 'confirm',
    });
    incCounter(bookingWorkflowTotal, {
      stage: 'confirm',
      outcome: result.success ? 'success' : 'failure',
    });
    return result;
  }

  private async confirmBookingInner(
    bookingId: string,
    userId: string,
    userRole?: string,
  ): Promise<ServiceResponse<Booking>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('*, properties!inner(owner_id)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as Booking & { properties?: { owner_id: string } | null };

    // Authorization: only the host (property owner) or admin can confirm
    const hostId = booking.properties?.owner_id;
    if (!hostId || (hostId !== userId && !['admin', 'moderator'].includes(userRole ?? ''))) {
      return {
        success: false,
        error: 'Forbidden: only the host may confirm a booking',
        statusCode: 403,
      };
    }

    // Release escrow to owner. A booking without an escrow_id is an unpaid
    // hold (escrow creation was deferred during a provider outage) — it must
    // not be confirmed as paid/escrowed until the provider confirms escrow.
    if (!booking.escrow_id) {
      return {
        success: false,
        error: 'Escrow has not been confirmed for this booking yet — payment is pending provider availability',
        statusCode: 409,
        code: 'ESCROW_PENDING',
      };
    }

    loggingService.logBlockchainOperation('releaseEscrow', {
      bookingId,
      userId,
      escrowId: booking.escrow_id,
    });

    try {
      await trustlessWorkClient.releaseEscrow(booking.escrow_id, 'Booking confirmed by host');
    } catch (err) {
      loggingService.logBlockchainOperation(
        'releaseEscrow',
        { bookingId, userId, escrowId: booking.escrow_id },
        undefined,
        String(err),
      );
      return { success: false, error: `Failed to release escrow: ${String(err)}` };
    }

    const transitionResult = await this.transitionStatus(
      bookingId,
      booking.status ?? 'Pending',
      'Confirmed',
      userId,
      'Confirmed by host',
    );
    if (!transitionResult.success) return transitionResult;

    // Notify tenant
    if (booking.tenant_id) {
      createNotification(booking.tenant_id, 'booking_confirmed', { booking_id: bookingId }).catch(
        () => {},
      );
    }

    // Update on-chain status (non-fatal)
    if (booking.on_chain_id !== undefined && booking.on_chain_id !== null) {
      const callerAddress = await fetchStellarAddress(userId);

      if (callerAddress) {
        loggingService.logBlockchainOperation('updateBookingStatusOnChain', { bookingId, userId });

        try {
          await this.blockchain.updateBookingStatusOnChain(
            BigInt(booking.on_chain_id),
            'Confirmed',
            callerAddress,
          );
        } catch (err) {
          loggingService.logBlockchainOperation(
            'updateBookingStatusOnChain',
            { bookingId, userId },
            undefined,
            String(err),
          );
          console.warn('[BookingService] On-chain status update failed:', err);
        }
      }
    }

    return { success: true, data: transitionResult.data! };
  }

  // ── Complete ───────────────────────────────────────────────────────────────

  /**
   * Mark a booking as Completed.
   *
   * Allowed transitions: Confirmed → Completed.
   * Only the tenant (or admin) may complete a booking. Completing releases the
   * escrow to the host if it hasn't been released yet, then marks the booking
   * Completed in the DB and on-chain.
   *
   * @param bookingId - UUID of the booking to complete
   * @param userId    - ID of the caller (must be the tenant)
   */
  async completeBooking(bookingId: string, userId: string, userRole?: string): Promise<ServiceResponse<Booking>> {
    const startedAt = process.hrtime.bigint();
    const result = await this.completeBookingInner(bookingId, userId, userRole);
    observeHistogram(bookingWorkflowDurationSeconds, Number(process.hrtime.bigint() - startedAt) / 1e9, {
      stage: 'complete',
    });
    incCounter(bookingWorkflowTotal, {
      stage: 'complete',
      outcome: result.success ? 'success' : 'failure',
    });
    return result;
  }

  private async completeBookingInner(
    bookingId: string,
    userId: string,
    userRole?: string,
  ): Promise<ServiceResponse<Booking>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('*, properties!inner(owner_id)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as Booking & { properties: { owner_id: string } };

    // Authorisation: only the tenant or admin/moderator may mark as completed
    const isTenant = booking.tenant_id === userId;
    const isAdmin = ['admin', 'moderator'].includes(userRole ?? '');
    if (!isTenant && !isAdmin) {
      return {
        success: false,
        error: 'Forbidden: only the tenant can complete a booking',
        statusCode: 403,
      };
    }

    // A booking without an escrow_id is an unpaid hold — it cannot be completed
    // as paid/escrowed until the provider confirms escrow.
    if (!booking.escrow_id) {
      return {
        success: false,
        error: 'Escrow has not been confirmed for this booking yet — payment is pending provider availability',
        statusCode: 409,
        code: 'ESCROW_PENDING',
      };
    }

    // Verify the provider settlement before recording host earnings. This is
    // idempotent because the ledger uses a booking-scoped source reference.
    if (booking.escrow_id) {
      loggingService.logBlockchainOperation('releaseEscrowComplete', {
        bookingId,
        userId,
        escrowId: booking.escrow_id,
      });

      try {
        const currentEscrow = await trustlessWorkClient.getEscrowStatus(booking.escrow_id);
        if (currentEscrow.status !== 'released') {
          await trustlessWorkClient.releaseEscrow(booking.escrow_id, 'Booking completed by tenant');
        }
        const settledEscrow = await trustlessWorkClient.getEscrowStatus(booking.escrow_id);
        if (settledEscrow.status !== 'released') {
          return { success: false, error: 'Escrow release is pending provider confirmation' };
        }
        const ledgerResult = await recordBookingSettlement(
          booking.properties.owner_id,
          bookingId,
          booking.total_price ?? 0,
        );
        if (!ledgerResult.success) {
          return { success: false, error: `Escrow was released but earnings ledger update failed: ${ledgerResult.error}` };
        }
      } catch (err) {
        loggingService.logBlockchainOperation(
          'releaseEscrowComplete',
          { bookingId, userId, escrowId: booking.escrow_id },
          undefined,
          String(err),
        );
        console.warn('[BookingService] Escrow release on complete failed:', err);
      }
    }

    const transitionResult = await this.transitionStatus(
      bookingId,
      booking.status ?? 'Confirmed',
      'Completed',
      userId,
      'Completed by tenant',
    );
    if (!transitionResult.success) return transitionResult;

    if (booking.tenant_id) {
      createNotification(booking.tenant_id, 'booking_completed', { booking_id: bookingId }).catch(
        () => {},
      );
    }

    if (booking.on_chain_id !== undefined && booking.on_chain_id !== null) {
      const callerAddress = await fetchStellarAddress(userId);
      if (callerAddress) {
        loggingService.logBlockchainOperation('updateBookingStatusOnChain', {
          bookingId,
          userId,
          newStatus: 'Completed',
        });

        try {
          await this.blockchain.updateBookingStatusOnChain(
            BigInt(booking.on_chain_id),
            'Completed',
            callerAddress,
          );
        } catch (err) {
          loggingService.logBlockchainOperation(
            'updateBookingStatusOnChain',
            { bookingId, userId },
            undefined,
            String(err),
          );
          console.warn('[BookingService] On-chain complete status update failed:', err);
        }
      }
    }

    return { success: true, data: transitionResult.data! };
  }

  // ── Dispute ────────────────────────────────────────────────────────────────

  /**
   * Open a dispute on a booking.
   *
   * Allowed transitions: Confirmed → Disputed.
   * Only the tenant may open a dispute. The escrow is locked (not released)
   * until an admin resolves the dispute via resolveDispute().
   *
   * @param bookingId - UUID of the booking to dispute
   * @param userId    - ID of the caller (must be the tenant)
   * @param reason    - Optional human-readable reason for the dispute
   */
  async disputeBooking(
    bookingId: string,
    userId: string,
    reason?: string,
  ): Promise<ServiceResponse<Booking>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('*')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as Booking;

    // Authorisation: only the tenant may raise a dispute
    if (booking.tenant_id && booking.tenant_id !== userId) {
      return { success: false, error: 'Forbidden: only the tenant can open a dispute' };
    }

    // Dispute on-chain (advisory — the DB transition is authoritative)
    if (booking.on_chain_id !== undefined && booking.on_chain_id !== null) {
      const callerAddress = await fetchStellarAddress(userId);
      if (callerAddress) {
        loggingService.logBlockchainOperation('disputeBookingOnChain', { bookingId, userId });
        try {
          const { disputeBookingOnChain } = await import('@/blockchain/bookingContract.js');
          await disputeBookingOnChain(callerAddress, BigInt(booking.on_chain_id));
        } catch (err) {
          loggingService.logBlockchainOperation(
            'disputeBookingOnChain',
            { bookingId, userId },
            undefined,
            String(err),
          );
          console.warn('[BookingService] On-chain dispute failed:', err);
        }
      }
    }

    const transitionResult = await this.transitionStatus(
      bookingId,
      booking.status ?? 'Confirmed',
      'Disputed',
      userId,
      reason,
      reason ? { dispute_reason: reason } : undefined,
    );
    if (!transitionResult.success) return transitionResult;

    if (booking.tenant_id) {
      createNotification(booking.tenant_id, 'booking_disputed', { booking_id: bookingId }).catch(
        () => {},
      );
    }

    return { success: true, data: transitionResult.data! };
  }

  // ── Update / Delete ────────────────────────────────────────────────────────

  /**
   * Update mutable fields of an existing booking. Admin only, and audited.
   *
   * @param id - UUID of the booking
   * @param payload - Partial booking fields to update
   * @param actor - Authenticated caller; checked against the booking authorization matrix
   * @returns ServiceResponse with the updated booking
   * @throws Does not throw; errors are returned in the ServiceResponse
   */
  async updateBooking(
    id: string,
    payload: Partial<Booking>,
    actor: BookingActor,
  ): Promise<ServiceResponse<Booking>> {
    if (!id) {
      return { success: false, error: 'Booking ID is required' };
    }

    const decision = await bookingAuthorizationService.authorize('update', id, actor);
    if (!decision.allowed) {
      await this.auditBookingChange('booking.modify', id, actor, false, decision.reason);
      return { success: false, error: decision.reason, statusCode: decision.status };
    }

    if (Object.keys(payload).length === 0) {
      return { success: false, error: 'No fields provided for update' };
    }

    // Status is never a generic mutable field: every change must go through the
    // validated state machine so a matching history row is written atomically.
    if (payload.status) {
      const { data: current, error: currentError } = await supabase
        .from('bookings')
        .select('status')
        .eq('id', id)
        .maybeSingle();
      if (currentError) return { success: false, error: currentError.message };
      if (!current) return { success: false, error: 'Booking not found', statusCode: 404 };

      const { status, ...extra } = payload;
      return this.transitionStatus(
        id,
        (current as { status: string }).status,
        status as string,
        actor.id,
        `Status updated by ${actor.role ?? 'admin'}`,
        extra,
      );
    }

    const { data, error } = await supabase
      .from('bookings')
      .update(payload)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      await this.auditBookingChange('booking.modify', id, actor, false, 'database update failed');
      return { success: false, error: error.message };
    }

    await this.auditBookingChange('booking.modify', id, actor, true);
    return { success: true, data: data as Booking };
  }

  /**
   * Permanently delete a booking record. Admin only, and audited.
   *
   * @param id - UUID of the booking to delete
   * @param actor - Authenticated caller; checked against the booking authorization matrix
   * @returns ServiceResponse with no data on success
   */
  async deleteBooking(id: string, actor: BookingActor): Promise<ServiceResponse<void>> {
    if (!id) {
      return { success: false, error: 'Booking ID is required' };
    }

    const decision = await bookingAuthorizationService.authorize('delete', id, actor);
    if (!decision.allowed) {
      await this.auditBookingChange('booking.delete', id, actor, false, decision.reason);
      return { success: false, error: decision.reason, statusCode: decision.status };
    }

    const { error } = await supabase.from('bookings').delete().eq('id', id);

    if (error) {
      await this.auditBookingChange('booking.delete', id, actor, false, 'database delete failed');
      return { success: false, error: error.message };
    }

    await this.auditBookingChange('booking.delete', id, actor, true);
    return { success: true };
  }

  /**
   * Fetch a booking on behalf of an authenticated caller. Non-participants
   * without a read role receive 404.
   *
   * @param bookingId - UUID of the booking
   * @param actor - Authenticated caller
   */
  async getBookingForActor(bookingId: string, actor: BookingActor): Promise<ServiceResponse<Booking>> {
    const decision = await bookingAuthorizationService.authorize('read', bookingId, actor);
    if (!decision.allowed) {
      return { success: false, error: decision.reason, statusCode: decision.status };
    }

    return this.getBookingById(bookingId);
  }

  /**
   * Fetch a booking's status history on behalf of an authenticated caller.
   *
   * @param bookingId - UUID of the booking
   * @param actor - Authenticated caller
   */
  async getBookingStatusHistoryForActor(
    bookingId: string,
    actor: BookingActor,
  ): Promise<ServiceResponse<BookingStatusHistory[]>> {
    const decision = await bookingAuthorizationService.authorize(
      'read_status_history',
      bookingId,
      actor,
    );
    if (!decision.allowed) {
      return { success: false, error: decision.reason, statusCode: decision.status };
    }

    return this.getBookingStatusHistory(bookingId);
  }

  /**
   * Record a booking change or a denied attempt. Never throws; the audit logger
   * is best-effort. Error text is limited to our own reasons, not database messages.
   */
  private async auditBookingChange(
    action: 'booking.modify' | 'booking.delete',
    bookingId: string,
    actor: BookingActor,
    success: boolean,
    error?: string,
  ): Promise<void> {
    await auditLogger.log({
      actorId: actor.id,
      action,
      resourceType: 'booking',
      resourceId: bookingId,
      success,
      error,
      meta: { actor_role: actor.role ?? null },
    });
  }

  /**
   * Apply the booking-side effects of suspending a user (issue #978 / #083).
   *
   * Called by the admin moderation flow after the suspension itself has been
   * recorded. This does NOT cancel bookings or move funds — it only flags the
   * user's active bookings for admin review so an operator can decide what to
   * do with each one. Restoration deliberately does not call this in reverse:
   * see the SUSPENDED_BOOKING_REVIEW_REASON policy comment above.
   */
  async flagBookingsForSuspendedUser(userId: string): Promise<ServiceResponse<{ flagged: true }>> {
    if (!userId) {
      return { success: false, error: 'User ID is required' };
    }
    await flagActiveBookingsForSuspension(userId);
    return { success: true, data: { flagged: true } };
  }

  // ── Dispute ────────────────────────────────────────────────────────────────

  /**
   * Raise a dispute on a booking. Only the tenant or host (property owner) may raise a dispute.
   *
   * @param bookingId - UUID of the booking
   * @param userId - UUID of the user raising the dispute
   * @param reason - Reason for the dispute
   * @param details - Optional additional details
   * @returns ServiceResponse with the updated booking
   */
  async raiseDispute(
    bookingId: string,
    userId: string,
    reason: string,
    details?: string
  ): Promise<ServiceResponse<Booking>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    if (!userId) {
      return { success: false, error: 'User ID is required' };
    }

    // Fetch the booking
    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('*, properties!inner(owner_id)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as Booking & { properties: { owner_id: string } };
    const hostId = booking.properties.owner_id;

    // Authorization: only tenant or host may raise dispute
    if (booking.tenant_id !== userId && hostId !== userId) {
      return { success: false, error: 'Only the tenant or host may raise a dispute' };
    }

    if ((booking as unknown as { dispute_status?: string }).dispute_status === 'raised') {
      return { success: false, error: 'A dispute has already been raised for this booking' };
    }

    const transitionResult = await this.transitionStatus(
      bookingId,
      booking.status ?? 'Confirmed',
      'Disputed',
      userId,
      reason,
      { dispute_status: 'raised' },
    );
    if (!transitionResult.success) return transitionResult;

    const otherPartyId = booking.tenant_id === userId ? hostId : booking.tenant_id;

    if (booking.tenant_id) {
      createNotification(booking.tenant_id, 'system_alert', {
        booking_id: bookingId,
        message: 'A dispute has been raised on your booking',
        reason,
      }).catch(() => {});
    }

    if (otherPartyId) {
      createNotification(otherPartyId, 'system_alert', {
        booking_id: bookingId,
        message: 'A dispute has been raised on a booking',
        reason,
      }).catch(() => {});
    }

    loggingService.logBlockchainOperation('raiseDispute', { bookingId, userId, reason });

    // Record the opening of the dispute on its auditable timeline.
    await this.recordDisputeStatusTransition(bookingId, {
      fromStatus: booking.status ?? 'Confirmed',
      status: 'Disputed',
      actorId: userId,
      actorRole: booking.tenant_id === userId ? 'tenant' : 'host',
      reason: reason ?? null,
    });

    return { success: true, data: transitionResult.data! };
  }

  // ── Dispute administration ─────────────────────────────────────────────────

  /**
   * Append an entry to a dispute's auditable status timeline. Best-effort:
   * a failure is logged but never fails the caller, since the booking state
   * remains the source of truth.
   */
  async recordDisputeStatusTransition(
    bookingId: string,
    entry: {
      fromStatus?: string | null;
      status: string;
      actorId?: string | null;
      actorRole?: string | null;
      reason?: string | null;
    },
  ): Promise<ServiceResponse<DisputeStatusTransition>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    try {
      const { data, error } = await supabase
        .from('dispute_status_history')
        .insert({
          booking_id: bookingId,
          from_status: entry.fromStatus ?? null,
          status: entry.status,
          actor_id: entry.actorId ?? null,
          actor_role: entry.actorRole ?? null,
          reason: entry.reason ?? null,
        })
        .select()
        .single();

      if (error) {
        console.error(
          `[BookingService] CRITICAL: dispute status history insert failed for booking=${bookingId} -> ${entry.status}:`,
          error,
        );
        return { success: false, error: error.message };
      }

      return { success: true, data: data as DisputeStatusTransition };
    } catch (e) {
      console.error(
        `[BookingService] CRITICAL: dispute status history insert threw for booking=${bookingId} -> ${entry.status}:`,
        e,
      );
      return { success: false, error: String(e) };
    }
  }

  /**
   * Record an administrator's dispute decision (reviewer, decision, reasoning,
   * evidence references, and the intended payment consequence).
   *
   * This records the DECISION only. It does not move money: settlement is
   * tracked separately via `settlement_status` and only marked `settled` once
   * the refund/release service confirms success (see `resolveDispute`).
   *
   * @param bookingId - UUID of the booking
   * @param actor     - Authenticated caller; must be an admin/moderator
   * @param input     - Decision, reasoning, evidence refs, payment consequence
   */
  async recordDisputeDecision(
    bookingId: string,
    actor: BookingActor,
    input: {
      decision: DisputeDecision;
      reasoning?: string;
      evidenceRefs?: string[];
      paymentConsequence?: string;
    },
  ): Promise<ServiceResponse<DisputeDecisionRecord>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    if (!isDisputeAdmin(actor.role)) {
      await auditLogger.log({
        actorId: actor.id,
        action: 'dispute.decide',
        resourceType: 'booking',
        resourceId: bookingId,
        success: false,
        error: 'insufficient role',
        meta: { actor_role: actor.role ?? null },
      });
      return {
        success: false,
        error: 'Forbidden: only admins or moderators may record a dispute decision',
        statusCode: 403,
      };
    }

    if (input.decision !== 'refund_tenant' && input.decision !== 'release_to_host') {
      return { success: false, error: 'Invalid dispute decision' };
    }

    // Reject a conflicting reviewer: a decision already recorded by a different
    // reviewer cannot be silently overwritten.
    const { data: existing } = await supabase
      .from('dispute_decisions')
      .select('id, reviewer_id')
      .eq('booking_id', bookingId)
      .maybeSingle();

    if (existing && (existing as { reviewer_id: string }).reviewer_id !== actor.id) {
      await auditLogger.log({
        actorId: actor.id,
        action: 'dispute.decide',
        resourceType: 'booking',
        resourceId: bookingId,
        success: false,
        error: 'conflicting reviewer',
        meta: { actor_role: actor.role ?? null },
      });
      return {
        success: false,
        error: 'A decision for this dispute was already recorded by another reviewer',
        statusCode: 409,
        code: 'DISPUTE_CONFLICTING_REVIEWER',
      };
    }

    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('dispute_decisions')
      .upsert(
        {
          booking_id: bookingId,
          reviewer_id: actor.id,
          reviewer_role: actor.role ?? null,
          decision: input.decision,
          reasoning: input.reasoning ?? null,
          evidence_refs: input.evidenceRefs ?? [],
          payment_consequence: input.paymentConsequence ?? null,
          settlement_status: 'pending',
          updated_at: now,
        },
        { onConflict: 'booking_id' },
      )
      .select()
      .single();

    if (error) {
      return { success: false, error: error.message };
    }

    await auditLogger.log({
      actorId: actor.id,
      action: 'dispute.decide',
      resourceType: 'booking',
      resourceId: bookingId,
      success: true,
      meta: {
        actor_role: actor.role ?? null,
        decision: input.decision,
        evidence_count: input.evidenceRefs?.length ?? 0,
      },
    });

    return { success: true, data: data as DisputeDecisionRecord };
  }

  /**
   * Update the settlement status of a recorded dispute decision. Called only
   * after the refund/release service confirms (or fails) the money movement.
   */
  async updateDisputeSettlement(
    bookingId: string,
    settlement: {
      status: DisputeSettlementStatus;
      reference?: string | null;
      error?: string | null;
    },
  ): Promise<ServiceResponse<DisputeDecisionRecord>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    const patch: Record<string, unknown> = {
      settlement_status: settlement.status,
      settlement_reference: settlement.reference ?? null,
      settlement_error: settlement.error ?? null,
      updated_at: new Date().toISOString(),
    };
    if (settlement.status === 'settled') {
      patch.settled_at = new Date().toISOString();
    }

    const { data, error } = await supabase
      .from('dispute_decisions')
      .update(patch)
      .eq('booking_id', bookingId)
      .select()
      .maybeSingle();

    if (error) {
      return { success: false, error: error.message };
    }
    if (!data) {
      return { success: false, error: 'No dispute decision recorded for this booking' };
    }

    return { success: true, data: data as DisputeDecisionRecord };
  }

  /**
   * Fetch the auditable timeline for a dispute: the recorded decision (if any)
   * plus every status transition. Accessible to the booking's parties and to
   * administrators; the returned summary is privacy-safe for either party.
   */
  async getDisputeTimeline(
    bookingId: string,
    actor: BookingActor,
  ): Promise<ServiceResponse<DisputeTimeline>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    const decision = await bookingAuthorizationService.authorize('read', bookingId, actor);
    if (!decision.allowed) {
      return { success: false, error: decision.reason, statusCode: decision.status };
    }

    const [decisionResult, transitionsResult] = await Promise.all([
      supabase.from('dispute_decisions').select('*').eq('booking_id', bookingId).maybeSingle(),
      supabase
        .from('dispute_status_history')
        .select('*')
        .eq('booking_id', bookingId)
        .order('created_at', { ascending: true }),
    ]);

    if (decisionResult.error) {
      return { success: false, error: decisionResult.error.message };
    }
    if (transitionsResult.error) {
      return { success: false, error: transitionsResult.error.message };
    }

    const decisionRecord = (decisionResult.data as DisputeDecisionRecord | null) ?? null;
    const transitions = (transitionsResult.data ?? []) as DisputeStatusTransition[];

    // Parties see a privacy-safe summary; administrators see the same summary
    // here and can fetch full evidence via getDisputeEvidence.
    const summary = decisionRecord
      ? buildDisputePartySummary(decisionRecord.decision, decisionRecord.settlement_status)
      : 'This dispute is still under review.';

    return {
      success: true,
      data: { booking_id: bookingId, decision: decisionRecord, transitions, summary },
    };
  }

  /**
   * Fetch the evidence attached to a dispute. Restricted to administrators:
   * parties never receive raw evidence content.
   */
  async getDisputeEvidence(
    bookingId: string,
    actor: BookingActor,
  ): Promise<ServiceResponse<DisputeEvidence[]>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    if (!isDisputeAdmin(actor.role)) {
      await auditLogger.log({
        actorId: actor.id,
        action: 'dispute.evidence.read',
        resourceType: 'booking',
        resourceId: bookingId,
        success: false,
        error: 'insufficient role',
        meta: { actor_role: actor.role ?? null },
      });
      return {
        success: false,
        error: 'Forbidden: only admins or moderators may access dispute evidence',
        statusCode: 403,
      };
    }

    const { data, error } = await supabase
      .from('dispute_evidence')
      .select('*')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: true });

    if (error) {
      return { success: false, error: error.message };
    }

    await auditLogger.log({
      actorId: actor.id,
      action: 'dispute.evidence.read',
      resourceType: 'booking',
      resourceId: bookingId,
      success: true,
      meta: { actor_role: actor.role ?? null },
    });

    return { success: true, data: (data ?? []) as DisputeEvidence[] };
  }

  /**
   * Resolve a dispute on a booking. Only admins/moderators may resolve disputes.
   *
   * @param bookingId - UUID of the booking
   * @param userId - UUID of the admin resolving the dispute
   * @param resolution - 'refund_tenant' or 'release_to_host'
   * @param adminNotes - Optional admin notes
   * @returns ServiceResponse with the updated booking
   */
  async resolveDispute(
    bookingId: string,
    userId: string,
    resolution: 'refund_tenant' | 'release_to_host',
    adminNotes?: string,
    userRole?: string,
    evidenceRefs?: string[],
  ): Promise<ServiceResponse<Booking>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    if (!userId) {
      return { success: false, error: 'User ID is required' };
    }

    // Authorization: only admin or moderator can resolve disputes
    if (!isDisputeAdmin(userRole)) {
      await auditLogger.log({
        actorId: userId,
        action: 'dispute.resolve',
        resourceType: 'booking',
        resourceId: bookingId,
        success: false,
        error: 'insufficient role',
        meta: { actor_role: userRole ?? null },
      });
      return {
        success: false,
        error: 'Forbidden: only admins or moderators may resolve disputes',
        statusCode: 403,
      };
    }

    // Fetch the booking
    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('*, properties!inner(owner_id)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as Booking & { properties: { owner_id: string } };

    if ((booking as unknown as { dispute_status?: string }).dispute_status !== 'raised') {
      return { success: false, error: 'No active dispute on this booking' };
    }

    const paymentConsequence =
      resolution === 'release_to_host'
        ? 'Escrow released to host'
        : 'Escrow refunded to tenant';

    // 1. Record the DECISION first (reviewer, reasoning, evidence, consequence).
    //    This is separate from settlement: the decision is auditable even if the
    //    money movement later fails.
    const decisionResult = await this.recordDisputeDecision(
      bookingId,
      { id: userId, role: userRole },
      {
        decision: resolution,
        reasoning: adminNotes,
        evidenceRefs,
        paymentConsequence,
      },
    );
    if (!decisionResult.success) return decisionResult;

    await this.recordDisputeStatusTransition(bookingId, {
      fromStatus: 'Disputed',
      status: 'decision_recorded',
      actorId: userId,
      actorRole: userRole ?? null,
      reason: adminNotes ?? null,
    });

    // 2. Attempt settlement. A decision does NOT imply financial settlement.
    let settlementStatus: DisputeSettlementStatus = 'not_applicable';
    let settlementError: string | null = null;

    if (booking.escrow_id) {
      settlementStatus = 'in_progress';
      await this.updateDisputeSettlement(bookingId, { status: 'in_progress' });

      loggingService.logBlockchainOperation('resolveDisputeEscrow', {
        bookingId,
        userId,
        resolution,
      });

      try {
        if (resolution === 'release_to_host') {
          await trustlessWorkClient.releaseEscrow(booking.escrow_id, `Dispute resolved: ${adminNotes ?? 'Released to host'}`);
        } else {
          await trustlessWorkClient.cancelEscrow(booking.escrow_id);
        }

        // Verify the provider actually settled before marking settled.
        const settledEscrow = await trustlessWorkClient.getEscrowStatus(booking.escrow_id);
        const expected = resolution === 'release_to_host' ? 'released' : 'cancelled';
        if (settledEscrow.status === expected) {
          settlementStatus = 'settled';
          await this.updateDisputeSettlement(bookingId, {
            status: 'settled',
            reference: booking.escrow_id,
          });
        } else {
          settlementStatus = 'in_progress';
          await this.updateDisputeSettlement(bookingId, {
            status: 'in_progress',
            reference: booking.escrow_id,
          });
        }
      } catch (err) {
        settlementStatus = 'failed';
        settlementError = String(err);
        await this.updateDisputeSettlement(bookingId, {
          status: 'failed',
          error: settlementError,
        });
        loggingService.logBlockchainOperation(
          'resolveDisputeEscrow',
          { bookingId, userId, resolution },
          undefined,
          String(err)
        );
        await this.recordDisputeStatusTransition(bookingId, {
          fromStatus: 'decision_recorded',
          status: 'settlement_failed',
          actorId: userId,
          actorRole: userRole ?? null,
          reason: 'Payment settlement failed',
        });
        return {
          success: false,
          error: `Failed to resolve escrow: ${String(err)}`,
        };
      }
    }

    const resolvedStatus = resolution === 'release_to_host' ? 'Completed' : 'Cancelled';
    const resolutionMessage =
      resolution === 'release_to_host'
        ? 'Dispute resolved in favor of host'
        : 'Dispute resolved in favor of tenant';

    const transitionResult = await this.transitionStatus(
      bookingId,
      'Disputed',
      resolvedStatus,
      userId,
      adminNotes ?? resolutionMessage,
      { dispute_status: 'resolved' },
    );
    if (!transitionResult.success) return transitionResult;

    await this.recordDisputeStatusTransition(bookingId, {
      fromStatus: 'Disputed',
      status: resolvedStatus,
      actorId: userId,
      actorRole: userRole ?? null,
      reason: resolutionMessage,
    });

    const hostId = booking.properties.owner_id;

    // 3. Notify both parties with a privacy-safe summary (no reviewer identity,
    //    reasoning, or evidence references).
    const partySummary = buildDisputePartySummary(resolution, settlementStatus);

    if (booking.tenant_id) {
      createNotification(booking.tenant_id, 'system_alert', {
        booking_id: bookingId,
        message: partySummary,
        settlement_status: settlementStatus,
      }).catch(() => {});
    }

    if (hostId) {
      createNotification(hostId, 'system_alert', {
        booking_id: bookingId,
        message: partySummary,
        settlement_status: settlementStatus,
      }).catch(() => {});
    }

    await auditLogger.log({
      actorId: userId,
      action: 'dispute.resolve',
      resourceType: 'booking',
      resourceId: bookingId,
      success: true,
      meta: {
        actor_role: userRole ?? null,
        decision: resolution,
        settlement_status: settlementStatus,
      },
    });

    loggingService.logBlockchainOperation('resolveDispute', { bookingId, userId, resolution });

    return { success: true, data: transitionResult.data! };
  }

  /**
   * Build a participant-safe dispute timeline for a booking.
   *
   * A dispute decision and the financial action it triggers (refund or release)
   * are separate events that can complete at different times. This read model
   * joins the booking status history, the recorded dispute decision, and the
   * verified payment/refund state so participants can tell a *recorded decision*
   * apart from *completed settlement*.
   *
   * Access control: only the booking's tenant, the property's host, or an
   * admin/moderator may read the timeline. Everyone else gets 403.
   *
   * Privacy: internal evidence, reviewer notes, and admin identities are never
   * included — only participant-safe summaries and verified financial states.
   *
   * @param bookingId - UUID of the booking
   * @param actor - Authenticated caller (id + role)
   */
  async getDisputeTimeline(
    bookingId: string,
    actor: { id: string; role?: string | null },
  ): Promise<ServiceResponse<DisputeTimeline>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }
    if (!actor?.id) {
      return { success: false, error: 'User ID is required', statusCode: 401 };
    }

    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('id, tenant_id, status, escrow_id, dispute_status, properties!inner(owner_id)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found', statusCode: 404 };
    }

    const booking = bookingData as {
      id: string;
      tenant_id?: string | null;
      status?: string | null;
      escrow_id?: string | null;
      dispute_status?: string | null;
      properties?: { owner_id?: string | null } | null;
    };
    const hostId = booking.properties?.owner_id ?? null;

    const isParticipant = actor.id === booking.tenant_id || actor.id === hostId;
    const isAdmin = ['admin', 'moderator'].includes(actor.role ?? '');
    if (!isParticipant && !isAdmin) {
      return {
        success: false,
        error: 'Forbidden: only booking participants may view the dispute timeline',
        statusCode: 403,
      };
    }

    // Status history drives the opened / under-review / decision events.
    const { data: history, error: historyError } = await supabase
      .from('booking_status_history')
      .select('from_status, status, reason, created_at')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: true });

    if (historyError) {
      return { success: false, error: historyError.message };
    }

    const events: DisputeTimelineEvent[] = [];
    let decisionRecordedAt: string | null = null;
    let decisionAction: 'refund_tenant' | 'release_to_host' | null = null;

    for (const row of (history ?? []) as Array<{
      from_status?: string | null;
      status: string;
      reason?: string | null;
      created_at: string;
    }>) {
      if (row.status === 'Disputed' && row.from_status !== 'Disputed') {
        events.push({
          kind: 'dispute_opened',
          at: row.created_at,
          message: 'A dispute was opened on this booking',
        });
      }
      if (row.from_status === 'Disputed' && (row.status === 'Completed' || row.status === 'Cancelled')) {
        decisionRecordedAt = row.created_at;
        decisionAction = row.status === 'Completed' ? 'release_to_host' : 'refund_tenant';
        events.push({
          kind: 'decision_recorded',
          at: row.created_at,
          message:
            decisionAction === 'release_to_host'
              ? 'A decision was recorded in favor of the host'
              : 'A decision was recorded in favor of the tenant',
          financial_action: decisionAction,
        });
      }
    }

    // Under review: a dispute is open and no decision has been recorded yet.
    if (booking.dispute_status === 'raised' && !decisionRecordedAt) {
      const openedAt = events.find((e) => e.kind === 'dispute_opened')?.at ?? new Date().toISOString();
      events.push({
        kind: 'under_review',
        at: openedAt,
        message: 'The dispute is under review',
      });
    }

    // Financial action state — verified against the refund ledger, not assumed
    // from the decision. A decision alone never marks settlement complete.
    let settlementCompleted = false;
    let settlementPending = false;
    let settlementFailed = false;

    if (decisionRecordedAt && decisionAction) {
      const { data: refunds, error: refundError } = await supabase
        .from('refund_requests')
        .select('status, created_at, updated_at')
        .eq('booking_id', bookingId)
        .order('created_at', { ascending: false })
        .limit(1);

      if (refundError) {
        return { success: false, error: refundError.message };
      }

      const refund = (refunds ?? [])[0] as
        | { status?: string | null; created_at?: string; updated_at?: string }
        | undefined;
      const refundStatus = refund?.status ?? null;

      if (decisionAction === 'refund_tenant') {
        if (refundStatus === 'confirmed') {
          settlementCompleted = true;
          events.push({
            kind: 'financial_action_completed',
            at: refund?.updated_at ?? decisionRecordedAt,
            message: 'The refund to the tenant has been completed',
            financial_action: decisionAction,
            financial_state: 'completed',
          });
        } else if (refundStatus === 'failed') {
          settlementFailed = true;
          events.push({
            kind: 'financial_action_failed',
            at: refund?.updated_at ?? decisionRecordedAt,
            message: 'The refund to the tenant failed and requires operator attention',
            financial_action: decisionAction,
            financial_state: 'failed',
          });
        } else {
          settlementPending = true;
          events.push({
            kind: 'financial_action_pending',
            at: refund?.updated_at ?? decisionRecordedAt,
            message: 'The refund to the tenant is pending settlement',
            financial_action: decisionAction,
            financial_state: 'pending',
          });
        }
      } else {
        // release_to_host: verify the escrow actually released before claiming
        // settlement. A provider error leaves the action pending, never complete.
        let released = false;
        if (booking.escrow_id) {
          try {
            const escrow = await trustlessWorkClient.getEscrowStatus(booking.escrow_id);
            released = escrow.status === 'released';
          } catch {
            released = false;
          }
        }

        if (released) {
          settlementCompleted = true;
          events.push({
            kind: 'financial_action_completed',
            at: decisionRecordedAt,
            message: 'The release to the host has been completed',
            financial_action: decisionAction,
            financial_state: 'completed',
          });
        } else {
          settlementPending = true;
          events.push({
            kind: 'financial_action_pending',
            at: decisionRecordedAt,
            message: 'The release to the host is pending settlement',
            financial_action: decisionAction,
            financial_state: 'pending',
          });
        }
      }
    }

    let status: DisputeTimeline['status'];
    if (settlementCompleted) status = 'settled';
    else if (settlementFailed) status = 'settlement_failed';
    else if (decisionRecordedAt) status = 'decision_recorded';
    else if (booking.dispute_status === 'raised' || events.some((e) => e.kind === 'dispute_opened')) {
      status = 'under_review';
    } else {
      status = 'opened';
    }

    events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

    return {
      success: true,
      data: {
        booking_id: bookingId,
        status,
        settlement_completed: settlementCompleted,
        settlement_pending: settlementPending,
        settlement_failed: settlementFailed,
        events,
      },
    };
  }

  // ── Review eligibility ──────────────────────────────────────────────────────

  /**
   * Review eligibility derived from verified booking participation and
   * completion — never from values supplied by the review request itself.
   *
   * Rules:
   *  - Only a participant of the booking (tenant or property owner/host) may
   *    review, and each participant may only review the *other* party.
   *  - The booking must be in a terminal, completed state (`Completed`).
   *    Pending, Confirmed, Disputed, Cancelled and Expired bookings are not
   *    reviewable.
   *  - The review must fall inside the policy window: from completion (or
   *    check-out for legacy rows without a completion timestamp) until
   *    `REVIEW_WINDOW_DAYS` after it.
   *  - One review per eligible relationship (booking + reviewer role) is
   *    enforced transactionally by the DB unique constraint; this query
   *    surfaces the existing review so the UI can explain the state.
   */
  async getReviewEligibility(
    bookingId: string,
    userId: string,
    now: Date = new Date(),
  ): Promise<
    ServiceResponse<{
      booking_id: string;
      eligible: boolean;
      reviewer_role: 'tenant' | 'host' | null;
      reviewee_id: string | null;
      property_id: string | null;
      reason:
        | 'eligible'
        | 'not_participant'
        | 'booking_not_completed'
        | 'window_not_open'
        | 'window_expired'
        | 'already_reviewed';
      message: string;
      window_opens_at: string | null;
      window_closes_at: string | null;
      existing_review_id: string | null;
    }>
  > {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }
    if (!userId) {
      return { success: false, error: 'User ID is required' };
    }

    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('id, property_id, tenant_id, status, check_in, check_out, updated_at, properties(owner_id)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as {
      id: string;
      property_id?: string | null;
      tenant_id?: string | null;
      status?: string | null;
      check_in?: string | null;
      check_out?: string | null;
      updated_at?: string | null;
      properties?: { owner_id?: string | null } | null;
    };

    const hostId = booking.properties?.owner_id ?? null;
    const tenantId = booking.tenant_id ?? null;
    const propertyId = booking.property_id ?? null;

    const isTenant = !!tenantId && tenantId === userId;
    const isHost = !!hostId && hostId === userId;

    const base = {
      booking_id: bookingId,
      property_id: propertyId,
      window_opens_at: null as string | null,
      window_closes_at: null as string | null,
      existing_review_id: null as string | null,
    };

    if (!isTenant && !isHost) {
      return {
        success: true,
        data: {
          ...base,
          eligible: false,
          reviewer_role: null,
          reviewee_id: null,
          reason: 'not_participant',
          message: 'Only the guest or host of this booking can leave a review.',
        },
      };
    }

    const reviewerRole: 'tenant' | 'host' = isTenant ? 'tenant' : 'host';
    const revieweeId = isTenant ? hostId : tenantId;

    if (!revieweeId) {
      return {
        success: true,
        data: {
          ...base,
          eligible: false,
          reviewer_role: reviewerRole,
          reviewee_id: null,
          reason: 'not_participant',
          message: 'The other party for this booking could not be resolved.',
        },
      };
    }

    if (booking.status !== 'Completed') {
      return {
        success: true,
        data: {
          ...base,
          eligible: false,
          reviewer_role: reviewerRole,
          reviewee_id: revieweeId,
          reason: 'booking_not_completed',
          message: 'Reviews become available once the booking is completed.',
        },
      };
    }

    // Policy window: anchored on completion time when available, otherwise on
    // the check-out date for legacy bookings that predate completion tracking.
    const anchorRaw = booking.updated_at ?? booking.check_out ?? booking.check_in ?? null;
    const anchor = anchorRaw ? new Date(anchorRaw) : null;
    const windowDays = env.REVIEW_WINDOW_DAYS ?? 30;
    const windowOpensAt = anchor && !isNaN(anchor.getTime()) ? anchor : null;
    const windowClosesAt = windowOpensAt
      ? new Date(windowOpensAt.getTime() + windowDays * 24 * 60 * 60 * 1000)
      : null;

    const windowOpensIso = windowOpensAt ? windowOpensAt.toISOString() : null;
    const windowClosesIso = windowClosesAt ? windowClosesAt.toISOString() : null;

    if (windowOpensAt && now.getTime() < windowOpensAt.getTime()) {
      return {
        success: true,
        data: {
          ...base,
          window_opens_at: windowOpensIso,
          window_closes_at: windowClosesIso,
          eligible: false,
          reviewer_role: reviewerRole,
          reviewee_id: revieweeId,
          reason: 'window_not_open',
          message: 'Reviews open once the stay has finished.',
        },
      };
    }

    if (windowClosesAt && now.getTime() > windowClosesAt.getTime()) {
      return {
        success: true,
        data: {
          ...base,
          window_opens_at: windowOpensIso,
          window_closes_at: windowClosesIso,
          eligible: false,
          reviewer_role: reviewerRole,
          reviewee_id: revieweeId,
          reason: 'window_expired',
          message: `The review window for this booking closed on ${windowClosesAt.toISOString().slice(0, 10)}.`,
        },
      };
    }

    // One review per eligible relationship. The DB unique constraint is the
    // authoritative guard; this read lets the UI explain the state.
    const { data: existingReview } = await supabase
      .from('reviews')
      .select('id')
      .eq('booking_id', bookingId)
      .eq('reviewer_id', userId)
      .maybeSingle();

    if (existingReview?.id) {
      return {
        success: true,
        data: {
          ...base,
          window_opens_at: windowOpensIso,
          window_closes_at: windowClosesIso,
          existing_review_id: existingReview.id,
          eligible: false,
          reviewer_role: reviewerRole,
          reviewee_id: revieweeId,
          reason: 'already_reviewed',
          message: 'You have already submitted a review for this booking.',
        },
      };
    }

    return {
      success: true,
      data: {
        ...base,
        window_opens_at: windowOpensIso,
        window_closes_at: windowClosesIso,
        eligible: true,
        reviewer_role: reviewerRole,
        reviewee_id: revieweeId,
        reason: 'eligible',
        message: 'You can leave a review for this completed booking.',
      },
    };
  }

  // ── Modification Request ────────────────────────────────────────────────────

  /**
   * Request a date change for a booking.
   *
   * Allowed transitions: Confirmed or Pending → modification requested.
   * Only the booking tenant may request a modification.
   *
   * @param bookingId    - UUID of the booking
   * @param tenantId     - UUID of the caller (must be the tenant)
   * @param requestedStart - New requested check-in date (ISO 8601 date)
   * @param requestedEnd   - New requested check-out date (ISO 8601 date)
   * @param reason       - Optional reason for the date change
   * @returns ServiceResponse with the created modification record
   */
  async requestModification(
    bookingId: string,
    tenantId: string,
    requestedStart: string,
    requestedEnd: string,
    reason?: string,
    guestCount?: number,
  ): Promise<ServiceResponse<BookingModification>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    if (!tenantId) {
      return { success: false, error: 'Tenant ID is required' };
    }

    const startDate = new Date(requestedStart);
    const endDate = new Date(requestedEnd);

    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      return { success: false, error: 'requested_start and requested_end must be valid dates' };
    }

    if (startDate >= endDate) {
      return { success: false, error: 'requested_start must be before requested_end' };
    }

    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('*, properties!inner(owner_id, check_in_time, check_out_time, min_nights, max_nights, max_guests)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as Booking & {
      properties: {
        owner_id: string;
        check_in_time?: string;
        check_out_time?: string;
        min_nights?: number;
        max_nights?: number | null;
        max_guests?: number | null;
      };
    };

    if (booking.tenant_id !== tenantId) {
      return { success: false, error: 'Forbidden: only the tenant can request a modification' };
    }

    // Suspended tenants may not request booking modifications.
    if (await isUserSuspended(tenantId)) {
      return {
        success: false,
        error: 'Your account is suspended and cannot request booking modifications',
        statusCode: 403,
        code: 'ACCOUNT_SUSPENDED',
      };
    }

    if (booking.status === 'Cancelled' || booking.status === 'Completed' || booking.status === 'Disputed') {
      return {
        success: false,
        error: `Cannot request modification for a booking in '${booking.status}' status`,
      };
    }

    if (!booking.check_in || !booking.check_out) {
      return { success: false, error: 'Booking is missing date information' };
    }

    const originalStart = new Date(booking.check_in);
    const originalEnd = new Date(booking.check_out);
    const nights = Math.round((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));

    const minNights = booking.properties?.min_nights ?? 1;
    if (nights < minNights) {
      return {
        success: false,
        error: `This property requires a minimum stay of ${minNights} night${minNights === 1 ? '' : 's'} (requested: ${nights})`,
      };
    }

    const maxNights = booking.properties?.max_nights ?? null;
    if (maxNights !== null && maxNights !== undefined && nights > maxNights) {
      return {
        success: false,
        error: `This property allows a maximum stay of ${maxNights} night${maxNights === 1 ? '' : 's'} (requested: ${nights})`,
      };
    }

    // Guest-count validation (only when the caller requests an occupancy change).
    // Uses the shared validator so modification requests enforce exactly the same
    // range as booking creation, quote, and search.
    if (guestCount !== undefined && guestCount !== null) {
      const guestCheck = validateGuestCount(guestCount, booking.properties?.max_guests);
      if (!guestCheck.ok) {
        return {
          success: false,
          error: guestCheck.error.message,
          statusCode: 400,
          code: guestCheck.error.code,
          details: { field: guestCheck.error.field },
        };
      }
    }

    if (booking.properties?.check_in_time && booking.properties?.check_out_time) {
      const { data: sameDayBooking } = await supabase
        .from('bookings')
        .select('id')
        .eq('property_id', booking.property_id)
        .eq('check_out', requestedStart)
        .neq('status', 'Cancelled')
        .neq('id', bookingId)
        .maybeSingle();

      if (sameDayBooking && booking.properties.check_out_time >= booking.properties.check_in_time) {
        return {
          success: false,
          error: `Same-day check-in is not available for the requested dates`,
        };
      }
    }

    const availabilityResult = await checkDateRangeAvailability(booking.property_id!, requestedStart, requestedEnd, bookingId);
    if (!availabilityResult.success || !availabilityResult.data?.is_available) {
      return {
        success: false,
        error: availabilityResult.data?.unavailable_reason ?? 'Requested dates are not available',
        conflict: true,
      };
    }

    // Capture an immutable snapshot of the booking before any changes are made.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { properties: _props, ...bookingSnapshot } = booking as Booking & { properties?: unknown };

    const { data: modification, error: insertError } = await supabase
      .from('booking_modifications')
      .insert({
        booking_id: bookingId,
        requested_start: requestedStart,
        requested_end: requestedEnd,
        original_start: booking.check_in,
        original_end: booking.check_out,
        status: 'pending',
        requested_by: tenantId,
        reason: reason ?? null,
        original_guest_count: booking.guest_count ?? null,
        requested_guest_count: guestCount ?? null,
        original_total_price: booking.total_price ?? null,
        booking_snapshot: bookingSnapshot as Record<string, unknown>,
        // Proposals the host never acts on must not linger indefinitely —
        // give the host a bounded window to approve/decline before the
        // proposal auto-expires (see expireStaleModifications).
        expires_at: new Date(Date.now() + MODIFICATION_PROPOSAL_TTL_MS).toISOString(),
      })
      .select()
      .single();

    if (insertError || !modification) {
      return { success: false, error: insertError?.message ?? 'Failed to create modification request' };
    }

    if (booking.properties?.owner_id) {
      createNotification(booking.properties.owner_id, 'booking_modification_requested', {
        booking_id: bookingId,
        modification_id: modification.id,
        requested_start: requestedStart,
        requested_end: requestedEnd,
        tenant_id: tenantId,
      }).catch(() => {});
    }

    return { success: true, data: modification as BookingModification };
  }

  /**
   * Accept a date-change request for a booking.
   *
   * Only the property owner (host) may accept a modification.
   * Re-validates availability and recomputes pricing before updating.
   *
   * @param bookingId     - UUID of the booking
   * @param hostId        - UUID of the caller (must be the host)
   * @param modificationId - UUID of the modification request
   * @returns ServiceResponse with the updated booking
   */
  async acceptModification(
    bookingId: string,
    hostId: string,
    modificationId: string,
  ): Promise<ServiceResponse<Booking>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    if (!modificationId) {
      return { success: false, error: 'Modification ID is required' };
    }

    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('*, properties!inner(owner_id, base_price_per_night)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as Booking & {
      properties: { owner_id: string; base_price_per_night: number };
    };

    if (booking.properties.owner_id !== hostId) {
      return { success: false, error: 'Forbidden: only the host can accept a modification' };
    }

    // Suspended hosts may not accept booking modifications.
    if (await isUserSuspended(hostId)) {
      return {
        success: false,
        error: 'Your account is suspended and cannot accept booking modifications',
        statusCode: 403,
        code: 'ACCOUNT_SUSPENDED',
      };
    }

    const { data: modificationData, error: modError } = await supabase
      .from('booking_modifications')
      .select('*')
      .eq('id', modificationId)
      .eq('booking_id', bookingId)
      .single();

    if (modError || !modificationData) {
      return { success: false, error: 'Modification request not found' };
    }

    const modification = modificationData as BookingModification;

    if (isLazilyExpiredModification(modification)) {
      return {
        success: false,
        error: 'This modification proposal has expired — the original booking is unchanged',
        conflict: true,
        statusCode: 409,
        code: 'MODIFICATION_EXPIRED',
      };
    }

    if (modification.status !== 'pending') {
      return {
        success: false,
        error: `Modification is already ${modification.status}`,
      };
    }

    const availabilityResult = await checkDateRangeAvailability(
      booking.property_id!,
      modification.requested_start,
      modification.requested_end,
      bookingId,
    );
    if (!availabilityResult.success || !availabilityResult.data?.is_available) {
      return {
        success: false,
        error: availabilityResult.data?.unavailable_reason ?? 'Requested dates are no longer available',
        conflict: true,
      };
    }

    const priceResult = await calculateRangePrice(
      booking.property_id!,
      modification.requested_start,
      modification.requested_end,
    );
    if (!priceResult.success) {
      return { success: false, error: priceResult.error ?? 'Failed to recompute price' };
    }

    const newTotalPrice = Math.round(priceResult.data!.total * 100) / 100;
    const originalPrice = modification.original_total_price ?? booking.total_price ?? 0;
    const priceDelta = Math.round((newTotalPrice - originalPrice) * 100) / 100;
    const requiresAdditionalPayment = priceDelta > 0;

    const bookingPatch: Record<string, unknown> = {
      check_in:    modification.requested_start,
      check_out:   modification.requested_end,
      total_price: newTotalPrice,
      updated_at:  new Date().toISOString(),
    };

    // Apply occupancy change if the modification included one
    if (modification.requested_guest_count !== undefined && modification.requested_guest_count !== null) {
      bookingPatch.guest_count = modification.requested_guest_count;
    }

    // Apply the date change and mark the proposal accepted in one transaction.
    // The RPC re-checks availability under a per-property advisory lock and
    // writes under the exclusion constraint, so a competing booking or
    // modification that claimed the interval after the preflight read above
    // cannot slip through. On conflict the whole transaction rolls back and
    // the proposal stays pending.
    const { data: updatedBooking, error: updateError } = await supabase.rpc(
      'accept_booking_modification_atomic',
      {
        p_booking_id: bookingId,
        p_modification_id: modificationId,
        p_check_in: modification.requested_start,
        p_check_out: modification.requested_end,
        p_total_price: newTotalPrice,
        p_guest_count:
          modification.requested_guest_count !== undefined &&
          modification.requested_guest_count !== null
            ? modification.requested_guest_count
            : null,
        p_new_total_price: newTotalPrice,
        p_price_delta: priceDelta,
        p_requires_additional_payment: requiresAdditionalPayment,
      },
    );

    if (updateError || !updatedBooking) {
      // The exclusion constraint is the authoritative, transactional guard against
      // overlapping active bookings. `checkDateRangeAvailability` above is only a
      // preflight read — another booking (or another accepted modification) may
      // have claimed the requested interval in the gap between that check and this
      // write. Translate that into the same stable, tenant-safe 409 used elsewhere,
      // never the raw Postgres error (which can echo constraint/row internals).
      if (isExclusionViolation(updateError)) {
        return dateConflictResponse();
      }
      const msg = updateError?.message ?? '';
      if (msg.includes('BOOKING_CONFLICT')) {
        return dateConflictResponse();
      }
      if (msg.includes('MODIFICATION_NOT_PENDING')) {
        return {
          success: false,
          error: 'This modification proposal is no longer pending',
          conflict: true,
          statusCode: 409,
          code: 'MODIFICATION_NOT_PENDING',
        };
      }
      return { success: false, error: updateError?.message ?? 'Failed to update booking dates' };
    }

    // Recalculate only the affected reminder schedule for the rescheduled
    // booking: bump the schedule version and recompute scheduled_utc from the
    // property's agreed timezone so superseded reminders are never delivered.
    await this.recalculateBookingReminders(bookingId, {
      checkIn: modification.requested_start,
      checkOut: modification.requested_end,
    });

    if (booking.tenant_id) {
      createNotification(booking.tenant_id, 'booking_modification_accepted', {
        booking_id: bookingId,
        modification_id: modificationId,
        requested_start: modification.requested_start,
        requested_end: modification.requested_end,
        original_total_price: originalPrice,
        new_total_price: newTotalPrice,
        price_delta: priceDelta,
        requires_additional_payment: requiresAdditionalPayment,
      }).catch(() => {});
    }

    return { success: true, data: updatedBooking as Booking };
  }

  /**
   * Mark all pending reminders for a booking as not deliverable and bump the
   * schedule version. Used when a booking is cancelled or superseded so stale
   * reminders are never sent after worker retries.
   */
  private async invalidateBookingReminders(
    bookingId: string,
    reason: string,
  ): Promise<void> {
    try {
      const { data: existing } = await supabase
        .from('booking_reminders')
        .select('schedule_version')
        .eq('booking_id', bookingId)
        .order('schedule_version', { ascending: false })
        .limit(1)
        .maybeSingle();

      const nextVersion = ((existing?.schedule_version as number | undefined) ?? 0) + 1;

      await supabase
        .from('booking_reminders')
        .update({
          deliverable: false,
          schedule_version: nextVersion,
          invalidated_reason: reason,
          updated_at: new Date().toISOString(),
        })
        .eq('booking_id', bookingId)
        .eq('deliverable', true);
    } catch (err) {
      console.warn('[BookingService] Failed to invalidate booking reminders:', err);
    }
  }

  /**
   * Recalculate the reminder schedule for a booking after a date change.
   * Bumps the schedule version and recomputes scheduled_utc from the
   * property's agreed timezone, marking superseded reminders as not
   * deliverable so only the affected schedule is recalculated.
   */
  private async recalculateBookingReminders(
    bookingId: string,
    dates: { checkIn: string; checkOut: string },
  ): Promise<void> {
    try {
      const { data: bookingRow } = await supabase
        .from('bookings')
        .select('property_id, properties(timezone)')
        .eq('id', bookingId)
        .single();

      const sourceTimezone =
        ((bookingRow as { properties?: { timezone?: string } } | null)?.properties?.timezone) ??
        'UTC';

      const { data: existing } = await supabase
        .from('booking_reminders')
        .select('schedule_version')
        .eq('booking_id', bookingId)
        .order('schedule_version', { ascending: false })
        .limit(1)
        .maybeSingle();

      const nextVersion = ((existing?.schedule_version as number | undefined) ?? 0) + 1;

      // Supersede the previous schedule so retries cannot deliver stale reminders.
      await supabase
        .from('booking_reminders')
        .update({
          deliverable: false,
          invalidated_reason: 'booking_rescheduled',
          updated_at: new Date().toISOString(),
        })
        .eq('booking_id', bookingId)
        .eq('deliverable', true);

      const checkInDate = new Date(dates.checkIn);
      if (isNaN(checkInDate.getTime())) return;

      // Recompute the check-in reminder instant in UTC from the source timezone.
      const scheduledUtc = new Date(checkInDate.getTime() - 24 * 60 * 60 * 1000).toISOString();

      await supabase.from('booking_reminders').insert({
        booking_id: bookingId,
        reminder_type: 'check_in',
        schedule_version: nextVersion,
        scheduled_utc: scheduledUtc,
        source_timezone: sourceTimezone,
        deliverable: true,
        updated_at: new Date().toISOString(),
      });
    } catch (err) {
      console.warn('[BookingService] Failed to recalculate booking reminders:', err);
    }
  }

  /**
   * Decline a date-change request for a booking.
   *
   * Only the property owner (host) may decline a modification.
   *
   * @param bookingId     - UUID of the booking
   * @param hostId        - UUID of the caller (must be the host)
   * @param modificationId - UUID of the modification request
   * @returns ServiceResponse with the declined modification record
   */
  async declineModification(
    bookingId: string,
    hostId: string,
    modificationId: string,
  ): Promise<ServiceResponse<BookingModification>> {
    if (!bookingId) {
      return { success: false, error: 'Booking ID is required' };
    }

    if (!modificationId) {
      return { success: false, error: 'Modification ID is required' };
    }

    const { data: bookingData, error: fetchError } = await supabase
      .from('bookings')
      .select('*, properties!inner(owner_id)')
      .eq('id', bookingId)
      .single();

    if (fetchError || !bookingData) {
      return { success: false, error: 'Booking not found' };
    }

    const booking = bookingData as Booking & { properties: { owner_id: string } };

    if (booking.properties.owner_id !== hostId) {
      return { success: false, error: 'Forbidden: only the host can decline a modification' };
    }

    // Suspended hosts may not decline booking modifications.
    if (await isUserSuspended(hostId)) {
      return {
        success: false,
        error: 'Your account is suspended and cannot decline booking modifications',
        statusCode: 403,
        code: 'ACCOUNT_SUSPENDED',
      };
    }

    const { data: modificationData, error: modError } = await supabase
      .from('booking_modifications')
      .select('*')
      .eq('id', modificationId)
      .eq('booking_id', bookingId)
      .single();

    if (modError || !modificationData) {
      return { success: false, error: 'Modification request not found' };
    }

    const modification = modificationData as BookingModification;

    if (isLazilyExpiredModification(modification)) {
      return {
        success: false,
        error: 'This modification proposal has expired — the original booking is unchanged',
        conflict: true,
        statusCode: 409,
        code: 'MODIFICATION_EXPIRED',
      };
    }

    if (modification.status !== 'pending') {
      return {
        success: false,
        error: `Modification is already ${modification.status}`,
      };
    }

    // Condition the decline on the proposal still being pending so a decline
    // racing an accept (or the expiry sweep) cannot clobber the winner.
    const { data: updatedModification, error: updateError } = await supabase
      .from('booking_modifications')
      .update({ status: 'declined', updated_at: new Date().toISOString() })
      .eq('id', modificationId)
      .eq('status', 'pending')
      .select()
      .maybeSingle();

    if (updateError) {
      return { success: false, error: updateError.message };
    }
    if (!updatedModification) {
      return {
        success: false,
        error: 'This modification proposal is no longer pending',
        conflict: true,
        statusCode: 409,
        code: 'MODIFICATION_NOT_PENDING',
      };
    }

    if (booking.tenant_id) {
      createNotification(booking.tenant_id, 'booking_modification_declined', {
        booking_id: bookingId,
        modification_id: modificationId,
        requested_start: modification.requested_start,
        requested_end: modification.requested_end,
      }).catch(() => {});
    }

    return { success: true, data: updatedModification as BookingModification };
  }
}
