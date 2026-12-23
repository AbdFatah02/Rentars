/**
 * Payment service — canonical state machine for USDC payment intents.
 *
 * State lifecycle (closes #609):
 *
 *   ┌─────────┐
 *   │ pending │  Payment intent created; no transaction submitted yet.
 *   └────┬────┘
 *        │ submitTransaction()
 *        ▼
 *   ┌───────────┐
 *   │ submitted │  Signed XDR delivered to Stellar Horizon; awaiting ledger.
 *   └─────┬─────┘
 *         ├─── confirmTransaction() → ┌───────────┐
 *         │                           │ confirmed │  Ledger sealed; escrow funded.
 *         │                           └───────────┘
 *         ├─── on-chain failure   → ┌────────┐
 *         │                         │ failed │  Terminal; no escrow.
 *         │                         └────────┘
 *         └─── 60 s timeout      → ┌───────────┐
 *                                  │ timed_out │  May be retried.
 *                                  └───────────┘
 *
 * Additional terminal states:
 *   refunded      — escrow cancelled, funds returned to tenant.
 *   under_review  — conflicting update quarantined for manual review.
 *
 * Rules enforced here:
 *  1. Transitions only advance through the allowed graph; regressive moves
 *     are rejected and quarantined as `under_review`.
 *  2. Each event carries a SHA-256 hash of its payload; duplicate hashes
 *     are idempotently replayed without re-applying side-effects.
 *  3. External provider IDs (escrow_id, stellar_tx_hash) are stored so
 *     every payment has a complete, auditable lifecycle.
 *  4. Unknown / unsupported statuses returned by external providers are
 *     quarantined rather than silently accepted.
 *
 * State ownership (closes #116):
 *
 *  Terminal states (`confirmed`, `refunded`, `failed`) are *contract-owned*.
 *  They may only be entered when the transition is backed by verified
 *  on-chain evidence (a sealed ledger event whose booking, amount and
 *  escrow all match the payment record). Off-chain actors (provider
 *  callbacks, sync services, payment UI) may only *request* a transition;
 *  they can never unilaterally mark funds released or refunded.
 *
 *  Pending states (`pending`, `submitted`, `timed_out`) are *off-chain
 *  owned*: they reflect intent and submission progress and carry no
 *  settlement authority.
 *
 *  When on-chain and provider state disagree, the payment is moved to
 *  `under_review` with the disagreement recorded — it is never silently
 *  resolved in favour of either side.
 */

import { createHash, randomUUID } from 'node:crypto';
import { supabase } from '@/config/supabase.js';
import { recordWorkflowMetric } from '@/middleware/metrics.middleware.js';
import { auditLogger } from './auditLogger.service.js';
import { getStellarNetworkConfig } from '@/config/stellar.config.js';
import {
  amountUsdcToStroops,
  assertSupportedPrecision,
  compareMinorUnits,
  type CurrencyCode,
  type QuoteConversionDetails,
} from './payment.utils.js';
import type { ServiceResponse } from './index.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type PaymentStatus =
  | 'pending'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'timed_out'
  | 'refunded'
  | 'under_review';

/**
 * Allowed forward transitions in the payment state machine.
 * Any move not listed here is rejected and quarantined.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<PaymentStatus, ReadonlyArray<PaymentStatus>>> = {
  pending:      ['submitted', 'failed'],
  submitted:    ['confirmed', 'failed', 'timed_out'],
  confirmed:    ['refunded'],
  failed:       [],                         // terminal
  timed_out:    ['submitted', 'failed'],    // retryable
  refunded:     [],                         // terminal
  under_review: ['pending', 'failed'],      // admin-only resolution
};

/**
 * External provider statuses mapped to canonical PaymentStatus.
 * Anything not listed is treated as unknown → under_review.
 */
const PROVIDER_STATUS_MAP: Readonly<Record<string, PaymentStatus>> = {
  // Stellar / Horizon
  SUCCESS:   'confirmed',
  FAILED:    'failed',
  NOT_FOUND: 'timed_out',
  // TrustlessWork escrow statuses
  funded:    'confirmed',
  released:  'refunded',
  cancelled: 'failed',
  disputed:  'under_review',
  created:   'pending',
};

export interface Payment {
  id: string;
  booking_id: string;
  tenant_id: string;
  /** Amount in USDC stroops (integer, 1 USDC = 10_000_000 stroops). */
  amount_stroops: bigint;
  /** Supported currency token — currently only USDC. */
  currency: 'USDC';
  stellar_tx_hash: string | null;
  /** Stellar network the transaction was signed/submitted on (e.g. 'testnet'). */
  network: string | null;
  /** Stellar account (public key) that signed the transaction. */
  source_account: string | null;
  /** TrustlessWork escrow contract ID, if applicable. */
  escrow_id: string | null;
  /** Quote reference hash signed at intent creation (for amount integrity). */
  quote_hash: string | null;
  /**
   * Original amount in the currency the tenant was quoted in, expressed in
   * that currency's canonical minor units (integer, never floating point).
   */
  original_amount_minor: bigint | null;
  /** Currency of the original quoted amount. */
  original_currency: CurrencyCode | null;
  /** Converted amount in USDC stroops (integer minor units). */
  converted_amount_stroops: bigint | null;
  /** Identifier of the rate source used for the conversion (e.g. 'coingecko'). */
  rate_source: string | null;
  /** ISO-8601 timestamp of when the exchange rate was captured. */
  rate_timestamp: string | null;
  /** Rounding mode applied during conversion (e.g. 'half_up'). */
  rounding_mode: string | null;
  status: PaymentStatus;
  /** Version counter incremented on every transition (optimistic concurrency). */
  version: number;
  /** SHA-256 of the last event payload that triggered a transition. */
  last_event_hash: string | null;
  /** Verified ledger sequence of the sealed settlement event, if known. */
  settlement_ledger: number | null;
  /** ISO-8601 timestamp of when the payment reached a verified terminal state. */
  completed_at: string | null;
  /** Total amount refunded against this payment, in stroops (verified). */
  refunded_amount_stroops: bigint;
  created_at: string;
  updated_at: string;
  metadata: Record<string, unknown> | null;
}

/**
 * Verified ledger totals for a payment, derived from immutable ledger events
 * and verified settlement evidence. Used by receipt generation so receipts
 * always match the ledger rather than mutable payment rows.
 */
export interface VerifiedLedgerTotals {
  paymentId: string;
  bookingId: string;
  currency: 'USDC';
  /** Gross amount captured (verified settled amount), in stroops. */
  capturedStroops: bigint;
  /** Total verified refunded amount, in stroops. */
  refundedStroops: bigint;
  /** Net amount retained after verified refunds, in stroops. */
  netStroops: bigint;
  /** True only when the payment is in a verified terminal state. */
  settled: boolean;
  /** Terminal status backing the totals (confirmed/refunded/failed). */
  terminalStatus: PaymentStatus | null;
  /** Stellar transaction hash of the verified settlement, if any. */
  txHash: string | null;
  /** Ledger sequence of the verified settlement, if any. */
  ledger: number | null;
  /** ISO-8601 timestamp of verified completion, if any. */
  completedAt: string | null;
}

/**
 * Refund lifecycle status. A policy decision alone is never reported as a
 * completed refund — only verified provider state may mark `completed`.
 */
export type RefundStatus =
  | 'requested'
  | 'policy_calculated'
  | 'submitted'
  | 'pending'
  | 'partial'
  | 'completed'
  | 'failed'
  | 'under_review';

