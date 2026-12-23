/**
 * Booking types — re-exported from the canonical Zod schema.
 *
 * The Zod schema at @/lib/api-schemas/booking.schema is the single source of
 * truth.  Import directly from there to access the schema validators. This
 * file re-exports the inferred TypeScript types for backwards compatibility
 * with existing code that imports from @/types/booking.
 */

export type {
  BookingStatus,
  EscrowStatus,
  BookingDetail as Booking,
  BookingListResponse,
  CreateBookingRequest as BookingFormData,
} from '@/lib/api-schemas/booking.schema';

export {
  BookingStatusSchema,
  EscrowStatusSchema,
  BookingDetailSchema,
  BookingListResponseSchema,
} from '@/lib/api-schemas/booking.schema';

// ── Utility helpers (not part of the schema) ──────────────────────────────────

/** Normalise a raw status string from the API to lowercase. */
export function normaliseStatus(status: string): string {
  return status.toLowerCase();
}

// ─── Semantic status tokens ──────────────────────────────────────────────────

/**
 * Semantic status categories shared by badges, alerts and blockchain status
 * components. These map onto the shared design tokens (success, warning,
 * error, pending, focus) so state is never communicated by color alone.
 */
export type SemanticStatus =
  | 'success'
  | 'warning'
  | 'error'
  | 'pending'
  | 'neutral';

/** Human-readable label for each semantic status (used alongside icons). */
export const SEMANTIC_STATUS_LABELS: Record<SemanticStatus, string> = {
  success: 'Success',
  warning: 'Warning',
  error: 'Error',
  pending: 'Pending',
  neutral: 'Neutral',
};

/**
 * Map a booking status to its semantic status category. Unknown or
 * reconciliation-failure states fall back to `error` so they are never
 * presented as a confirmed success.
 */
export function bookingStatusToSemantic(status: string): SemanticStatus {
  switch (normaliseStatus(status)) {
    case 'confirmed':
    case 'completed':
      return 'success';
    case 'pending':
      return 'pending';
    case 'disputed':
    case 'escrow_reconcile_failed':
      return 'error';
    case 'cancelled':
      return 'neutral';
    default:
      return 'warning';
  }
}

// ─── Async state ─────────────────────────────────────────────────────────────

/**
 * Typed async state used by data hooks (booking history, notifications,
 * wishlists, analytics, search). Distinguishes initial loading from
 * background refresh and never represents stale data as confirmed success.
 */
export type AsyncState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'success'; data: T; isStale: boolean; refreshedAt: string | null }
  | { status: 'error'; error: Error; isRecoverable: boolean; previousData: T | null };

/** Metadata describing a refresh of already-loaded data. */
export interface RefreshMeta {
  /** True while a background refresh is in flight over existing data. */
  isRefreshing: boolean;
  /** ISO timestamp of the last confirmed successful response. */
  refreshedAt: string | null;
  /** True when the displayed data predates the latest successful fetch. */
  isStale: boolean;
}

/** Initial async state before any request has been made. */
export const IDLE_ASYNC_STATE: AsyncState<never> = { status: 'idle' };

// ─── Allowed lifecycle transitions ───────────────────────────────────────────

/**
 * Valid transitions the current user (tenant) may trigger from each state.
 * Mirrors the server-side state machine.
 */
export const TENANT_TRANSITIONS: Record<
  string,
  ('confirm' | 'complete' | 'cancel' | 'dispute')[]
> = {
  pending: ['cancel'],
  confirmed: ['complete', 'dispute', 'cancel'],
  completed: [],
  cancelled: [],
  disputed: [],
};

// ─── Payment / transaction status ────────────────────────────────────────────

/**
 * Explicit Stellar payment lifecycle states.
 *
 * - `submitted`  — broadcast acknowledged by the provider, not yet in a ledger.
 * - `pending`    — accepted by the network, awaiting ledger inclusion.
 * - `confirmed`  — included in a ledger (final success).
 * - `failed`     — final failure; safe to retry.
 * - `ambiguous`  — outcome unknown (e.g. polling timeout); must go through
 *                  reconciliation, never a blind retry.
 */
export type PaymentStatus =
  | 'submitted'
  | 'pending'
  | 'confirmed'
  | 'failed'
  | 'ambiguous';

/** Stellar networks the app can operate on. */
export type StellarNetwork = 'mainnet' | 'testnet';

