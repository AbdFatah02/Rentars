/**
 * Dispute decision recording (#1175).
 *
 * A dispute has two separate facts that must never be conflated:
 *
 *   1. The DECISION: which administrator reviewed the case, what they decided,
 *      their reasoning, and which evidence they relied on. Recording a decision
 *      does not move any money.
 *   2. The SETTLEMENT: the external refund or release that actually changes
 *      funds. A settlement is only marked `settled` once the payment layer has
 *      verified it. Until then the settlement stays `pending` (or `failed`).
 *
 * Policy rules live in pure functions so they can be tested without a database.
 * Persistence goes through the `dispute_decisions` and `dispute_status_history`
 * tables. Evidence content is never copied into decision rows; only opaque
 * references are stored.
 */

import { supabase } from '@/config/supabase.js';
import { auditLogger } from '@/services/auditLogger.service.js';

export const DISPUTE_DECISIONS = ['refund_tenant', 'release_to_host'] as const;
export type DisputeDecision = (typeof DISPUTE_DECISIONS)[number];

export const DISPUTE_SETTLEMENT_STATUSES = [
  'pending',
  'in_progress',
  'settled',
  'failed',
  'not_applicable',
] as const;
export type DisputeSettlementStatus = (typeof DISPUTE_SETTLEMENT_STATUSES)[number];

/** Roles allowed to record a dispute decision or read dispute evidence. */
const DISPUTE_REVIEWER_ROLES: readonly string[] = ['admin', 'moderator'];

export type DisputeDecisionErrorCode =
  | 'FORBIDDEN'
  | 'INVALID_DECISION'
  | 'UNSUPPORTED_OUTCOME'
  | 'CONFLICTING_REVIEWER'
  | 'NOT_FOUND'
  | 'DB_ERROR';

export class DisputeDecisionError extends Error {
  readonly code: DisputeDecisionErrorCode;
  readonly statusCode: number;