export interface RefundRecord {
  id: string;
  payment_id: string;
  booking_id: string;
  /** Requested refund amount in stroops (integer minor units). */
  requested_amount_stroops: bigint;
  /** Policy-calculated refund amount in stroops. */
  calculated_amount_stroops: bigint | null;
  /** Final verified refunded amount in stroops (null until provider confirms). */
  final_amount_stroops: bigint | null;
  /** Booking policy version the calculation was based on. */
  policy_version: string | null;
  /** Provider transaction reference for the refund, once known. */
  provider_tx_ref: string | null;
  status: RefundStatus;
  /** Idempotency key so repeated refund requests cannot double-refund. */
  idempotency_key: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreatePaymentIntentParams {
  bookingId: string;
  tenantId: string;
  /** Amount in USDC stroops (integer). Use amountUsdcToStroops() to convert. */
  amountStroops: bigint;
  /** Quote hash produced by payment.utils.ts#hashQuote() and verified server-side. */
  quoteHash?: string;
  escrowId?: string;
  /** Stellar network the intent is bound to (validated before signing/submission). */
  network?: string;
  /** Stellar account expected to sign the transaction. */
  sourceAccount?: string;
  metadata?: Record<string, unknown>;
  /**
   * Whether the tenant account is currently suspended (admin moderation).
   * Suspended tenants may not initiate new payment intents. Existing payments
   * and escrow are never mutated by suspension (see policy below).
   */
  tenantSuspended?: boolean;
  /**
   * Conversion details captured at quote time. When provided, the original
   * currency amount, converted amount, rate source and rate timestamp are
   * persisted alongside the payment intent for audit and disclosure.
   */
  conversion?: QuoteConversionDetails;
}

export interface TransitionResult {
  payment: Payment;
  /** True when the event was a duplicate (same hash) — no side-effects applied. */
  replayed: boolean;
}

/**
 * Verified on-chain evidence required to enter a terminal state.
 *
 * This is the *only* authority that can move a payment to `confirmed`,
 * `refunded` or `failed`. It must be produced by a verifier that has
 * independently confirmed the ledger event (e.g. Horizon transaction
 * lookup + escrow contract read), never by a raw provider callback.
 */
export interface VerifiedChainEvidence {
  /** Stellar transaction hash of the sealed ledger event. */
  txHash: string;
  /** Ledger sequence in which the event was sealed (must be > 0). */
  ledger: number;
  /** Booking the on-chain event belongs to — must match the payment. */
  bookingId: string;
  /** Escrow contract the event was emitted from — must match the payment. */
  escrowId: string;
  /** Amount settled on-chain, in stroops — must match the payment. */
  amountStroops: bigint;
  /** Canonical status the verified event represents. */
  status: Extract<PaymentStatus, 'confirmed' | 'refunded' | 'failed'>;
  /** True only when the verifier authenticated and validated the event. */
  verified: boolean;
}

/** States that represent settlement and are owned by the contract. */
const TERMINAL_STATES: ReadonlySet<PaymentStatus> = new Set([
  'confirmed',
  'refunded',
  'failed',
]);

/** States that represent off-chain intent/progress only. */
const PENDING_STATES: ReadonlySet<PaymentStatus> = new Set([
  'pending',
  'submitted',
  'timed_out',
]);

/** Returns true when `status` is a terminal, contract-owned state. */
export function isTerminalStatus(status: PaymentStatus): boolean {
  return TERMINAL_STATES.has(status);
}

/** Returns true when `status` is a pending, off-chain-owned state. */
export function isPendingStatus(status: PaymentStatus): boolean {
  return PENDING_STATES.has(status);
}

/**
 * Validate that `evidence` is authentic and consistent with `payment`.
 *
 * @returns null when the evidence is valid, otherwise a human-readable
 *          reason describing why it must not be trusted.
 */
export function validateChainEvidence(
  payment: Payment,
  evidence: VerifiedChainEvidence,
): string | null {
  if (!evidence.verified) return 'Chain evidence is not verified';
  if (!evidence.txHash) return 'Chain evidence missing transaction hash';
  if (!Number.isInteger(evidence.ledger) || evidence.ledger <= 0) {
    return 'Chain evidence missing sealed ledger sequence';
  }
  if (evidence.bookingId !== payment.booking_id) {
    return `Chain evidence booking mismatch: ${evidence.bookingId} ≠ ${payment.booking_id}`;
  }
  if (!payment.escrow_id || evidence.escrowId !== payment.escrow_id) {
    return `Chain evidence escrow mismatch: ${evidence.escrowId} ≠ ${payment.escrow_id ?? 'none'}`;
  }
  if (evidence.amountStroops !== payment.amount_stroops) {
    return `Chain evidence amount mismatch: ${evidence.amountStroops} ≠ ${payment.amount_stroops}`;
  }
  if (!isTerminalStatus(evidence.status)) {
    return `Chain evidence status ${evidence.status} is not terminal`;
  }
  return null;
}

// ─── Escrow operation state machine (issues #949 / #993) ─────────────────────

/**
 * Escrow operation kinds. Each kind is a distinct external side-effect and
 * therefore has its own idempotency domain.
 */
export type EscrowOperationKind = 'create' | 'release' | 'refund';

/**
 * Escrow operation lifecycle:
 *
 *   ┌───────────┐  persist fingerprint + key, then submit
 *   │  pending  │──────────────────────────────────────────────┐
 *   └─────┬─────┘                                              │
 *         │ provider accepted                                  │ timeout / unknown
 *         ▼                                                    ▼
 *   ┌───────────┐                                     ┌──────────────┐
 *   │ submitted │                                     │  ambiguous   │
 *   └─────┬─────┘                                     └──────┬───────┘
 *         │ confirmed / failed                               │ reconcile
 *         ▼                                                  │ (query provider)
 *   ┌───────────┐   ┌────────┐                               │
 *   │ confirmed │   │ failed │◄──────────────────────────────┘
 *   └───────────┘   └────────┘
 *
 * Rules:
 *  - The request fingerprint and operation key are persisted BEFORE the
 *    provider is called, so a crash/retry can never create a second escrow.
 *  - `ambiguous` operations block further submissions until reconciled by
 *    querying provider state.
 *  - Retries are bounded and only permitted for safe transient failures.
 */
export type EscrowOperationStatus =
  | 'pending'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'ambiguous';

/** Maximum number of submission attempts for a single operation key. */
export const MAX_ESCROW_OPERATION_ATTEMPTS = 3;

export interface EscrowOperation {
  id: string;
  /** Durable, caller-supplied idempotency key (unique per booking+kind). */
  operation_key: string;
  booking_id: string;
  payment_id: string | null;
  kind: EscrowOperationKind;
  status: EscrowOperationStatus;
  /** SHA-256 fingerprint of the request payload (amount, parties, etc.). */
  request_fingerprint: string;
  /** Provider-side reference (escrow id / tx hash) once known. */
  provider_reference: string | null;
  attempts: number;
  /** Correlation id propagated from the originating request. */
  correlation_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface EscrowOperationContext {
  /** Originating request correlation id (from correlation middleware). */
  correlationId?: string;
  bookingId: string;
  paymentId?: string;
  /** Stable idempotency key; defaults to a deterministic booking+kind key. */
  operationKey?: string;
}

export interface BeginEscrowOperationParams extends EscrowOperationContext {
  kind: EscrowOperationKind;
  /** Request payload used to compute the fingerprint (never logged raw). */
  request: Record<string, unknown>;
}

export interface EscrowOperationResult {
  operation: EscrowOperation;
  /** True when an existing operation was reused (idempotent replay). */
  replayed: boolean;
  /** True when the operation is ambiguous and must be reconciled first. */
  requiresReconciliation: boolean;
}

// ─── Logging / redaction helpers ─────────────────────────────────────────────

const REDACTED = '[REDACTED]';

/** Keys whose values must never appear in logs. */
const SENSITIVE_KEY_PATTERN =
  /(authorization|auth|token|secret|private[_-]?key|seed|mnemonic|password|signature|xdr|signed[_-]?payload|payment[_-]?payload)/i;

/**
 * Recursively redact sensitive values (auth headers, wallet secrets, signed
 * XDR / full payment payloads) from an object before logging.
 */
export function redactForLog(value: unknown, depth = 0): unknown {
  if (depth > 6) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactForLog(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_PATTERN.test(k) ? REDACTED : redactForLog(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Emit a structured, redacted log line carrying the correlation context so an
 * operator can trace one booking request through backend and worker events.
 */
function logEscrowEvent(
  event: string,
  ctx: { correlationId?: string | null; bookingId?: string | null; operationId?: string | null },
  fields: Record<string, unknown> = {},
): void {
  const line = {
    scope: 'escrow_operation',
    event,
    correlation_id: ctx.correlationId ?? null,
    booking_id: ctx.bookingId ?? null,
    operation_id: ctx.operationId ?? null,
    ...(redactForLog(fields) as Record<string, unknown>),
  };
  console.info(`[Escrow] ${JSON.stringify(line)}`);
}

/** Deterministic default operation key for a booking + kind. */
export function defaultOperationKey(bookingId: string, kind: EscrowOperationKind): string {
  return `escrow:${bookingId}:${kind}`;
}

/** Stable SHA-256 fingerprint of an escrow request payload. */
export function fingerprintEscrowRequest(request: Record<string, unknown>): string {
  return hashEventPayload(request);
}

// ─── Escrow operation persistence ────────────────────────────────────────────

/**
 * Persist (or reuse) an escrow operation BEFORE any provider call.
 *
 * Idempotency contract:
 *  - The operation key is unique; a second call with the same key returns the
 *    existing row instead of creating a new one.
 *  - A different fingerprint under the same key is rejected as a conflict.
 *  - If the existing operation is `ambiguous`, the caller must reconcile
 *    before submitting again (`requiresReconciliation: true`).
 */
export async function beginEscrowOperation(
  params: BeginEscrowOperationParams,
): Promise<ServiceResponse<EscrowOperationResult>> {
  const { kind, request, bookingId, paymentId, correlationId } = params;
  const operationKey = params.operationKey ?? defaultOperationKey(bookingId, kind);
  const fingerprint = fingerprintEscrowRequest(request);

  const { data: existing } = await supabase
    .from('escrow_operations')
    .select()
    .eq('operation_key', operationKey)
    .maybeSingle();

  if (existing) {
    const op = rowToEscrowOperation(existing);
    if (op.request_fingerprint !== fingerprint) {
      logEscrowEvent('fingerprint_conflict', {
        correlationId: correlationId ?? op.correlation_id,
        bookingId,
        operationId: op.id,
      }, { kind, operationKey });
      return {
        success: false,
        error: `Escrow operation ${operationKey} already exists with a different request fingerprint`,
      };
    }
    const requiresReconciliation = op.status === 'ambiguous';
    logEscrowEvent('operation_reused', {
      correlationId: correlationId ?? op.correlation_id,
      bookingId,
      operationId: op.id,
    }, { kind, status: op.status, attempts: op.attempts, requiresReconciliation });
    return {
      success: true,
      data: { operation: op, replayed: true, requiresReconciliation },
    };
  }

  const { data, error } = await supabase
    .from('escrow_operations')
    .insert({
      operation_key: operationKey,
      booking_id: bookingId,
      payment_id: paymentId ?? null,
      kind,
      status: 'pending',
      request_fingerprint: fingerprint,
      provider_reference: null,
      attempts: 0,
      correlation_id: correlationId ?? null,
      last_error: null,
    })
    .select()
    .single();

  if (error || !data) {
    // Unique-violation race: another process inserted first — reuse it.
    if (error?.code === '23505') {
      const { data: raced } = await supabase
        .from('escrow_operations')
        .select()
        .eq('operation_key', operationKey)
        .single();
      if (raced) {
        const op = rowToEscrowOperation(raced);
        return {
          success: true,
          data: {
            operation: op,
            replayed: true,
            requiresReconciliation: op.status === 'ambiguous',
          },
        };
      }
    }
    return {
      success: false,
      error: `Failed to persist escrow operation: ${error?.message ?? 'unknown error'}`,
    };
  }

  const op = rowToEscrowOperation(data);
  logEscrowEvent('operation_created', {
    correlationId: correlationId ?? null,
    bookingId,
    operationId: op.id,
  }, { kind, operationKey });
  return {
    success: true,
    data: { operation: op, replayed: false, requiresReconciliation: false },
  };
}

/**
 * Record that the operation was submitted to the provider. Increments the
 * attempt counter and enforces the bounded-retry limit.
 */
export async function markEscrowOperationSubmitted(
  operationId: string,
  ctx: { correlationId?: string | null; bookingId?: string | null },
): Promise<ServiceResponse<EscrowOperation>> {
  const op = await getEscrowOperation(operationId);
  if (!op) return { success: false, error: 'Escrow operation not found' };

  if (op.status === 'ambiguous') {
    return {
      success: false,
      error: `Escrow operation ${op.operation_key} is ambiguous; reconcile before retrying`,
    };
  }
  if (op.status === 'confirmed') {
    return { success: true, data: op };
  }
  if (op.attempts >= MAX_ESCROW_OPERATION_ATTEMPTS) {
    logEscrowEvent('retry_exhausted', {
      correlationId: ctx.correlationId ?? op.correlation_id,
      bookingId: ctx.bookingId ?? op.booking_id,
      operationId: op.id,
    }, { attempts: op.attempts });
    return {
      success: false,
      error: `Escrow operation ${op.operation_key} exceeded ${MAX_ESCROW_OPERATION_ATTEMPTS} attempts`,
    };
  }

  const { data, error } = await supabase
    .from('escrow_operations')
    .update({
      status: 'submitted',
      attempts: op.attempts + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', operationId)
    .eq('version' in op ? (op as unknown as { version: number }).version : 'id', operationId)
    .select()
    .single();

  if (error || !data) {
    return { success: false, error: `Failed to mark escrow operation submitted: ${error?.message ?? 'unknown error'}` };
  }

  const updated = rowToEscrowOperation(data);
  logEscrowEvent('operation_submitted', {
    correlationId: ctx.correlationId ?? updated.correlation_id,
    bookingId: ctx.bookingId ?? updated.booking_id,
    operationId: updated.id,
  }, { kind: updated.kind, attempts: updated.attempts });
  return { success: true, data: updated };
}

/**
 * Mark an operation ambiguous after a timeout or unknown provider outcome.
 * Ambiguous operations block further submissions until reconciled.
 */
export async function markEscrowOperationAmbiguous(
  operationId: string,
  reason: string,
  ctx: { correlationId?: string | null; bookingId?: string | null },
): Promise<ServiceResponse<EscrowOperation>> {
  const op = await getEscrowOperation(operationId);
  if (!op) return { success: false, error: 'Escrow operation not found' };

  const { data, error } = await supabase
    .from('escrow_operations')
    .update({
      status: 'ambiguous',
      last_error: reason,
      updated_at: new Date().toISOString(),
    })
    .eq('id', operationId)
    .select()
    .single();

  if (error || !data) {
    return { success: false, error: `Failed to mark escrow operation ambiguous: ${error?.message ?? 'unknown error'}` };
  }

  const updated = rowToEscrowOperation(data);
  logEscrowEvent('operation_ambiguous', {
    correlationId: ctx.correlationId ?? updated.correlation_id,
    bookingId: ctx.bookingId ?? updated.booking_id,
    operationId: updated.id,
  }, { kind: updated.kind, reason });
  return { success: true, data: updated };
}

/**
 * Reconcile an ambiguous operation by querying provider state. Only after a
 * definitive provider answer is the operation moved to confirmed/failed.
 */
export async function reconcileEscrowOperation(
  operationId: string,
  providerStatus: string,
  providerReference: string | null,
  ctx: { correlationId?: string | null; bookingId?: string | null },
): Promise<ServiceResponse<EscrowOperation>> {
  const op = await getEscrowOperation(operationId);
  if (!op) return { success: false, error: 'Escrow operation not found' };

  const mapped = mapProviderStatus(providerStatus);
  let nextStatus: EscrowOperationStatus;
  if (mapped === 'confirmed') nextStatus = 'confirmed';
  else if (mapped === 'failed') nextStatus = 'failed';
  else {
    // Still unknown — remain ambiguous, do not permit resubmission.
    logEscrowEvent('reconcile_inconclusive', {
      correlationId: ctx.correlationId ?? op.correlation_id,
      bookingId: ctx.bookingId ?? op.booking_id,
      operationId: op.id,
    }, { providerStatus });
    return { success: true, data: op };
  }

  const { data, error } = await supabase
    .from('escrow_operations')
    .update({
      status: nextStatus,
      provider_reference: providerReference ?? op.provider_reference,
      updated_at: new Date().toISOString(),
    })
    .eq('id', operationId)
    .select()
    .single();

  if (error || !data) {
    return { success: false, error: `Failed to reconcile escrow operation: ${error?.message ?? 'unknown error'}` };
  }

  const updated = rowToEscrowOperation(data);
  logEscrowEvent('operation_reconciled', {
    correlationId: ctx.correlationId ?? updated.correlation_id,
    bookingId: ctx.bookingId ?? updated.booking_id,
    operationId: updated.id,
  }, { kind: updated.kind, status: updated.status, providerReference });
  return { success: true, data: updated };
}

/**
 * Finalize an operation with a definitive provider outcome (confirmed/failed).
 */
export async function completeEscrowOperation(
  operationId: string,
  outcome: 'confirmed' | 'failed',
  providerReference: string | null,
  ctx: { correlationId?: string | null; bookingId?: string | null },
): Promise<ServiceResponse<EscrowOperation>> {
  const op = await getEscrowOperation(operationId);
  if (!op) return { success: false, error: 'Escrow operation not found' };

  // Idempotent: already terminal with same outcome → replay.
  if (op.status === outcome) {
    return { success: true, data: op };
  }
  if (op.status === 'confirmed' && outcome === 'failed') {
    return { success: false, error: `Escrow operation ${op.operation_key} already confirmed` };
  }

  const { data, error } = await supabase
    .from('escrow_operations')
    .update({
      status: outcome,
      provider_reference: providerReference ?? op.provider_reference,
      updated_at: new Date().toISOString(),
    })
    .eq('id', operationId)
    .select()
    .single();

  if (error || !data) {
    return { success: false, error: `Failed to complete escrow operation: ${error?.message ?? 'unknown error'}` };
  }

  const updated = rowToEscrowOperation(data);
  recordWorkflowMetric({
    kind: 'payment',
    operation: updated.kind,
    providerClass: 'stellar',
    outcome: outcome === 'confirmed' ? 'success' : 'failure',
    durationSeconds: Math.max(
      0,
      (Date.now() - new Date(op.created_at).getTime()) / 1000,
    ),
  });
  logEscrowEvent('operation_completed', {
    correlationId: ctx.correlationId ?? updated.correlation_id,
    bookingId: ctx.bookingId ?? updated.booking_id,
    operationId: updated.id,
  }, { kind: updated.kind, status: updated.status, providerReference });
  return { success: true, data: updated };
}

/** Load an escrow operation by id. */
export async function getEscrowOperation(operationId: string): Promise<EscrowOperation | null> {
  const { data } = await supabase
    .from('escrow_operations')
    .select()
    .eq('id', operationId)
    .single();
  return data ? rowToEscrowOperation(data) : null;
}

/** Load an escrow operation by its durable operation key. */
export async function getEscrowOperationByKey(operationKey: string): Promise<EscrowOperation | null> {
  const { data } = await supabase
    .from('escrow_operations')
    .select()
    .eq('operation_key', operationKey)
    .maybeSingle();
  return data ? rowToEscrowOperation(data) : null;
}

/**
 * Guard used by callers before submitting to the provider: returns true only
 * when the operation may safely be (re)submitted.
 */
export function canSubmitEscrowOperation(op: EscrowOperation): boolean {
  if (op.status === 'ambiguous') return false;
  if (op.status === 'confirmed') return false;
  if (op.status === 'failed') return false;
  return op.attempts < MAX_ESCROW_OPERATION_ATTEMPTS;
}

// biome-ignore lint/suspicious/noExplicitAny: raw Supabase row
function rowToEscrowOperation(row: any): EscrowOperation {
  return {
    id:                  row.id,
    operation_key:       row.operation_key,
    booking_id:          row.booking_id,
    payment_id:          row.payment_id ?? null,
    kind:                row.kind as EscrowOperationKind,
    status:              row.status as EscrowOperationStatus,
    request_fingerprint: row.request_fingerprint,
    provider_reference:  row.provider_reference ?? null,
    attempts:            row.attempts ?? 0,
    correlation_id:      row.correlation_id ?? null,
    last_error:          row.last_error ?? null,
    created_at:          row.created_at,
    updated_at:          row.updated_at,
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Produce a stable SHA-256 hex digest of an event payload object.
 * Used to detect duplicate provider callbacks.
 */
export function hashEventPayload(payload: Record<string, unknown>): string {
  const stable = JSON.stringify(payload, Object.keys(payload).sort());
  return createHash('sha256').update(stable).digest('hex');
}

/**
 * Returns true when `from → to` is a permitted transition.
 */
export function isAllowedTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Map an external provider status string to a canonical PaymentStatus.
 * Returns `under_review` for any unknown value.
 */
export function mapProviderStatus(raw: string): PaymentStatus {
  return PROVIDER_STATUS_MAP[raw] ?? 'under_review';
}

/** Keys whose values must never be persisted in the event ledger. */
const REDACTED_KEY_PATTERN = /(secret|token|password|credential|private[_-]?key|api[_-]?key|authorization|signature)/i;

/**
 * Recursively redact credential-like values from an event payload.
 * Returns a new object; the input is never mutated.
 */
export function redactPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactPayload(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = REDACTED_KEY_PATTERN.test(key) ? '[REDACTED]' : redactPayload(val);
    }
    return out;
  }
  return value;
}

/**
 * Derive the current payment status reproducibly from an ordered list of
 * stored events. Events are replayed through the same transition graph used
 * by the live service, so the result is deterministic for a given history.
 *
 * Out-of-order events are sorted by `created_at` (then id) before replay.
 * Disallowed transitions quarantine to `under_review`, matching live behaviour.
 */
export function deriveStatusFromEvents(events: ReadonlyArray<PaymentEvent>): PaymentStatus {
  const ordered = [...events].sort((a, b) => {
    const byTime = a.created_at.localeCompare(b.created_at);
    return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
  });

  let status: PaymentStatus = 'pending';
  for (const event of ordered) {
    if (!event.status) continue;
    if (event.status === status) continue;
    status = isAllowedTransition(status, event.status) ? event.status : 'under_review';
  }
  return status;
}

// ─── Service functions ────────────────────────────────────────────────────────

/**
 * Account-suspension policy for payments (issue #978).
 *
 * Suspension is a *reversible access* control, not a financial action:
 *
 *  - Suspension NEVER mutates an existing payment's status, amount, escrow or
 *    transaction hash. Escrow is never released or refunded by suspension.
 *  - Suspended tenants may not initiate NEW payment intents (guard below).
 *  - Payments already `submitted`/`confirmed` continue to settle normally so
 *    counterparties are not harmed by a moderation action.
 *  - Restoration re-enables new intents only. It does not re-open, re-fund or
 *    otherwise restore access to funds/escrow that policy has already moved
 *    (e.g. refunded or failed payments stay terminal).
 */
export const SUSPENDED_TENANT_PAYMENT_ERROR =
  'Tenant account is suspended; new payments cannot be initiated';

/**
 * Explicit error raised when a payment operation is attempted against a
 * network/contract configuration that does not match the active backend
 * network. Payment operations are refused rather than misdirected.
 */
export class PaymentNetworkMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentNetworkMismatchError';
  }
}

/**
 * Validate the active Stellar network configuration and, when supplied,
 * ensure the requested network matches the configured backend network.
 *
 * @param requestedNetwork - Network the caller intends to operate on.
 * @param escrowId         - Optional escrow contract ID to validate.
 * @returns The validated canonical network identifier.
 * @throws  PaymentNetworkMismatchError when the configuration is invalid or
 *          the requested network does not match the configured network.
 */
export function assertPaymentNetworkConfig(
  requestedNetwork?: string | null,
  escrowId?: string | null,
): string {
  let config: ReturnType<typeof getStellarNetworkConfig>;
  try {
    config = getStellarNetworkConfig();
  } catch (err) {
    throw new PaymentNetworkMismatchError(
      `Stellar network configuration is invalid: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const configuredNetwork = config.network;
  if (requestedNetwork && requestedNetwork !== configuredNetwork) {
    throw new PaymentNetworkMismatchError(
      `Network mismatch: backend is configured for ${configuredNetwork}, ` +
        `but the payment operation requested ${requestedNetwork}`,
    );
  }

  if (escrowId) {
    const validationError = config.validateContractId(escrowId);
    if (validationError) {
      throw new PaymentNetworkMismatchError(
        `Invalid escrow contract ID for network ${configuredNetwork}: ${validationError}`,
      );
    }
  }

  return configuredNetwork;
}

/**
 * Create a new payment intent in `pending` state.
 *
 * @returns The newly created Payment record.
 * @throws  On database error, or when the tenant is suspended.
 */
export async function createPaymentIntent(
  params: CreatePaymentIntentParams,
): Promise<Payment> {
  const {
    bookingId,
    tenantId,
    amountStroops,
    quoteHash,
    escrowId,
    metadata,
    conversion,
    tenantSuspended,
  } = params;

  // ── Network/contract configuration guard ──────────────────────────────────
  // Refuse to create an intent when the configured network is invalid or the
  // requested network / escrow contract does not match the backend network.
  const configuredNetwork = assertPaymentNetworkConfig(params.network, escrowId);

  // ── Suspension guard: block NEW intents only; never touch existing state ──
  if (tenantSuspended) {
    await auditLogger.log({
      actorId: tenantId,
      action: 'payment.failed',
      resourceType: 'payment',
      resourceId: bookingId,
      meta: {
        reason: 'tenant_suspended',
        bookingId,
        correlationId: (metadata?.correlationId as string | undefined) ?? null,
      },
    });
    throw new Error(SUSPENDED_TENANT_PAYMENT_ERROR);
  }

  // ── Validate precision and conversion consistency (integer minor units) ──
  if (amountStroops <= 0n) {
    throw new Error('Payment amount must be a positive integer number of stroops');
  }

  let originalAmountMinor: bigint | null = null;
  let originalCurrency: CurrencyCode | null = null;
  let convertedAmountStroops: bigint | null = null;
  let rateSource: string | null = null;
  let rateTimestamp: string | null = null;
  let roundingMode: string | null = null;

  if (conversion) {
    originalCurrency = conversion.originalCurrency;
    originalAmountMinor = conversion.originalAmountMinor;
    convertedAmountStroops = conversion.convertedAmountStroops;
    rateSource = conversion.rateSource;
    rateTimestamp = conversion.rateTimestamp;
    roundingMode = conversion.roundingMode;

    // Reject values beyond the currency's supported precision.
    assertSupportedPrecision(originalCurrency, originalAmountMinor);

    if (convertedAmountStroops <= 0n) {
      throw new Error('Converted amount must be a positive integer number of stroops');
    }

    // The converted amount must match the amount actually being charged.
    if (compareMinorUnits(convertedAmountStroops, amountStroops) !== 0) {
      throw new Error(
        `Converted amount (${convertedAmountStroops.toString()} stroops) does not match ` +
          `payment amount (${amountStroops.toString()} stroops)`,
      );
    }

    if (!rateSource) {
      throw new Error('Conversion rate source is required');
    }
    if (!rateTimestamp || Number.isNaN(Date.parse(rateTimestamp))) {
      throw new Error('Conversion rate timestamp is required and must be a valid ISO-8601 date');
    }
  }

  const { data, error } = await supabase
    .from('payments')
    .insert({
      booking_id: bookingId,
      tenant_id: tenantId,
      amount_stroops: amountStroops.toString(), // stored as text to avoid JS bigint loss
      currency: 'USDC',
      status: 'pending',
      network: configuredNetwork,
      source_account: params.sourceAccount ?? null,
      escrow_id: escrowId ?? null,
      quote_hash: quoteHash ?? null,
      original_amount_minor: originalAmountMinor?.toString() ?? null,
      original_currency: originalCurrency ?? null,
      converted_amount_stroops: convertedAmountStroops?.toString() ?? null,
      rate_source: rateSource ?? null,
      rate_timestamp: rateTimestamp ?? null,
      rounding_mode: roundingMode ?? null,
      version: 1,
      last_event_hash: null,
      metadata: metadata ?? null,
    })
    .select()
    .single();

  if (error || !data) {
    throw new Error(`Failed to create payment intent: ${error?.message ?? 'unknown error'}`);
  }

  const payment = rowToPayment(data);

  // Append the genesis event so the ledger is complete from creation.
  await appendPaymentEvent({
    paymentId: payment.id,
    eventType: 'intent_created',
    status: 'pending',
    provider: escrowId ? 'trustlesswork' : 'stellar',
    network: configuredNetwork,
    externalRef: escrowId ?? null,
    payload: { bookingId, amountStroops: amountStroops.toString(), quoteHash },
    actorId: tenantId,
  });

  await auditLogger.log({
    actorId: tenantId,
    action: 'payment.submit',
    resourceType: 'payment',
    resourceId: payment.id,
    meta: {
      bookingId,
      amountStroops: amountStroops.toString(),
      correlationId: (metadata?.correlationId as string | undefined) ?? null,
    },
  });

  return payment;
}

/**
 * Record the network and signing account on an existing payment intent.
 * Called before signing so a wrong-network or wrong-account transaction can
 * never be attached to the booking.
 */
export async function bindPaymentNetwork(
  paymentId: string,
  network: string,
  sourceAccount: string,
): Promise<ServiceResponse<Payment>> {
  const payment = await getPaymentStatus(paymentId);
  if (!payment) {
    return { success: false, error: 'Payment not found' };
  }

  // Refuse operations on a network that does not match the backend config.
  try {
    assertPaymentNetworkConfig(network, payment.escrow_id);
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Once a network is bound it must not silently change (account switching /
  // network switching would invalidate the signed transaction).
  if (payment.network && payment.network !== network) {
    return {
      success: false,
      error: `Network mismatch: payment bound to ${payment.network}, got ${network}`,
    };
  }
  if (payment.source_account && payment.source_account !== sourceAccount) {
    return {
      success: false,
      error: `Account mismatch: payment bound to ${payment.source_account}, got ${sourceAccount}`,
    };
  }

  const { data, error } = await supabase
    .from('payments')
    .update({ network, source_account: sourceAccount, updated_at: new Date().toISOString() })
    .eq('id', paymentId)
    .select()
    .single();

  if (error || !data) {
    return { success: false, error: `Failed to bind payment network: ${error?.message ?? 'unknown error'}` };
  }

  return { success: true, data: rowToPayment(data) };
}

/**
 * Record a submitted transaction hash. Idempotent: if a hash is already
 * recorded, the existing hash is returned and no duplicate broadcast is
 * implied. Callers must re-poll the existing hash rather than re-submitting.
 *
 * Suspension policy: recording a hash for an already-created intent is a
 * settlement step, not a new payment, so it is permitted even if the tenant
 * was suspended after the intent was created. Suspension never blocks or
 * reverses settlement of in-flight payments.
 */
export async function recordSubmittedTx(
  paymentId: string,
  txHash: string,
  network: string,
  sourceAccount: string,
): Promise<ServiceResponse<{ payment: Payment; duplicate: boolean }>> {
  const payment = await getPaymentStatus(paymentId);
  if (!payment) {
    return { success: false, error: 'Payment not found' };
  }

  // Refuse to record a transaction submitted on a network that does not match
  // the backend configuration (prevents misdirected settlement records).
  try {
    assertPaymentNetworkConfig(network, payment.escrow_id);
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (payment.network && payment.network !== network) {
    return { success: false, error: `Network mismatch: payment bound to ${payment.network}, got ${network}` };
  }
  if (payment.source_account && payment.source_account !== sourceAccount) {
    return { success: false, error: `Account mismatch: payment bound to ${payment.source_account}, got ${sourceAccount}` };
  }

  // Duplicate submission: a different tx hash already recorded → do not
  // overwrite; surface the existing hash so the caller re-polls it.
  if (payment.stellar_tx_hash && payment.stellar_tx_hash !== txHash) {
    return {
      success: true,
      data: { payment, duplicate: true },
    };
  }

  const result = await transitionPaymentStatus(
    paymentId,
    'submitted',
    { txHash, network, sourceAccount, _source: 'submit' },
    txHash,
  );

  if (!result.success || !result.data) {
    return { success: false, error: result.error ?? 'Failed to record submitted tx' };
  }

  return {
    success: true,
    data: { payment: result.data.payment, duplicate: result.data.replayed },
  };
}

/**
 * Transition a payment to a new status with full idempotency and conflict
 * quarantine.
 *
 * Algorithm:
 *  1. Load current payment with optimistic version.
 *  2. Hash the incoming event payload.
 *  3. If `last_event_hash` matches → replay without side-effects.
 *  4. Verify the transition is allowed; if not → quarantine to `under_review`.
 *  5. Apply the update with version increment; on version conflict retry once.
 *
 * @param paymentId    - UUID of the payment to transition.
 * @param newStatus    - Target status.
 * @param eventPayload - Raw event data (used for duplicate detection).
 * @param txHash       - Optional Stellar transaction hash to record.
 * @param actorId      - Optional actor UUID for audit (omit for system actions).
 * @param evidence     - Verified on-chain evidence. REQUIRED to enter any
 *                       terminal state; ignored for pending transitions.
 *
 * @returns TransitionResult containing updated Payment and replayed flag.
 */
export async function transitionPaymentStatus(
  paymentId: string,
  newStatus: PaymentStatus,
  eventPayload: Record<string, unknown>,
  txHash?: string | null,
  actorId?: string,
  evidence?: VerifiedChainEvidence | null,
): Promise<ServiceResponse<TransitionResult>> {
  const payment = await getPaymentStatus(paymentId);
  if (!payment) {
    return { success: false, error: 'Payment not found' };
  }

  // Refuse transitions that carry a network which does not match the backend
  // configuration, or that reference an invalid escrow contract ID.
  const payloadNetwork =
    typeof eventPayload.network === 'string' ? eventPayload.network : null;
  try {
    assertPaymentNetworkConfig(payloadNetwork ?? payment.network, payment.escrow_id);
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const eventHash = hashEventPayload(eventPayload);
  const providerClass = providerClassFor(eventPayload);

  // ── Idempotency: same event hash → replay without side-effects ────────────
  if (payment.last_event_hash === eventHash) {
    return {
      success: true,
      data: { payment, replayed: true },
    };
  }

  // ── Idempotency: same idempotency key already in the ledger ───────────────
  const idempotencyKey =
    typeof eventPayload.idempotency_key === 'string'
      ? eventPayload.idempotency_key
      : eventHash;
  const { data: existingEvent } = await supabase
    .from('payment_events')
    .select('id')
    .eq('payment_id', paymentId)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();
  if (existingEvent) {
    return {
      success: true,
      data: { payment, replayed: true },
    };
  }

  // ── Validate transition ────────────────────────────────────────────────────
  let targetStatus: PaymentStatus = newStatus;
  let quarantineReason: string | undefined;

  if (!isAllowedTransition(payment.status, newStatus)) {
    // Unknown or regressive transition → quarantine
    targetStatus = 'under_review';
    quarantineReason = `Disallowed transition: ${payment.status} → ${newStatus}`;
  }

  // ── Terminal states require verified on-chain evidence ────────────────────
  // Off-chain actors (provider callbacks, sync, UI) cannot mark funds
  // released/refunded without verifiable external settlement.
  if (isTerminalStatus(newStatus)) {
    if (!evidence) {
      targetStatus = 'under_review';
      quarantineReason =
        `Terminal transition ${payment.status} → ${newStatus} rejected: ` +
        'missing verified on-chain evidence';
    } else {
      const evidenceError = validateChainEvidence(payment, evidence);
      if (evidenceError) {
        targetStatus = 'under_review';
        quarantineReason = `Terminal transition ${payment.status} → ${newStatus} rejected: ${evidenceError}`;
      } else if (evidence.status !== newStatus) {
        // On-chain and provider state disagree — surface, do not resolve.
        targetStatus = 'under_review';
        quarantineReason =
          `On-chain/provider disagreement: chain reports ${evidence.status}, ` +
          `provider requested ${newStatus}`;
      }
    }
  }

  // ── Persist with optimistic concurrency ───────────────────────────────────
  const updatePayload: Record<string, unknown> = {
    status: targetStatus,
    version: payment.version + 1,
    last_event_hash: eventHash,
    updated_at: new Date().toISOString(),
  };
  if (txHash !== undefined) updatePayload.stellar_tx_hash = txHash;
  if (evidence && isTerminalStatus(targetStatus)) {
    updatePayload.settlement_ledger = evidence.ledger;
    updatePayload.completed_at = new Date().toISOString();
  }
  if (quarantineReason) {
    // Store quarantine reason in metadata for manual review
    updatePayload.metadata = {
      ...(payment.metadata ?? {}),
      quarantine_reason: quarantineReason,
      quarantined_at: new Date().toISOString(),
    };
  }
  if (evidence && isTerminalStatus(targetStatus)) {
    // Record the verified settlement evidence alongside the terminal state.
    updatePayload.metadata = {
      ...((updatePayload.metadata as Record<string, unknown> | undefined) ??
        payment.metadata ??
        {}),
      chain_evidence: {
        tx_hash: evidence.txHash,
        ledger: evidence.ledger,
        booking_id: evidence.bookingId,
        escrow_id: evidence.escrowId,
        amount_stroops: evidence.amountStroops.toString(),
        status: evidence.status,
        verified_at: new Date().toISOString(),
      },
    };
  }

  const stopTimer = paymentWorkflowDurationSeconds.startTimer({
    operation: 'transition',
  });

  // ── Transaction-safe terminal transition ──────────────────────────────────
  // Terminal states are guarded so a replay can never apply a terminal
  // transition twice, even under concurrent workers. The conditional update
  // only matches when the row is still at the version we read AND (for
  // terminal targets) not already in that terminal state.
  let query = supabase
    .from('payments')
    .update(updatePayload)
    .eq('id', paymentId)
    .eq('version', payment.version); // optimistic concurrency guard
  if (isTerminalStatus(targetStatus)) {
    query = query.neq('status', targetStatus);
  }
  const { data, error } = await query.select().single();

  stopTimer();

  if (error || !data) {
    // Version conflict or terminal-state guard tripped — another process
    // transitioned first. Re-read: if the payment already reached the same
    // terminal state, treat as an idempotent replay rather than an error.
    const current = await getPaymentStatus(paymentId);
    if (current && isTerminalStatus(targetStatus) && current.status === targetStatus) {
      return { success: true, data: { payment: current, replayed: true } };
    }
    return {
      success: false,
      error: `Concurrent payment transition conflict for ${paymentId}: ${error?.message ?? 'version mismatch'}`,
    };
  }

  const updated = rowToPayment(data);

  // ── Append immutable ledger event (history is never overwritten) ──────────
  const eventType: PaymentEventType =
    targetStatus === 'under_review' ? 'under_review' : (targetStatus as PaymentEventType);
  await appendPaymentEvent({
    paymentId,
    eventType,
    status: targetStatus,
    idempotencyKey,
    correlationId:
      typeof eventPayload.correlation_id === 'string' ? eventPayload.correlation_id : undefined,
    provider: typeof eventPayload.provider === 'string' ? eventPayload.provider : null,
    network: typeof eventPayload.network === 'string' ? eventPayload.network : null,
    externalRef: txHash ?? null,
    payload: eventPayload,
    actorId,
  });

  // ── Audit ─────────────────────────────────────────────────────────────────
  const auditAction =
    targetStatus === 'confirmed'  ? ('payment.confirmed' as const) :
    targetStatus === 'failed'     ? ('payment.failed'    as const) :
    targetStatus === 'refunded'   ? ('payment.failed'    as const) :
    ('payment.submit' as const);

  await auditLogger.log({
    actorId,
    action: auditAction,
    resourceType: 'payment',
    resourceId: paymentId,
    meta: {
      fromStatus: payment.status,
      toStatus: targetStatus,
      txHash,
      quarantineReason,
      evidenceTxHash: evidence?.txHash,
    },
  });

  // Alert on quarantine (redact payload — may contain signed XDR / secrets)
  if (targetStatus === 'under_review') {
    console.error(
      `[Payment] QUARANTINE paymentId=${paymentId} reason="${quarantineReason}" payload=%j`,
      redactForLog(eventPayload),
    );
  }

  return {
    success: true,
    data: { payment: updated, replayed: false },
  };
}

/**
 * @deprecated Use transitionPaymentStatus() instead.
 *
 * Retained for backward-compatibility with stellar.service.ts callers that
 * have not yet been migrated to the new API.
 */
export async function updatePaymentStatus(
  paymentId: string,
  txHash: string | null,
  status: PaymentStatus,
  evidence?: VerifiedChainEvidence | null,
): Promise<Payment> {
  const result = await transitionPaymentStatus(
    paymentId,
    status,
    { txHash, status, _source: 'stellar_confirmation' },
    txHash,
    undefined,
    evidence,
  );

  if (!result.success || !result.data) {
    throw new Error(result.error ?? 'Failed to update payment status');
  }

  return result.data.payment;
}

/**
 * Get a payment record by ID. Returns null if not found.
 */
export async function getPaymentStatus(paymentId: string): Promise<Payment | null> {
  const { data } = await supabase
    .from('payments')
    .select()
    .eq('id', paymentId)
    .single();
  return data ? rowToPayment(data) : null;
}

/**
 * Get a payment record by booking ID. Returns null if not found.
 */
export async function getPaymentByBookingId(bookingId: string): Promise<Payment | null> {
  const { data } = await supabase
    .from('payments')
    .select()
    .eq('booking_id', bookingId)
    .single();
  return data ? rowToPayment(data) : null;
}

/**
 * Return verified ledger totals for a payment, derived from the immutable
 * event ledger and verified settlement evidence. Receipt generation must use
 * these totals rather than mutable payment fields so receipts always match
 * the ledger.
 */
export async function getVerifiedLedgerTotals(
  paymentId: string,
): Promise<ServiceResponse<VerifiedLedgerTotals>> {
  const payment = await getPaymentStatus(paymentId);
  if (!payment) {
    return { success: false, error: 'Payment not found' };
  }

  const { data: events } = await supabase
    .from('payment_events')
    .select()
    .eq('payment_id', paymentId)
    .order('created_at', { ascending: true });

  const ledgerEvents: PaymentEvent[] = (events ?? []).map(rowToPaymentEvent);

  // Captured amount is only counted once a verified terminal settlement exists.
  const chainEvidence = (payment.metadata?.chain_evidence ?? null) as
    | { tx_hash?: string; ledger?: number; amount_stroops?: string; status?: string }
    | null;

  const settled = isTerminalStatus(payment.status) && chainEvidence != null;
  const capturedStroops = settled
    ? BigInt(chainEvidence?.amount_stroops ?? payment.amount_stroops.toString())
    : 0n;

  // Verified refunds: sum of completed refund records for this payment.
  const { data: refunds } = await supabase
    .from('payment_refunds')
    .select()
    .eq('payment_id', paymentId)
    .eq('status', 'completed');

  const refundedStroops = (refunds ?? []).reduce(
    (sum: bigint, row: { final_amount_stroops?: string | null }) =>
      sum + BigInt(row.final_amount_stroops ?? '0'),
    0n,
  );

  const netStroops = capturedStroops > refundedStroops ? capturedStroops - refundedStroops : 0n;

  return {
    success: true,
    data: {
      paymentId: payment.id,
      bookingId: payment.booking_id,
      currency: payment.currency,
      capturedStroops,
      refundedStroops,
      netStroops,
      settled,
      terminalStatus: isTerminalStatus(payment.status) ? payment.status : null,
      txHash: chainEvidence?.tx_hash ?? payment.stellar_tx_hash ?? null,
      ledger: chainEvidence?.ledger ?? payment.settlement_ledger ?? null,
      completedAt: payment.completed_at ?? null,
    },
  };
}

/**
 * Returns true when a payment is eligible for receipt generation: it must be
 * in a verified terminal state backed by settlement evidence.
 */
export async function isReceiptEligible(paymentId: string): Promise<boolean> {
  const totals = await getVerifiedLedgerTotals(paymentId);
  if (!totals.success || !totals.data) return false;
  return totals.data.settled && totals.data.capturedStroops > 0n;
}

/**
 * Compute the remaining refundable balance for a payment, in stroops.
 * Refunds can never exceed captured funds minus already-verified refunds.
 */
export async function getRemainingRefundableStroops(
  paymentId: string,
): Promise<ServiceResponse<{ remainingStroops: bigint; capturedStroops: bigint; refundedStroops: bigint }>> {
  const totals = await getVerifiedLedgerTotals(paymentId);
  if (!totals.success || !totals.data) {
    return { success: false, error: totals.error ?? 'Payment not found' };
  }
  const { capturedStroops, refundedStroops } = totals.data;
  const remainingStroops = capturedStroops > refundedStroops ? capturedStroops - refundedStroops : 0n;
  return { success: true, data: { remainingStroops, capturedStroops, refundedStroops } };
}

/**
 * Create a refund request record linked to the payment and booking policy
 * version. The refund amount is validated against the remaining refundable
 * balance so repeated requests can never exceed captured funds.
 *
 * A policy decision alone never marks the refund completed — status starts at
 * `requested` and only verified provider state may advance it to `completed`.
 */
export async function createRefundRequest(params: {
  paymentId: string;
  requestedAmountStroops: bigint;
  calculatedAmountStroops?: bigint | null;
  policyVersion?: string | null;
  idempotencyKey?: string;
}): Promise<ServiceResponse<RefundRecord>> {
  const payment = await getPaymentStatus(params.paymentId);
  if (!payment) {
    return { success: false, error: 'Payment not found' };
  }
  if (params.requestedAmountStroops <= 0n) {
    return { success: false, error: 'Refund amount must be positive' };
  }

  const idempotencyKey =
    params.idempotencyKey ?? `refund:${params.paymentId}:${params.requestedAmountStroops.toString()}`;

  // Idempotent replay: same key returns the existing refund record.
  const { data: existing } = await supabase
    .from('payment_refunds')
    .select()
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();
  if (existing) {
    return { success: true, data: rowToRefundRecord(existing) };
  }

  const remaining = await getRemainingRefundableStroops(params.paymentId);
  if (!remaining.success || !remaining.data) {
    return { success: false, error: remaining.error ?? 'Unable to compute refundable balance' };
  }
  if (params.requestedAmountStroops > remaining.data.remainingStroops) {
    return {
      success: false,
      error:
        `Refund amount ${params.requestedAmountStroops.toString()} exceeds remaining ` +
        `refundable balance ${remaining.data.remainingStroops.toString()}`,
    };
  }

  const { data, error } = await supabase
    .from('payment_refunds')
    .insert({
      payment_id: params.paymentId,
      booking_id: payment.booking_id,
      requested_amount_stroops: params.requestedAmountStroops.toString(),
      calculated_amount_stroops: params.calculatedAmountStroops?.toString() ?? null,
      final_amount_stroops: null,
      policy_version: params.policyVersion ?? null,
      provider_tx_ref: null,
      status: 'requested',
      idempotency_key: idempotencyKey,
      last_error: null,
    })
    .select()
    .single();

  if (error || !data) {
    return { success: false, error: `Failed to create refund request: ${error?.message ?? 'unknown error'}` };
  }

  return { success: true, data: rowToRefundRecord(data) };
}

/**
 * Update a refund record from verified provider state. Only verified provider
 * outcomes may move a refund to `completed` or `partial`; failures remain
 * actionable for operations.
 */
export async function updateRefundFromProvider(params: {
  refundId: string;
  status: RefundStatus;
  finalAmountStroops?: bigint | null;
  providerTxRef?: string | null;
  lastError?: string | null;
}): Promise<ServiceResponse<RefundRecord>> {
  const { data: existing } = await supabase
    .from('payment_refunds')
    .select()
    .single()
    .eq('id', params.refundId);
  if (!existing) {
    return { success: false, error: 'Refund record not found' };
  }

  const update: Record<string, unknown> = {
    status: params.status,
    updated_at: new Date().toISOString(),
  };
  if (params.finalAmountStroops !== undefined) {
    update.final_amount_stroops = params.finalAmountStroops?.toString() ?? null;
  }
  if (params.providerTxRef !== undefined) {
    update.provider_tx_ref = params.providerTxRef;
  }
  if (params.lastError !== undefined) {
    update.last_error = params.lastError;
  }

  const { data, error } = await supabase
    .from('payment_refunds')
    .update(update)
    .eq('id', params.refundId)
    .select()
    .single();

  if (error || !data) {
    return { success: false, error: `Failed to update refund: ${error?.message ?? 'unknown error'}` };
  }

  const record = rowToRefundRecord(data);

  // When a refund completes, reflect the verified refunded total on the
  // payment record so ledger totals stay consistent.
  if (record.status === 'completed' && record.final_amount_stroops != null) {
    const payment = await getPaymentStatus(record.payment_id);
    if (payment) {
      await supabase
        .from('payments')
        .update({
          refunded_amount_stroops: (
            payment.refunded_amount_stroops + record.final_amount_stroops
          ).toString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', payment.id);
    }
  }

  return { success: true, data: record };
}

/**
 * Reconcile a payment against an externally reported amount.
 *
 * Comparison is performed exclusively on integer minor units (USDC stroops)
 * via compareMinorUnits() — binary floating-point values are never used, so
 * rounding can never silently change the amount transferred.
 *
 * Suspension policy: reconciliation is read-only and always permitted; it
 * never releases escrow or restores funds on behalf of a suspended tenant.
 *
 * @param paymentId       - UUID of the payment to reconcile.
 * @param reportedStroops - Amount reported by the provider/ledger, in stroops.
 * @returns Whether the amounts match, plus the canonical payment record.
 */
export async function reconcilePaymentAmount(
  paymentId: string,
  reportedStroops: bigint,
): Promise<ServiceResponse<{ payment: Payment; matches: boolean }>> {
  const payment = await getPaymentStatus(paymentId);
  if (!payment) {
    return { success: false, error: 'Payment not found' };
  }

  if (reportedStroops < 0n) {
    return { success: false, error: 'Reported amount must not be negative' };
  }

  const matches = compareMinorUnits(payment.amount_stroops, reportedStroops) === 0;

  if (!matches) {
    await auditLogger.log({
      actorId: payment.tenant_id,
      action: 'payment.failed',
      resourceType: 'payment',
      resourceId: paymentId,
      meta: {
        reason: 'amount_mismatch',
        expectedStroops: payment.amount_stroops.toString(),
        reportedStroops: reportedStroops.toString(),
      },
    });
  }

  return { success: true, data: { payment, matches } };
}

/**
 * Convert a USDC decimal string to integer stroops using decimal-safe helpers.
 * Exposed here so callers do not reach for floating-point arithmetic.
 */
export function toStroops(usdcAmount: string): bigint {
  return amountUsdcToStroops(usdcAmount);
}

/**
 * Describe the payment-side effects of suspending or restoring a user, so the
 * admin UI can explain consequences before applying a moderation action.
 *
 * This is a pure, read-only helper: it never mutates payments or escrow.
 */
export function describeSuspensionPaymentEffects(): {
  onSuspend: string[];
  onRestore: string[];
} {
  return {
    onSuspend: [
      'New payment intents are blocked for the suspended tenant.',
      'Existing payments keep their current status; escrow is not released or refunded.',
      'In-flight submitted/confirmed payments continue to settle normally.',
    ],
    onRestore: [
      'New payment intents are permitted again.',
      'Previously refunded or failed payments remain terminal; funds are not restored.',
      'Escrow state is unchanged by restoration.',
    ],
  };
}

// ─── Row mapping ──────────────────────────────────────────────────────────────

/**
 * Map a raw Supabase row to a typed Payment, handling BigInt conversion.
 */
/**
 * Map a raw Supabase row from `payment_events` to a typed PaymentEvent.
 */
// biome-ignore lint/suspicious/noExplicitAny: raw Supabase row
function rowToPaymentEvent(row: any): PaymentEvent {
  return {
    id:              row.id,
    payment_id:      row.payment_id,
    booking_id:      row.booking_id,
    quote_hash:      row.quote_hash ?? null,
    provider:        row.provider ?? null,
    network:         row.network ?? null,
    amount_stroops:  BigInt(row.amount_stroops ?? 0),
    currency:        row.currency ?? 'USDC',
    event_type:      row.event_type as PaymentEventType,
    status:          (row.status as PaymentStatus | null) ?? null,
    idempotency_key: row.idempotency_key,
    correlation_id:  row.correlation_id,
    external_ref:    row.external_ref ?? null,
    event_hash:      row.event_hash,
    payload:         row.payload ?? {},
    created_at:      row.created_at,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: raw Supabase row
function rowToRefundRecord(row: any): RefundRecord {
  return {
    id:                          row.id,
    payment_id:                  row.payment_id,
    booking_id:                  row.booking_id,
    requested_amount_stroops:    BigInt(row.requested_amount_stroops ?? 0),
    calculated_amount_stroops:
      row.calculated_amount_stroops != null ? BigInt(row.calculated_amount_stroops) : null,
    final_amount_stroops:
      row.final_amount_stroops != null ? BigInt(row.final_amount_stroops) : null,
    policy_version:              row.policy_version ?? null,
    provider_tx_ref:             row.provider_tx_ref ?? null,
    status:                      row.status as RefundStatus,
    idempotency_key:             row.idempotency_key,
    last_error:                  row.last_error ?? null,
    created_at:                  row.created_at,
    updated_at:                  row.updated_at,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: raw Supabase row
function rowToPayment(row: any): Payment {
  return {
    id:               row.id,
    booking_id:       row.booking_id,
    tenant_id:        row.tenant_id,
    amount_stroops:   BigInt(row.amount_stroops ?? row.amount_usdc ?? 0),
    currency:         row.currency ?? 'USDC',
    stellar_tx_hash:  row.stellar_tx_hash ?? null,
    network:          row.network ?? null,
    source_account:   row.source_account ?? null,
    escrow_id:        row.escrow_id ?? null,
    quote_hash:       row.quote_hash ?? null,
    original_amount_minor:
      row.original_amount_minor != null ? BigInt(row.original_amount_minor) : null,
    original_currency: (row.original_currency ?? null) as CurrencyCode | null,
    converted_amount_stroops:
      row.converted_amount_stroops != null ? BigInt(row.converted_amount_stroops) : null,
    rate_source:      row.rate_source ?? null,
    rate_timestamp:   row.rate_timestamp ?? null,
    rounding_mode:    row.rounding_mode ?? null,
    status:           row.status as PaymentStatus,
    version:          row.version ?? 1,
    last_event_hash:  row.last_event_hash ?? null,
    settlement_ledger: row.settlement_ledger ?? null,
    completed_at:     row.completed_at ?? null,
    refunded_amount_stroops: BigInt(row.refunded_amount_stroops ?? 0),
    created_at:       row.created_at,
    updated_at:       row.updated_at,
    metadata:         row.metadata ?? null,
  };
}