/** Statuses after which a broadcast must not be retried blindly. */
export const NON_RETRYABLE_PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'submitted',
  'pending',
  'confirmed',
  'ambiguous',
];

/** True when the payment reached a final, successful ledger state. */
export function isPaymentConfirmed(status?: PaymentStatus | null): boolean {
  return status === 'confirmed';
}

/** True when a retry is safe (final failure only). */
export function isPaymentRetryable(status?: PaymentStatus | null): boolean {
  return status === 'failed';
}

/** True when the outcome is unresolved and needs reconciliation. */
export function isPaymentAmbiguous(status?: PaymentStatus | null): boolean {
  return status === 'ambiguous';
}

// ─── Core types ───────────────────────────────────────────────────────────────

// ─── Monetary precision & currency conversion ────────────────────────────────

/**
 * Rounding modes supported by the backend conversion helpers.
 * Mirrors the server-side enum so quotes can disclose their rounding behaviour.
 */
export type RoundingMode = 'half_up' | 'half_even' | 'floor' | 'ceil';

/**
 * Snapshot of a converted display amount attached to a quote/booking.
 *
 * `display_amount` is a decimal string in the display currency's minor units
 * (never a binary float) so the UI, API and DB agree on the exact amount.
 */
export interface DisplayCurrencySnapshot {
  /** ISO 4217 code (or 'USDC') of the currency shown to the user. */
  display_currency: string;
  /** Decimal string of the converted amount in display-currency minor units. */
  display_amount: string;
  /** Decimal string of the original amount in its source minor units. */
  original_amount?: string;
  /** Currency the original amount is denominated in. */
  original_currency?: string;
  /** Decimal places supported for `display_currency`. */
  display_decimals?: number;
  /** Identifier of the rate source (e.g. provider name). */
  rate_source?: string;
  /** Unix epoch milliseconds when the rate was fetched. */
  rate_timestamp_ms?: number;
  /** True when the rate is older than the configured freshness window. */
  rate_stale?: boolean;
  /** Rounding mode applied during conversion. */
  rounding_mode?: RoundingMode;
}

// ─── Payment timeline ────────────────────────────────────────────────────────

/**
 * Canonical payment timeline states, derived from the payment ledger.
 * Provider processing states are distinct from final ledger confirmation.
 */
export type PaymentTimelineStatus =
  | 'quote_created'
  | 'payment_submitted'
  | 'provider_processing'
  | 'ledger_confirmed'
  | 'settled'
  | 'refunded'
  | 'failed'
  | 'pending';

/** Terminal timeline states — polling must stop once reached. */
export const TERMINAL_PAYMENT_STATUSES: readonly PaymentTimelineStatus[] = [
  'ledger_confirmed',
  'settled',
  'refunded',
  'failed',
] as const;

export function isTerminalPaymentStatus(status: PaymentTimelineStatus): boolean {
  return TERMINAL_PAYMENT_STATUSES.includes(status);
}

/** A single entry in the payment timeline. */
export interface PaymentTimelineEvent {
  /** Stable identifier for the event (ledger entry id). */
  id: string;
  status: PaymentTimelineStatus;
  /** Human-readable label safe for display to booking participants. */
  label: string;
  /** ISO 8601 timestamp of when the event occurred. */
  occurred_at: string;
  /** True when this event is the current/latest state. */
  current?: boolean;
  /** True when the event represents a terminal state. */
  terminal?: boolean;
  /** Optional safe next step for pending/failed states. */
  next_step?: string | null;
  /** Optional amount snapshot associated with the event. */
  amount?: DisplayCurrencySnapshot;
}

/** Full timeline payload returned by the payment timeline API. */
export interface PaymentTimeline {
  booking_id: string;
  events: PaymentTimelineEvent[];
  /** Latest status, convenience mirror of the last event. */
  status: PaymentTimelineStatus;
  /** True when no further updates are expected. */
  terminal: boolean;
  /** Rate/conversion details for support and user-facing disclosure. */
  rate_source?: string;
  rate_timestamp_ms?: number;
  rate_stale?: boolean;
  rounding_mode?: RoundingMode;
}

// ─── Core types ───────────────────────────────────────────────────────────────