  constructor(code: DisputeDecisionErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = 'DisputeDecisionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface DisputeReviewer {
  id: string;
  role?: string | null;
}

export interface DisputeDecisionRecord {
  id?: string;
  booking_id: string;
  reviewer_id: string;
  reviewer_role: string | null;
  decision: DisputeDecision;
  reasoning: string | null;
  evidence_refs: string[];
  settlement_status: DisputeSettlementStatus;
  settlement_reference?: string | null;
  settlement_error?: string | null;
  settled_at?: string | null;
  updated_at?: string;
}

/** Only administrators and moderators may decide a dispute. */
export function canDecideDispute(role?: string | null): boolean {
  return !!role && DISPUTE_REVIEWER_ROLES.includes(role);
}

/**
 * Maps the admin-facing outcome onto a decision. `split` is not a supported
 * decision: a partial settlement needs its own financial flow and must not be
 * approximated by a whole-amount refund or release.
 */
export function outcomeToDecision(outcome: string): DisputeDecision {
  if (outcome === 'refund_tenant' || outcome === 'release_to_host') {
    return outcome;
  }
  if (outcome === 'split') {
    throw new DisputeDecisionError(
      'UNSUPPORTED_OUTCOME',
      422,
      'Split outcomes are not supported; record refund_tenant or release_to_host',
    );
  }
  throw new DisputeDecisionError('INVALID_DECISION', 422, 'Unknown dispute outcome');
}

/** Booking status that the decision moves the booking into. */
export function decisionToBookingStatus(decision: DisputeDecision): 'Completed' | 'Cancelled' {
  return decision === 'release_to_host' ? 'Completed' : 'Cancelled';
}

/**
 * A decision already recorded by a different reviewer must not be overwritten
 * silently. The same reviewer may revise their own decision.
 */
export function hasConflictingReviewer(
  existing: { reviewer_id: string } | null | undefined,
  actorId: string,
): boolean {
  return !!existing && existing.reviewer_id !== actorId;
}

/**
 * A freshly recorded decision never implies financial settlement. Settlement
 * starts `pending` and is only advanced by `applySettlementResult`.
 */
export function initialSettlementStatus(): DisputeSettlementStatus {
  return 'pending';
}

/**
 * Applies the verified result of the external refund/release. Only a verified
 * success yields `settled`; any failure is recorded as `failed` with its error
 * so the party-facing summary can say the payment is under review.
 */
export function applySettlementResult(
  result: { ok: true; reference?: string } | { ok: false; error: string },
  now: string,
): Pick<DisputeDecisionRecord, 'settlement_status' | 'settlement_reference' | 'settlement_error' | 'settled_at'> {
  if (result.ok) {
    return {
      settlement_status: 'settled',
      settlement_reference: result.reference ?? null,
      settlement_error: null,
      settled_at: now,
    };
  }
  return {
    settlement_status: 'failed',
    settlement_reference: null,
    settlement_error: result.error,
    settled_at: null,
  };
}

/**
 * Party-facing outcome text. It names the outcome and the verified payment
 * state only, never the reviewer, reasoning, or evidence references.
 */
export function buildPartyOutcomeSummary(
  decision: DisputeDecision,
  settlement: DisputeSettlementStatus,
): string {
  const outcome =
    decision === 'refund_tenant'
      ? 'The dispute was resolved in favor of the tenant.'
      : 'The dispute was resolved in favor of the host.';

  switch (settlement) {
    case 'settled':
      return `${outcome} The related payment has been settled.`;
    case 'failed':
      return `${outcome} The related payment could not be completed and is under review.`;
    case 'not_applicable':
      return outcome;
    default:
      return `${outcome} The related payment is still being processed.`;
  }
}

/** Records a decision for a booking. Settlement starts as `pending`. */
export async function recordDisputeDecision(
  bookingId: string,
  reviewer: DisputeReviewer,
  input: { decision: DisputeDecision; reasoning?: string | null; evidenceRefs?: string[] },
): Promise<DisputeDecisionRecord> {
  if (!canDecideDispute(reviewer.role)) {
    await auditDecision(bookingId, reviewer, false, 'FORBIDDEN', {});
    throw new DisputeDecisionError('FORBIDDEN', 403, 'Only admins or moderators may decide a dispute');
  }

  const { data: existing, error: loadError } = await supabase
    .from('dispute_decisions')
    .select('id, reviewer_id')
    .eq('booking_id', bookingId)
    .maybeSingle();
  if (loadError) {
    throw new DisputeDecisionError('DB_ERROR', 500, loadError.message);
  }

  if (hasConflictingReviewer(existing as { reviewer_id: string } | null, reviewer.id)) {
    await auditDecision(bookingId, reviewer, false, 'CONFLICTING_REVIEWER', {});
    throw new DisputeDecisionError(
      'CONFLICTING_REVIEWER',
      409,
      'A decision for this dispute was already recorded by another reviewer',
    );
  }

  const row = {
    booking_id: bookingId,
    reviewer_id: reviewer.id,
    reviewer_role: reviewer.role ?? null,
    decision: input.decision,
    reasoning: input.reasoning ?? null,
    evidence_refs: input.evidenceRefs ?? [],
    settlement_status: initialSettlementStatus(),
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('dispute_decisions')
    .upsert(row, { onConflict: 'booking_id' })
    .select()
    .single();
  if (error) {
    throw new DisputeDecisionError('DB_ERROR', 500, error.message);
  }

  await auditDecision(bookingId, reviewer, true, undefined, {
    decision: input.decision,
    evidence_count: row.evidence_refs.length,
  });
  return data as DisputeDecisionRecord;
}

/** Reads the decision for a booking, or null when none has been recorded. */
export async function getDisputeDecision(bookingId: string): Promise<DisputeDecisionRecord | null> {
  const { data, error } = await supabase
    .from('dispute_decisions')
    .select('*')
    .eq('booking_id', bookingId)
    .maybeSingle();
  if (error) {
    throw new DisputeDecisionError('DB_ERROR', 500, error.message);
  }
  return (data as DisputeDecisionRecord | null) ?? null;
}

/**
 * Stores the verified result of the refund/release. Called only by the payment
 * layer after it has confirmed the money movement (or its failure).
 */
export async function recordSettlementResult(
  bookingId: string,
  result: { ok: true; reference?: string } | { ok: false; error: string },
): Promise<DisputeDecisionRecord> {
  const patch = applySettlementResult(result, new Date().toISOString());
  const { data, error } = await supabase
    .from('dispute_decisions')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('booking_id', bookingId)
    .select()
    .maybeSingle();
  if (error) {
    throw new DisputeDecisionError('DB_ERROR', 500, error.message);
  }
  if (!data) {
    throw new DisputeDecisionError('NOT_FOUND', 404, 'No dispute decision recorded for this booking');
  }
  return data as DisputeDecisionRecord;
}

async function auditDecision(
  bookingId: string,
  reviewer: DisputeReviewer,
  success: boolean,
  error: string | undefined,
  meta: Record<string, unknown>,
): Promise<void> {
  await auditLogger.log({
    actorId: reviewer.id,
    action: 'dispute.decision_recorded',
    resourceType: 'booking',
    resourceId: bookingId,
    success,
    error,
    meta: { actor_role: reviewer.role ?? null, ...meta },
  });
}