export interface Booking {
  id: string;
  property_id: string;
  tenant_id: string;
  check_in: string;
  check_out: string;
  guest_count: number;
  total_price: number;
  status: BookingStatus;
  escrow_id?: string;
  escrow_status?: 'locked' | 'released' | 'refunded' | 'pending' | 'manual_review';
  on_chain_id?: number;
  /** Stellar network the escrow/payment was created on. */
  network?: StellarNetwork;
  /** Transaction hash of the escrow/payment broadcast. */
  tx_hash?: string | null;
  /** Explicit payment lifecycle state for UI status + retry guidance. */
  payment_status?: PaymentStatus;
  /**
   * Provider availability at the time the booking was created/updated.
   * When the escrow provider is unavailable the booking is only a reservation
   * and must never be presented as paid or escrowed.
   */
  provider_availability?: ProviderAvailability;
  /**
   * Reconciliation state for deferred escrow operations. Present when an
   * escrow call was queued or its outcome is unresolved.
   */
  reconciliation_state?: ReconciliationState;
  /**
   * ISO timestamp after which an unpaid reservation hold expires and the
   * booking is released. Null/absent when no hold applies.
   */
  hold_expires_at?: string | null;
  /** True when the reservation hold has expired and been released. */
  hold_released?: boolean;
  rules_acknowledged_at?: string | null;
  dispute_reason?: string | null;
  created_at: string;
  updated_at?: string;
  /** Converted display amount snapshot; absent when no conversion applies. */
  display?: DisplayCurrencySnapshot;
  display_currency?: string;
  display_amount?: string;
  rate_timestamp_ms?: number;
  rate_stale?: boolean;
}

// ─── Provider availability & reconciliation ──────────────────────────────────

/**
 * Availability of an external provider (escrow / Stellar) as reported by the
 * operational health signal. `degraded` means calls may time out or fail
 * intermittently; `unavailable` means the circuit breaker is open.
 */
export type ProviderAvailability = 'available' | 'degraded' | 'unavailable';

/**
 * Reconciliation state for escrow operations that could not be confirmed
 * synchronously. Deferred operations are durable and must not be duplicated
 * on recovery.
 */
export type ReconciliationState =
  | 'not_required'
  | 'queued'
  | 'in_progress'
  | 'reconciled'
  | 'failed';

/** True when the provider is not fully available. */
export function isProviderUnavailable(
  availability?: ProviderAvailability | null,
): boolean {
  return availability === 'degraded' || availability === 'unavailable';
}

/**
 * True when a booking's escrow/payment state is confirmed by the provider.
 * Never returns true while the provider is unavailable or reconciliation is
 * still pending, so UI never implies funds are held.
 */
export function isEscrowConfirmed(booking: {
  escrow_status?: string | null;
  payment_status?: PaymentStatus | null;
  provider_availability?: ProviderAvailability | null;
  reconciliation_state?: ReconciliationState | null;
}): boolean {
  if (isProviderUnavailable(booking.provider_availability)) return false;
  if (
    booking.reconciliation_state === 'queued' ||
    booking.reconciliation_state === 'in_progress' ||
    booking.reconciliation_state === 'failed'
  ) {
    return false;
  }
  return (
    booking.escrow_status === 'locked' ||
    booking.escrow_status === 'released' ||
    isPaymentConfirmed(booking.payment_status)
  );
}

/** True when an unpaid reservation hold has passed its expiry timestamp. */
export function isHoldExpired(
  holdExpiresAt?: string | null,
  now: number = Date.now(),
): boolean {
  if (!holdExpiresAt) return false;
  const expires = Date.parse(holdExpiresAt);
  return Number.isFinite(expires) && expires <= now;
}

// ─── Dispute timeline (participant-safe read model) ──────────────────────────

/**
 * Lifecycle stages of a dispute as exposed to participants.
 *
 * A recorded decision is deliberately distinct from the financial settlement
 * that follows it: a refund or release may still be pending (or may fail)
 * after the decision has been recorded.
 */
export type DisputeTimelineStage =
  | 'opened'
  | 'under_review'
  | 'decision_recorded'
  | 'settlement_pending'
  | 'settlement_completed'
  | 'settlement_failed';

/** Financial action that a dispute decision may trigger. */
export type DisputeFinancialAction = 'refund' | 'release' | 'none';

/** Verified state of the financial action, sourced from the payment ledger. */
export type DisputeSettlementStatus =
  | 'not_required'
  | 'pending'
  | 'completed'
  | 'failed';

/** A single entry in the participant-safe dispute timeline. */
export interface DisputeTimelineEvent {
  id: string;
  stage: DisputeTimelineStage;
  /** ISO timestamp of when this transition occurred. */
  occurred_at: string;
  /** Participant-facing summary. Never contains internal evidence or reviewer notes. */
  message?: string | null;
  /** Financial action associated with this event, if any. */
  financial_action?: DisputeFinancialAction;
  /** Verified settlement status at the time of this event. */
  settlement_status?: DisputeSettlementStatus;
}

/**
 * Aggregated dispute timeline for a booking.
 *
 * `decision_recorded` reflects that a decision exists; it does NOT imply the
 * refund/release has completed. Consumers must check `settlement_status`
 * (and `settlement_completed_at`) before presenting the dispute as resolved.
 */
export interface DisputeTimeline {
  booking_id: string;
  dispute_id?: string;
  /** Current authoritative stage, derived from decision history + payment state. */
  current_stage: DisputeTimelineStage;
  /** Whether a decision has been recorded (independent of settlement). */
  decision_recorded: boolean;
  /** ISO timestamp of the recorded decision, if any. */
  decision_recorded_at?: string | null;
  /** Financial action resulting from the decision, if any. */
  financial_action: DisputeFinancialAction;
  /** Verified settlement state from the payment ledger. */
  settlement_status: DisputeSettlementStatus;
  /** ISO timestamp when settlement was verified complete, if applicable. */
  settlement_completed_at?: string | null;
  /** ISO timestamp of the last settlement attempt (successful or not). */
  settlement_last_attempt_at?: string | null;
  /** Participant-safe failure reason when settlement_status is 'failed'. */
  settlement_failure_reason?: string | null;
  /** Ordered events, oldest first. */
  events: DisputeTimelineEvent[];
}

import type { BookingDetail } from '@/lib/api-schemas/booking.schema';

export interface BookingWithProperty extends BookingDetail {
  property?: {
    id: string;
    title: string;
    city?: string;
    country?: string;
    address?: string;
    images?: string[];
    slug?: string;
    owner_id?: string;
  };
}

// ─── Realtime event identity & reconciliation ────────────────────────────────

/**
 * Identity of a realtime booking event, used to deduplicate replayed events
 * after a reconnect and to track the last processed event per booking.
 */
export interface BookingRealtimeEventMeta {
  /** Stable, monotonically ordered identifier of the event. */
  event_id: string;
  /** Booking the event applies to. */
  booking_id: string;
  /** ISO timestamp of when the server persisted the event. */
  occurred_at: string;
  /** ISO timestamp of the authoritative booking state after this event. */
  updated_at?: string;
  /** Monotonic sequence number, when the channel provides one. */
  sequence?: number;
}

/** Reconciliation metadata tracked by realtime consumers per booking. */
export interface BookingReconciliationState {
  /** Last event ID successfully applied to local state. */
  last_processed_event_id: string | null;
  /** ISO timestamp of the last authoritative server refresh. */
  last_refreshed_at: string | null;
  /** True when local state may be behind the server (e.g. after a disconnect). */
  needs_refresh: boolean;
}

// ─── Review eligibility ──────────────────────────────────────────────────────

/** Party a review may be written about. */
export type ReviewTarget = 'property' | 'tenant' | 'owner';

/** Reason a review is not currently available, for UI messaging. */
export type ReviewIneligibilityReason =
  | 'booking_not_completed'
  | 'booking_cancelled'
  | 'booking_pending'
  | 'not_participant'
  | 'outside_policy_window'
  | 'already_reviewed'
  | 'wrong_property';

/**
 * Server-derived review eligibility for a booking. Never trust client-supplied
 * eligibility; this mirrors the authoritative server query.
 */
export interface BookingReviewEligibility {
  booking_id: string;
  /** True only when the current user may submit a review for this booking. */
  eligible: boolean;
  /** Targets the current user is allowed to review. */
  allowed_targets: ReviewTarget[];
  /** Targets already reviewed by the current user for this booking. */
  reviewed_targets: ReviewTarget[];
  /** ISO timestamp when the review window closes, if applicable. */
  review_deadline?: string | null;
  /** Machine-readable reason when `eligible` is false. */
  reason?: ReviewIneligibilityReason | null;
  /** Human-readable explanation safe to display in the UI. */
  message?: string | null;
}
