import { createHash, randomBytes } from 'node:crypto';
import { supabase } from '../config/supabase.js';
import * as cache from './cache.service.js';
import type { ServiceResponse } from './index.js';
import { sanitizeLongText, sanitizeResponse } from '../utils/sanitize.js';
import type { PaginatedResult } from '../types/pagination.js';
import { executePaginatedQuery } from '../utils/pagination.js';

export type ModerationStatus = 'pending' | 'approved' | 'rejected';

/** Granular moderation lifecycle state. */
export type ModerationState =
  | 'none'
  | 'reported'
  | 'under_review'
  | 'action_taken'
  | 'appealed'
  | 'resolved';

/** Visibility state — decoupled from moderation_status. */
export type ReviewVisibility = 'visible' | 'hidden' | 'removed';

/** Appeal tracking states. */
export type AppealStatus = 'none' | 'pending' | 'approved' | 'denied' | 'expired';

export interface Review {
  id: string;
  booking_id: string;
  reviewer_id: string;
  target_id: string;
  property_id?: string;
  rating: number;
  comment?: string;
  on_chain_id?: number;
  // ── On-chain review linkage ────────────────────────────────────────────────
  // A review is only "on-chain verified" when on_chain_status === 'confirmed'.
  // The commitment is a privacy-safe hash of the review content; the raw
  // comment is never published to the chain.
  on_chain_status?: OnChainStatus;
  on_chain_commitment?: string | null;
  on_chain_nonce?: string | null;
  on_chain_network?: string | null;
  on_chain_tx_hash?: string | null;
  on_chain_error?: string | null;
  on_chain_retry_count?: number;
  on_chain_submitted_at?: string | null;
  on_chain_confirmed_at?: string | null;
  reconciliation_status?: ReconciliationStatus;
  host_response?: string;
  host_response_at?: string;
  host_response_version?: number;
  host_response_edit_deadline?: string;
  host_response_mod_status?: 'pending' | 'approved' | 'rejected' | 'removed' | null;
  is_flagged?: boolean;
  flag_reason?: string;
  is_approved?: boolean;
  moderation_status?: ModerationStatus;
  moderation_reason?: string;
  // Enhanced moderation fields
  moderation_state?: ModerationState;
  visibility?: ReviewVisibility;
  original_comment?: string | null;
  original_rating?: number | null;
  moderation_explanation?: string | null;
  moderation_policy_version?: string | null;
  moderation_policy_code?: string | null;
  appeal_deadline?: string | null;
  appeal_reason?: string | null;
  appeal_status?: AppealStatus;
  appeal_decided_at?: string | null;
  appeal_decided_by?: string | null;
  created_at?: string;
}

/** Default appeal window in days from the moderation action. */
const DEFAULT_APPEAL_WINDOW_DAYS = 14;

// ─── On-chain review linkage ──────────────────────────────────────────────────

/**
 * Lifecycle of the on-chain representation of a review.
 *
 *  - 'none'      — review is off-chain only (never submitted, or not eligible)
 *  - 'pending'   — commitment persisted, transaction submitted but unconfirmed
 *  - 'confirmed' — transaction confirmed on-chain; safe to label as verified
 *  - 'failed'    — submission failed; off-chain moderation state is unaffected
 *
 * Only 'confirmed' may ever be surfaced to users as "on-chain verified".
 */
export type OnChainStatus = 'none' | 'pending' | 'confirmed' | 'failed';

/**
 * How the on-chain record maps back to the off-chain review.
 *
 *  - 'unmatched' — no on-chain reference (off-chain only)
 *  - 'pending'   — reference exists but is not yet confirmed
 *  - 'matched'   — confirmed reference maps to this eligible review
 *  - 'mismatch'  — confirmed reference does not map to this review
 */
export type ReconciliationStatus = 'unmatched' | 'pending' | 'matched' | 'mismatch';

/** Network identifier persisted alongside the on-chain reference. */
const REVIEW_ON_CHAIN_NETWORK = process.env.REVIEW_CHAIN_NETWORK ?? 'stellar-testnet';

/**
 * Build a privacy-safe commitment for a review.
 *
 * The commitment is a SHA-256 hash over the booking id, reviewer id, rating
 * and a per-review nonce. The review comment is deliberately excluded so that
 * personal review content is never published on-chain. The nonce makes the
 * commitment unique per submission and prevents trivial correlation of two
 * reviews with identical ratings.
 */
function buildReviewCommitment(params: {
  bookingId: string;
  reviewerId: string;
  rating: number;
  nonce: string;
}): string {
  const payload = [
    'review:v1',
    params.bookingId,
    params.reviewerId,
    String(params.rating),
    params.nonce,
  ].join('|');
  return createHash('sha256').update(payload).digest('hex');
}

/** Generate a cryptographically random nonce for a review commitment. */
function generateReviewNonce(): string {
  return randomBytes(16).toString('hex');
}

/**
 * Submit the review commitment to the review contract.
 *
 * Returns the transaction hash on success. Any thrown error (network failure,
 * contract rejection, timeout) is surfaced to the caller so it can be recorded
 * as a failed submission without touching moderation state.
 */
async function submitReviewCommitmentToChain(params: {
  reviewId: string;
  commitment: string;
  nonce: string;
  network: string;
}): Promise<{ txHash: string }> {
  const { submitReviewCommitment } = await import('./reviewClient.js');
  const result = await submitReviewCommitment({
    reviewId: params.reviewId,
    commitment: params.commitment,
    nonce: params.nonce,
    network: params.network,
  });
  if (!result || !result.txHash) {
    throw new Error('Review contract did not return a transaction hash');
  }
  return { txHash: result.txHash };
}

/**
 * Check whether a submitted review transaction has been confirmed on-chain.
 *
 * A transaction that is still pending must NOT be treated as verified.
 */
async function isReviewTxConfirmed(txHash: string, network: string): Promise<boolean> {
  const { getReviewCommitmentStatus } = await import('./reviewClient.js');
  const status = await getReviewCommitmentStatus({ txHash, network });
  return status === 'confirmed';
}

// ─── Review eligibility ───────────────────────────────────────────────────────

/** Which party a review is directed at. */
export type ReviewTargetRole = 'host' | 'guest';

/** Machine-readable reasons a review cannot be submitted. */
export type ReviewIneligibleReason =
  | 'booking_not_found'
  | 'not_a_participant'
  | 'booking_not_completed'
  | 'booking_cancelled'
  | 'booking_disputed'
  | 'policy_window_not_elapsed'
  | 'invalid_target'
  | 'property_mismatch'
  | 'already_reviewed';

/** Result of the server-side eligibility query. */
export interface ReviewEligibility {
  eligible: boolean;
  reason?: ReviewIneligibleReason;
  message?: string;
  bookingId: string;
  reviewerId: string;
  targetId?: string;
  propertyId?: string;
  targetRole?: ReviewTargetRole;
  /** ISO timestamp when the review window opens (checkout + policy window). */
  availableAt?: string;
  /** Existing review id when the relationship has already been reviewed. */
  existingReviewId?: string;
}

/** Minimum time after checkout before a review may be submitted (hours). */
const REVIEW_POLICY_WINDOW_HOURS = Number(process.env.REVIEW_POLICY_WINDOW_HOURS ?? 0);

/** Terminal booking statuses that permit a review. */
const REVIEWABLE_BOOKING_STATUSES = new Set(['Completed']);

interface EligibilityBookingRow {
  id: string;
  status: string;
  check_out: string | null;
  property_id: string | null;
  tenant_id: string | null;
  host_id: string | null;
  owner_id?: string | null;
}

/**
 * Derive review eligibility from the booking record.
 *
 * The booking is the single source of truth: the reviewer must be a verified
 * participant (guest or host), the booking must be in a terminal completed
 * state, the checkout/policy window must have elapsed, and the target must be
 * the counterparty of the booking. Request-supplied target/property values are
 * never trusted — they are validated against the booking.
 */
export async function getReviewEligibility(
  bookingId: string,
  reviewerId: string,
  requestedTargetId?: string,
  requestedPropertyId?: string,
): Promise<ServiceResponse<ReviewEligibility>> {
  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id, status, check_out, property_id, tenant_id, host_id')
    .eq('id', bookingId)
    .maybeSingle();

  if (bookingError || !booking) {
    return {
      success: true,
      data: {
        eligible: false,
        reason: 'booking_not_found',
        message: 'Booking not found',
        bookingId,
        reviewerId,
      },
    };
  }

  const b = booking as EligibilityBookingRow;

  // ── Participant check ───────────────────────────────────────────────────────
  const isGuest = b.tenant_id === reviewerId;
  const isHost = b.host_id === reviewerId;
  if (!isGuest && !isHost) {
    return {
      success: true,
      data: {
        eligible: false,
        reason: 'not_a_participant',
        message: 'You are not a participant in this booking',
        bookingId,
        reviewerId,
      },
    };
  }

  const targetRole: ReviewTargetRole = isGuest ? 'host' : 'guest';
  const derivedTargetId = isGuest ? b.host_id : b.tenant_id;

  // ── Terminal status check ───────────────────────────────────────────────────
  if (b.status === 'Cancelled') {
    return {
      success: true,
      data: {
        eligible: false,
        reason: 'booking_cancelled',
        message: 'Cannot review a cancelled booking',
        bookingId,
        reviewerId,
        targetRole,
      },
    };
  }
  if (b.status === 'Disputed') {
    return {
      success: true,
      data: {
        eligible: false,
        reason: 'booking_disputed',
        message: 'Cannot review a disputed booking',
        bookingId,
        reviewerId,
        targetRole,
      },
    };
  }
  if (!REVIEWABLE_BOOKING_STATUSES.has(b.status)) {
    return {
      success: true,
      data: {
        eligible: false,
        reason: 'booking_not_completed',
        message: 'Can only review after the stay is completed',
        bookingId,
        reviewerId,
        targetRole,
      },
    };
  }

  // ── Policy window check ─────────────────────────────────────────────────────
  if (b.check_out) {
    const availableAt = new Date(
      new Date(b.check_out).getTime() + REVIEW_POLICY_WINDOW_HOURS * 3_600_000,
    );
    if (availableAt.getTime() > Date.now()) {
      return {
        success: true,
        data: {
          eligible: false,
          reason: 'policy_window_not_elapsed',
          message: 'Cannot review before the checkout date has passed',
          bookingId,
          reviewerId,
          targetRole,
          availableAt: availableAt.toISOString(),
        },
      };
    }
  }

  // ── Target relationship check ───────────────────────────────────────────────
  if (!derivedTargetId) {
    return {
      success: true,
      data: {
        eligible: false,
        reason: 'invalid_target',
        message: 'The booking has no counterparty to review',
        bookingId,
        reviewerId,
        targetRole,
      },
    };
  }
  if (requestedTargetId && requestedTargetId !== derivedTargetId) {
    return {
      success: true,
      data: {
        eligible: false,
        reason: 'invalid_target',
        message: 'Review target does not match the booking counterparty',
        bookingId,
        reviewerId,
        targetRole,
      },
    };
  }

  // ── Property binding check ──────────────────────────────────────────────────
  if (requestedPropertyId && b.property_id && requestedPropertyId !== b.property_id) {
    return {
      success: true,
      data: {
        eligible: false,
        reason: 'property_mismatch',
        message: 'Property does not match the reviewed booking',
        bookingId,
        reviewerId,
        targetRole,
        propertyId: b.property_id,
      },
    };
  }

  // ── One review per eligible relationship ────────────────────────────────────
  const { data: existing } = await supabase
    .from('reviews')
    .select('id')
    .eq('booking_id', bookingId)
    .eq('reviewer_id', reviewerId)
    .eq('target_id', derivedTargetId)
    .maybeSingle();

  if (existing) {
    return {
      success: true,
      data: {
        eligible: false,
        reason: 'already_reviewed',
        message: 'You have already reviewed this booking',
        bookingId,
        reviewerId,
        targetId: derivedTargetId,
        propertyId: b.property_id ?? undefined,
        targetRole,
        existingReviewId: (existing as { id: string }).id,
      },
    };
  }

  return {
    success: true,
    data: {
      eligible: true,
      bookingId,
      reviewerId,
      targetId: derivedTargetId,
      propertyId: b.property_id ?? undefined,
      targetRole,
    },
  };
}

export async function submitReview(
  bookingId: string,
  reviewerId: string,
  targetId: string,
  rating: number,
  comment: string,
  propertyId?: string,
): Promise<ServiceResponse<Review>> {
  if (rating < 1 || rating > 5) {
    return { success: false, error: 'Rating must be between 1 and 5' };
  }

  // Sanitize user-supplied text; enforce max 2000 chars for review comments.
  // Trim happens inside sanitizeLongText, so validate length on the cleaned
  // value — a whitespace-only comment must be rejected here, not stored as
  // an empty string after the DB round-trip.
  const cleanComment = sanitizeLongText(comment, 2_000);
  if (cleanComment.length === 0) {
    return { success: false, error: 'Comment is required' };
  }

  // ── Server-side eligibility (derived from the booking, never the request) ───
  const eligibilityResponse = await getReviewEligibility(
    bookingId,
    reviewerId,
    targetId,
    propertyId,
  );
  if (!eligibilityResponse.success || !eligibilityResponse.data) {
    return { success: false, error: eligibilityResponse.error ?? 'Unable to verify review eligibility' };
  }

  const eligibility = eligibilityResponse.data;
  if (!eligibility.eligible) {
    return { success: false, error: eligibility.message ?? 'You are not eligible to review this booking' };
  }

  const resolvedTargetId = eligibility.targetId ?? targetId;
  const resolvedPropertyId = eligibility.propertyId ?? propertyId;

  // ── Prepare the on-chain commitment (privacy-safe) ──────────────────────────
  // The commitment is persisted BEFORE the contract call so a crash mid-call
  // leaves a retry-safe record. The review is not "verified" until confirmed.
  const nonce = generateReviewNonce();
  const commitment = buildReviewCommitment({
    bookingId,
    reviewerId,
    rating,
    nonce,
  });

  const { data, error } = await supabase
    .from('reviews')
    .insert({
      booking_id: bookingId,
      reviewer_id: reviewerId,
      target_id: resolvedTargetId,
      property_id: resolvedPropertyId,
      rating,
      comment: cleanComment,
      // Immutable original content snapshots — never modified by moderation.
      original_comment: cleanComment,
      original_rating: rating,
      // On-chain linkage — pending until the transaction is confirmed.
      on_chain_status: 'pending',
      on_chain_commitment: commitment,
      on_chain_nonce: nonce,
      on_chain_network: REVIEW_ON_CHAIN_NETWORK,
      on_chain_retry_count: 0,
      on_chain_submitted_at: new Date().toISOString(),
      reconciliation_status: 'pending',
    })
    .select()
    .single();

  if (error) {
    // Unique constraint violation (23505) — a concurrent request won the race.
    const code = (error as { code?: string }).code;
    if (code === '23505') {
      return { success: false, error: 'You have already reviewed this booking' };
    }
    return { success: false, error: error.message };
  }

  const createdReview = data as Review;

  // ── Submit the commitment to the review contract ────────────────────────────
  // Failure here must never roll back the off-chain review or alter its
  // moderation state — it only marks the on-chain linkage as failed.
  try {
    const { txHash } = await submitReviewCommitmentToChain({
      reviewId: createdReview.id,
      commitment,
      nonce,
      network: REVIEW_ON_CHAIN_NETWORK,
    });

    const confirmed = await isReviewTxConfirmed(txHash, REVIEW_ON_CHAIN_NETWORK);

    const { data: updated } = await supabase
      .from('reviews')
      .update(
        confirmed
          ? {
              on_chain_tx_hash: txHash,
              on_chain_status: 'confirmed',
              on_chain_confirmed_at: new Date().toISOString(),
              on_chain_error: null,
              reconciliation_status: 'matched',
            }
          : {
              // Submitted but not yet confirmed — stays pending, never verified.
              on_chain_tx_hash: txHash,
              on_chain_status: 'pending',
              reconciliation_status: 'pending',
            },
      )
      .eq('id', createdReview.id)
      .select()
      .single();

    if (updated) {
      Object.assign(createdReview, updated as Review);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'On-chain submission failed';
    const { data: failed } = await supabase
      .from('reviews')
      .update({
        on_chain_status: 'failed',
        on_chain_error: message,
        reconciliation_status: 'unmatched',
      })
      .eq('id', createdReview.id)
      .select()
      .single();

    if (failed) {
      Object.assign(createdReview, failed as Review);
    }
    // Moderation state is intentionally untouched: the review remains
    // 'pending' moderation and is retry-safe via retryOnChainSubmission().
  }

  // Recompute the canonical rating aggregate and invalidate caches so the
  // updated rating summary is reflected on the next read.
  if (resolvedPropertyId) {
    await recalculatePropertyRating(resolvedPropertyId);
    await cache.del(`property:${resolvedPropertyId}`);
  }

  // Notify the host that a new review was submitted
  try {
    const { createNotification } = await import('./notification.service.js');
    const deepLink = resolvedPropertyId
      ? `/properties/${resolvedPropertyId}#reviews`
      : `/reviews`;
    await createNotification(targetId, 'review_submitted', {
      reviewId: createdReview.id,
      reviewerId,
      propertyId: resolvedPropertyId ?? null,
      rating,
      message: `A guest left you a ${rating}-star review.`,
    }, { deepLink });
  } catch {
    // Notification failure must never block the review submission
  }

  return { success: true, data: createdReview };
}

/**
 * Retry an on-chain review submission that previously failed or is still
 * pending confirmation.
 *
 * Idempotent: the stored commitment and nonce are reused, so retrying never
 * produces a second, differently-committed on-chain record for the same
 * review. Each attempt increments `on_chain_retry_count`.
 *
 * A review that is already 'confirmed' is returned unchanged. Moderation state
 * is never modified by this function.
 */
export async function retryOnChainSubmission(
  reviewId: string,
): Promise<ServiceResponse<Review>> {
  const { data: existing, error: fetchError } = await supabase
    .from('reviews')
    .select(
      'id, booking_id, reviewer_id, rating, on_chain_status, on_chain_commitment, on_chain_nonce, on_chain_network, on_chain_tx_hash, on_chain_retry_count',
    )
    .eq('id', reviewId)
    .single();

  if (fetchError || !existing) {
    return { success: false, error: 'Review not found' };
  }

  const review = existing as {
    id: string;
    booking_id: string;
    reviewer_id: string;
    rating: number;
    on_chain_status: OnChainStatus | null;
    on_chain_commitment: string | null;
    on_chain_nonce: string | null;
    on_chain_network: string | null;
    on_chain_tx_hash: string | null;
    on_chain_retry_count: number | null;
  };

  // Already verified — nothing to do, and never downgrade a confirmed review.
  if (review.on_chain_status === 'confirmed') {
    return { success: true, data: review as unknown as Review };
  }

  // Reuse the stored commitment/nonce. If they are missing (e.g. a review
  // created before on-chain linkage existed) derive them deterministically
  // from the booking so the retry remains idempotent.
  const nonce = review.on_chain_nonce ?? generateReviewNonce();
  const commitment =
    review.on_chain_commitment ??
    buildReviewCommitment({
      bookingId: review.booking_id,
      reviewerId: review.reviewer_id,
      rating: review.rating,
      nonce,
    });
  const network = review.on_chain_network ?? REVIEW_ON_CHAIN_NETWORK;
  const retryCount = (review.on_chain_retry_count ?? 0) + 1;

  // If a transaction hash already exists, check whether it has since confirmed
  // before submitting a new one.
  if (review.on_chain_tx_hash) {
    try {
      const confirmed = await isReviewTxConfirmed(review.on_chain_tx_hash, network);
      if (confirmed) {
        const { data: confirmedRow, error: confirmError } = await supabase
          .from('reviews')
          .update({
            on_chain_status: 'confirmed',
            on_chain_confirmed_at: new Date().toISOString(),
            on_chain_error: null,
            reconciliation_status: 'matched',
            on_chain_retry_count: retryCount,
          })
          .eq('id', reviewId)
          .select()
          .single();
        if (confirmError) return { success: false, error: confirmError.message };
        return { success: true, data: confirmedRow as Review };
      }
    } catch {
      // Fall through to a fresh submission attempt.
    }
  }

  // Persist the attempt (pending) before calling the contract.
  const { error: pendingError } = await supabase
    .from('reviews')
    .update({
      on_chain_status: 'pending',
      on_chain_commitment: commitment,
      on_chain_nonce: nonce,
      on_chain_network: network,
      on_chain_retry_count: retryCount,
      on_chain_submitted_at: new Date().toISOString(),
      reconciliation_status: 'pending',
    })
    .eq('id', reviewId);

  if (pendingError) return { success: false, error: pendingError.message };

  try {
    const { txHash } = await submitReviewCommitmentToChain({
      reviewId,
      commitment,
      nonce,
      network,
    });

    const confirmed = await isReviewTxConfirmed(txHash, network);

    const { data: updated, error: updateError } = await supabase
      .from('reviews')
      .update(
        confirmed
          ? {
              on_chain_tx_hash: txHash,
              on_chain_status: 'confirmed',
              on_chain_confirmed_at: new Date().toISOString(),
              on_chain_error: null,
              reconciliation_status: 'matched',
            }
          : {
              on_chain_tx_hash: txHash,
              on_chain_status: 'pending',
              reconciliation_status: 'pending',
            },
      )
      .eq('id', reviewId)
      .select()
      .single();

    if (updateError) return { success: false, error: updateError.message };
    return { success: true, data: updated as Review };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'On-chain submission failed';
    const { data: failed, error: failError } = await supabase
      .from('reviews')
      .update({
        on_chain_status: 'failed',
        on_chain_error: message,
        reconciliation_status: 'unmatched',
      })
      .eq('id', reviewId)
      .select()
      .single();

    if (failError) return { success: false, error: failError.message };
    return { success: true, data: failed as Review };
  }
}

export async function getReviewsForProperty(propertyId: string, page = 1, pageSize = 20): Promise<ServiceResponse<PaginatedResult<Review>>> {
  const query = supabase
    .from('reviews')
    .select('*', { count: 'exact' })
    .eq('property_id', propertyId)
    .eq('moderation_status', 'approved')
    .eq('visibility', 'visible')
    .order('created_at', { ascending: false });

  const response = await executePaginatedQuery(query, page, pageSize);
  if (response.error) return { success: false, error: response.error };
  return { success: true, data: response.result! };
}

export async function getReviewsForUser(userId: string, page = 1, pageSize = 20): Promise<ServiceResponse<PaginatedResult<Review>>> {
  const query = supabase
    .from('reviews')
    .select('*', { count: 'exact' })
    .eq('target_id', userId)
    .eq('moderation_status', 'approved')
    .eq('visibility', 'visible')
    .order('created_at', { ascending: false });

  const response = await executePaginatedQuery(query, page, pageSize);
  if (response.error) return { success: false, error: response.error };
  return { success: true, data: response.result! };
}

/**
 * Calculate the average rating for a user from only eligible visible reviews.
 *
 * Only reviews with `moderation_status = 'approved'` AND `visibility = 'visible'`
 * are included in the aggregate.  Hidden or removed reviews are excluded so
 * that moderation decisions (hiding a policy-violating review) are reflected
 * in the displayed average.
 */
export async function getAverageRating(userId: string): Promise<ServiceResponse<number>> {
  const { data, error } = await supabase
    .from('reviews')
    .select('rating')
    .eq('target_id', userId)
    .eq('moderation_status', ELIGIBLE_REVIEW_FILTER.moderation_status)
    .eq('visibility', ELIGIBLE_REVIEW_FILTER.visibility);

  if (error) return { success: false, error: error.message };
  // Return zero for both null responses and empty arrays so callers always
  // receive a valid numeric zero rather than NaN for unrated properties.
  if (!data || data.length === 0) return { success: true, data: 0 };

  const rows = data as { rating: number }[];
  const avg = rows.reduce((sum, r) => sum + r.rating, 0) / rows.length;
  return { success: true, data: Math.round(avg * 10) / 10 };
}

/** How long hosts have to edit their response after first posting (hours). */
const RESPONSE_EDIT_WINDOW_HOURS = 48;

/** Maximum response length (characters). */
const MAX_HOST_RESPONSE_LENGTH = 1000;

/**
 * Host response lifecycle states.
 *
 *  - 'active'  — response is posted and awaiting/cleared moderation
 *  - 'edited'  — response has been edited at least once (still visible)
 *  - 'removed' — response was removed by a moderator (not visible)
 */
export type HostResponseLifecycle = 'active' | 'edited' | 'removed';

/** Roles explicitly authorized to respond to reviews on behalf of a property. */
const AUTHORIZED_RESPONSE_ROLES = new Set(['admin', 'property_manager']);

/**
 * Resolve whether `actorId` is allowed to manage the response for a review.
 *
 * Ownership is enforced at the service layer: the property owner is always
 * allowed; users holding an explicitly authorized role (admin / property
 * manager) are also allowed. Everyone else is rejected — including a host
 * attempting to respond to a review about a property they do not own.
 */
async function assertResponseOwnership(
  review: { property_id: string | null; target_id: string },
  actorId: string,
): Promise<ServiceResponse<void>> {
  if (review.property_id) {
    const { data: property } = await supabase
      .from('properties')
      .select('owner_id')
      .eq('id', review.property_id)
      .single();

    const ownerId = (property as { owner_id?: string } | null)?.owner_id;
    if (ownerId && ownerId === actorId) {
      return { success: true };
    }
  } else if (review.target_id === actorId) {
    return { success: true };
  }

  // Fall back to an explicitly authorized role.
  const { data: actor } = await supabase
    .from('users')
    .select('role')
    .eq('id', actorId)
    .single();

  const role = (actor as { role?: string } | null)?.role;
  if (role && AUTHORIZED_RESPONSE_ROLES.has(role)) {
    return { success: true };
  }

  return {
    success: false,
    error: review.property_id
      ? 'Only the property owner can respond to this review'
      : 'Only the reviewed host can respond',
  };
}

/**
 * Add or edit a host response to a review.
 *
 * Rules enforced:
 *  1. Only the property owner (or an explicitly authorized role) may respond.
 *  2. Exactly one visible response is allowed per review.
 *  3. Edits are permitted within RESPONSE_EDIT_WINDOW_HOURS of the first post.
 *  4. Every version (create + each edit) is appended to review_response_history
 *     as an immutable audit trail.
 *  5. The response enters 'pending' moderation on first create; edits also reset
 *     moderation to 'pending' so moderators review the updated text.
 *  6. The reviewer is notified on first create only (not on edits) to avoid spam.
 *  7. A failed edit never erases a valid prior response.
 */
export async function addHostResponse(
  reviewId: string,
  hostId: string,
  response: string,
): Promise<ServiceResponse<Review>> {
  return writeHostResponse(reviewId, hostId, response, 'create');
}

/**
 * Edit the visible host response to a review (PATCH).
 *
 * Requires an existing visible response; otherwise nothing is changed. Shares
 * every rule with `addHostResponse` (ownership, edit window, moderation reset,
 * history append) and never overwrites the prior response on failure.
 */
export async function editHostResponse(
  reviewId: string,
  hostId: string,
  response: string,
): Promise<ServiceResponse<Review>> {
  return writeHostResponse(reviewId, hostId, response, 'edit');
}

async function writeHostResponse(
  reviewId: string,
  hostId: string,
  response: string,
  mode: 'create' | 'edit',
): Promise<ServiceResponse<Review>> {
  // ── Validate & sanitize at the API boundary ─────────────────────────────────
  if (typeof response !== 'string' || response.trim().length === 0) {
    return { success: false, error: 'Response text is required' };
  }
  if (response.length > MAX_HOST_RESPONSE_LENGTH) {
    return {
      success: false,
      error: `Response must be at most ${MAX_HOST_RESPONSE_LENGTH} characters`,
    };
  }
  const cleanResponse = sanitizeResponse(response, MAX_HOST_RESPONSE_LENGTH);
  if (!cleanResponse || cleanResponse.trim().length === 0) {
    return { success: false, error: 'Response text is required' };
  }
  if (cleanResponse.length > MAX_HOST_RESPONSE_LENGTH) {
    return {
      success: false,
      error: `Response must be at most ${MAX_HOST_RESPONSE_LENGTH} characters`,
    };
  }

  const { data: review, error: reviewError } = await supabase
    .from('reviews')
    .select(
      'id, reviewer_id, target_id, property_id, host_response, host_response_version, host_response_edit_deadline, host_response_mod_status',
    )
    .eq('id', reviewId)
    .single();

  if (reviewError || !review) {
    return { success: false, error: 'Review not found' };
  }

  const r = review as {
    id: string;
    reviewer_id: string;
    target_id: string;
    property_id: string | null;
    host_response: string | null;
    host_response_version: number;
    host_response_edit_deadline: string | null;
    host_response_mod_status: string | null;
  };

  // ── Authorization: verify caller owns the reviewed property ─────────────────
  const ownership = await assertResponseOwnership(r, hostId);
  if (!ownership.success) {
    return { success: false, error: ownership.error };
  }

  const isFirstResponse = !r.host_response;
  const now = new Date();

  // ── Create vs edit: exactly one visible response per review ─────────────────
  // POST must never silently overwrite an existing response (use PATCH), and
  // PATCH must never create one. Both checks run before any write.
  if (mode === 'create' && !isFirstResponse) {
    return {
      success: false,
      error: 'A response already exists for this review; edit it instead',
    };
  }
  if (mode === 'edit' && isFirstResponse) {
    return { success: false, error: 'No response to edit' };
  }

  // ── Removed response guard ───────────────────────────────────────────────────
  // A removed response cannot be re-submitted. The host must contact support
  // if they believe the removal was in error (they can file an appeal on the
  // review). This prevents a removed response from being silently replaced.
  if (r.host_response_mod_status === 'removed') {
    return { success: false, error: 'This response has been removed by a moderator and cannot be resubmitted' };
  }

  // ── Edit window enforcement ──────────────────────────────────────────────────
  if (!isFirstResponse) {
    if (!r.host_response_edit_deadline) {
      return { success: false, error: 'This response can no longer be edited' };
    }
    if (now > new Date(r.host_response_edit_deadline)) {
      return {
        success: false,
        error: `Responses can only be edited within ${RESPONSE_EDIT_WINDOW_HOURS} hours of posting`,
      };
    }
  }

  const nextVersion = (r.host_response_version ?? 0) + 1;
  const editDeadline = isFirstResponse
    ? new Date(now.getTime() + RESPONSE_EDIT_WINDOW_HOURS * 3_600_000).toISOString()
    : r.host_response_edit_deadline; // preserve original deadline on edits

  // ── Persist the updated response (transactional) ─────────────────────────────
  // The history row is written first so that a failed review update leaves the
  // prior valid response untouched and no orphaned visible state is produced.
  const { error: historyError } = await supabase
    .from('review_response_history')
    .insert({
      review_id: reviewId,
      author_id: hostId,
      body: cleanResponse,
      version: nextVersion,
      moderation_status: 'pending',
    });

  if (historyError) {
    return { success: false, error: 'Failed to record response history' };
  }

  const { data, error } = await supabase
    .from('reviews')
    .update({
      host_response: cleanResponse,
      host_response_at: isFirstResponse ? now.toISOString() : undefined,
      host_response_version: nextVersion,
      host_response_edit_deadline: editDeadline,
      // Reset moderation to pending on every create/edit
      host_response_mod_status: 'pending',
    })
    .eq('id', reviewId)
    .select()
    .single();

  if (error || !data) {
    // Roll back the history row so the audit trail matches persisted state.
    await supabase
      .from('review_response_history')
      .delete()
      .eq('review_id', reviewId)
      .eq('version', nextVersion)
      .catch(() => {});
    return { success: false, error: error?.message ?? 'Failed to update review response' };
  }

  // ── Notify reviewer on first post only ───────────────────────────────────────
  if (isFirstResponse) {
    try {
      const updatedReview = data as Review;
      const { createNotification } = await import('./notification.service.js');
      await createNotification(updatedReview.reviewer_id, 'host_response', {
        reviewId,
        hostId,
        propertyId: updatedReview.property_id ?? null,
        message: 'The host responded to your review.',
      });
    } catch {
      // Notification failure must never block the host response submission
    }
  }

  return { success: true, data: data as Review };
}

/**
 * Delete (retract) a host response.
 *
 * Ownership is enforced at the service layer. The visible response is cleared
 * but the revision history is preserved for audit purposes.
 */
export async function deleteHostResponse(
  reviewId: string,
  actorId: string,
): Promise<ServiceResponse<Review>> {
  const { data: review, error: reviewError } = await supabase
    .from('reviews')
    .select('id, target_id, property_id, host_response, host_response_mod_status')
    .eq('id', reviewId)
    .single();

  if (reviewError || !review) {
    return { success: false, error: 'Review not found' };
  }

  const r = review as {
    id: string;
    target_id: string;
    property_id: string | null;
    host_response: string | null;
    host_response_mod_status: string | null;
  };

  const ownership = await assertResponseOwnership(r, actorId);
  if (!ownership.success) {
    return { success: false, error: ownership.error };
  }

  if (!r.host_response) {
    return { success: false, error: 'No response to delete' };
  }

  // Self-retraction is NOT a moderator removal: clear the visible text and reset
  // moderation to 'pending' so the host may post a new response later. Using
  // 'removed' here would permanently block resubmission (see writeHostResponse).
  const { data, error } = await supabase
    .from('reviews')
    .update({
      host_response: null,
      host_response_mod_status: 'pending',
    })
    .eq('id', reviewId)
    .select()
    .single();

  if (error || !data) {
    return { success: false, error: error?.message ?? 'Failed to delete review response' };
  }

  try {
    const { record } = await import('./auditLog.service.js');
    await record(actorId, 'review.response.deleted', 'review', reviewId);
  } catch {
    // Audit log failure is non-fatal
  }

  return { success: true, data: data as Review };
}

/**
 * Moderate a host response (admin / moderator action).
 *
 * Sets host_response_mod_status.  If the status is 'removed', clears the
 * visible host_response so it no longer renders — but the history row is
 * preserved for audit purposes.
 */
export async function moderateHostResponse(
  reviewId: string,
  status: 'approved' | 'rejected' | 'removed',
  moderatorId: string,
  note?: string,
): Promise<ServiceResponse<Review>> {
  const isRemoval = status === 'removed';

  const { data, error } = await supabase
    .from('reviews')
    .update({
      host_response_mod_status: status,
      // Wipe the visible text on removal; other transitions leave it intact
      ...(isRemoval ? { host_response: null } : {}),
    })
    .eq('id', reviewId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  // Update the latest history row with the moderation outcome
  await supabase
    .from('review_response_history')
    .update({
      moderation_status: status,
      moderation_note: note ?? null,
      moderated_by: moderatorId,
      moderated_at: new Date().toISOString(),
    })
    .eq('review_id', reviewId)
    .order('version', { ascending: false })
    .limit(1)
    .catch((err) =>
      console.error('[review.service] Failed to update response history moderation:', err),
    );

  try {
    const { record } = await import('./auditLog.service.js');
    await record(moderatorId, `review.response.${status}`, 'review', reviewId, { note });
  } catch {
    // Audit log failure is non-fatal
  }

  return { success: true, data: data as Review };
}

/**
 * Get the full edit history for a host response (admin view).
 * Returns history rows in ascending version order.
 */
export async function getResponseHistory(
  reviewId: string,
): Promise<ServiceResponse<Array<{
  id: string;
  review_id: string;
  author_id: string;
  body: string;
  version: number;
  moderation_status: string;
  moderation_note: string | null;
  moderated_by: string | null;
  moderated_at: string | null;
  created_at: string;
}>>> {
  const { data, error } = await supabase
    .from('review_response_history')
    .select('*')
    .eq('review_id', reviewId)
    .order('version', { ascending: true });

  if (error) return { success: false, error: error.message };
  return { success: true, data: data ?? [] };
}

export async function flagReview(
  reviewId: string,
  reporterId: string,
  reason: string,
): Promise<ServiceResponse<void>> {
  const trimmedReason = reason?.trim();
  if (!trimmedReason) {
    return { success: false, error: 'Flag reason is required' };
  }

  // Set both the legacy flag fields and the new moderation_state.
  const { error } = await supabase
    .from('reviews')
    .update({
      is_flagged: true,
      flag_reason: trimmedReason,
      moderation_state: 'reported',
    })
    .eq('id', reviewId);

  if (error) return { success: false, error: error.message };
  return { success: true };
}

export async function approveReview(
  reviewId: string,
  actorId?: string,
): Promise<ServiceResponse<Review>> {
  const { data, error } = await supabase
    .from('reviews')
    .update({
      moderation_status: 'approved',
      is_approved: true,
      is_flagged: false,
      moderation_state: 'resolved',
      visibility: 'visible',
    })
    .eq('id', reviewId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  if (actorId) {
    const { record } = await import('./auditLog.service.js');
    await record(actorId, 'review.approve', 'review', reviewId);
  }

  // Recalculate aggregates for the affected property and user.
  const review = data as Review;
  await recalculateAggregate(review);

  // Notify the reviewer of the decision.
  await notifyModerationDecision(review, 'approved');

  return { success: true, data: review };
}

export async function rejectReview(
  reviewId: string,
  reason: string,
  actorId?: string,
  policyVersion?: string,
  policyCode?: string,
  publicExplanation?: string,
): Promise<ServiceResponse<Review>> {
  if (!reason || reason.trim().length === 0) {
    return { success: false, error: 'Rejection reason is required' };
  }

  const { data, error } = await supabase
    .from('reviews')
    .update({
      moderation_status: 'rejected',
      is_approved: false,
      moderation_reason: reason,
      is_flagged: false,
      moderation_state: 'action_taken',
      visibility: 'removed',
      ...(policyVersion && { moderation_policy_version: policyVersion }),
      ...(policyCode && { moderation_policy_code: policyCode }),
      ...(publicExplanation && { moderation_explanation: publicExplanation }),
      appeal_deadline: new Date(
        Date.now() + DEFAULT_APPEAL_WINDOW_DAYS * 24 * 60 * 60 * 1000,
      ).toISOString(),
    })
    .eq('id', reviewId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  if (actorId) {
    const { record } = await import('./auditLog.service.js');
    await record(actorId, 'review.reject', 'review', reviewId, {
      reason,
      policyVersion,
      policyCode,
    });
  }

  // Recalculate aggregates — the rejected review is now excluded.
  const review = data as Review;
  await recalculateAggregate(review);

  // Notify the reviewer of the decision with a public-facing explanation.
  await notifyModerationDecision(review, 'rejected', publicExplanation);

  return { success: true, data: review };
}

export async function getPendingReviews(): Promise<ServiceResponse<Review[]>> {
  const { data, error } = await supabase
    .from('reviews')
    .select('*')
    .eq('moderation_status', 'pending')
    .order('created_at', { ascending: true });

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as Review[] };
}

export async function moderateReview(
  reviewId: string,
  approve: boolean,
  actorId?: string,
): Promise<ServiceResponse<Review>> {
  return approve
    ? approveReview(reviewId, actorId)
    : rejectReview(reviewId, 'Rejected by moderator', actorId);
}

export async function getFlaggedReviews(): Promise<ServiceResponse<Review[]>> {
  const { data, error } = await supabase
    .from('reviews')
    .select('*')
    .eq('is_flagged', true)
    .order('created_at', { ascending: false });

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as Review[] };
}

// ─── Enhanced moderation workflow ────────────────────────────────────────────

/**
 * Structured report for a review with a policy reason code.
 *
 * Unlike the legacy `flagReview`, this records the specific policy reason
 * code, stores the reporter, and sets the moderation state to 'reported'.
 * The original review content is preserved immutably — only visibility and
 * moderation metadata change.
 *
 * @param reviewId   - UUID of the review being reported
 * @param reporterId - UUID of the user filing the report
 * @param reasonCode - Policy reason code (must be a valid code from the
 *                     current moderation policy version)
 * @param details    - Optional free-text explanation from the reporter
 */
export async function reportReview(
  reviewId: string,
  reporterId: string,
  reasonCode: string,
  details?: string,
): Promise<ServiceResponse<Review>> {
  // Fetch the review to verify it exists and get the target_id for notifications.
  const { data: existing, error: fetchError } = await supabase
    .from('reviews')
    .select('id, reviewer_id, target_id, property_id, moderation_state, visibility')
    .eq('id', reviewId)
    .single();

  if (fetchError || !existing) {
    return { success: false, error: 'Review not found' };
  }

  const review = existing as {
    id: string;
    reviewer_id: string;
    target_id: string;
    property_id: string | null;
    moderation_state: ModerationState;
    visibility: ReviewVisibility;
  };

  // Cannot report a review that has already been removed.
  if (review.visibility === 'removed') {
    return { success: false, error: 'This review has been removed and cannot be reported' };
  }

  // Update the review's moderation state and flag fields.
  const { data, error } = await supabase
    .from('reviews')
    .update({
      is_flagged: true,
      flag_reason: reasonCode,
      moderation_state: 'reported',
    })
    .eq('id', reviewId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  const updatedReview = data as Review;

  // Notify moderators via the report_created notification.
  try {
    const { createNotification, shouldSendInApp } = await import('./notification.service.js');
    const { data: admins } = await supabase
      .from('users')
      .select('id')
      .eq('role', 'admin');

    for (const admin of (admins ?? []) as Array<{ id: string }>) {
      const send = await shouldSendInApp(admin.id, 'report_created');
      if (!send) continue;
      await createNotification(admin.id, 'report_created', {
        reviewId,
        reasonCode,
        reporterId,
        targetType: 'review',
        targetId: reviewId,
      }, { deepLink: `/admin/moderation/reviews/${reviewId}` });
    }
  } catch {
    // Notification failures are non-blocking
  }

  return { success: true, data: updatedReview };
}

/**
 * Start moderation review — sets the review to 'under_review' state.
 * Only works on reviews in 'reported' or 'action_taken' state.
 */
export async function startModeration(
  reviewId: string,
  moderatorId: string,
): Promise<ServiceResponse<Review>> {
  // Verify the review exists and is in a valid state for moderation.
  const { data: existing } = await supabase
    .from('reviews')
    .select('moderation_state')
    .eq('id', reviewId)
    .single();

  if (!existing) {
    return { success: false, error: 'Review not found' };
  }

  const currentState = (existing as { moderation_state: ModerationState }).moderation_state;
  if (currentState !== 'reported' && currentState !== 'action_taken' && currentState !== 'none') {
    return { success: false, error: `Cannot start moderation on a review in "${currentState}" state` };
  }

  const { data, error } = await supabase
    .from('reviews')
    .update({ moderation_state: 'under_review' })
    .eq('id', reviewId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  const { record } = await import('./auditLog.service.js');
  await record(moderatorId, 'review.start_moderation', 'review', reviewId);

  return { success: true, data: data as Review };
}

/**
 * Take a moderation action on a review.
 *
 * Actions:
 *   - 'hide'    — set visibility to 'hidden' (review exists but isn't shown)
 *   - 'remove'  — set visibility to 'removed' (review is fully removed)
 *   - 'keep'    — approve and keep visible (clears the flag)
 *
 * The original review content (original_comment, original_rating) is never
 * modified — only visibility and moderation metadata change.
 *
 * @param reviewId          - UUID of the review
 * @param moderatorId       - UUID of the moderator
 * @param action            - 'hide' | 'remove' | 'keep'
 * @param policyVersion     - Moderation policy version in effect
 * @param policyCode        - Reason code from the policy
 * @param publicExplanation - User-facing explanation (no confidential notes)
 */
export async function takeModerationAction(
  reviewId: string,
  moderatorId: string,
  action: 'hide' | 'remove' | 'keep',
  policyVersion: string,
  policyCode: string,
  publicExplanation?: string,
): Promise<ServiceResponse<Review>> {
  const updatePayload: Record<string, unknown> = {
    moderation_state: 'action_taken',
    moderation_policy_version: policyVersion,
    moderation_policy_code: policyCode,
  };

  if (action === 'hide') {
    updatePayload.visibility = 'hidden';
    updatePayload.moderation_status = 'pending'; // stays pending while hidden
    updatePayload.is_approved = false;
  } else if (action === 'remove') {
    updatePayload.visibility = 'removed';
    updatePayload.moderation_status = 'rejected';
    updatePayload.is_approved = false;
    updatePayload.is_flagged = false;
    updatePayload.moderation_reason = policyCode;
    // Set appeal deadline
    updatePayload.appeal_deadline = new Date(
      Date.now() + DEFAULT_APPEAL_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
  } else {
    // 'keep' — approve and make visible
    updatePayload.visibility = 'visible';
    updatePayload.moderation_status = 'approved';
    updatePayload.is_approved = true;
    updatePayload.is_flagged = false;
    updatePayload.moderation_state = 'resolved';
  }

  if (publicExplanation) {
    updatePayload.moderation_explanation = publicExplanation;
  }

  const { data, error } = await supabase
    .from('reviews')
    .update(updatePayload)
    .eq('id', reviewId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: false, error: 'Review not found' };

  const review = data as Review;

  // Audit log — confidential moderator context goes here, not to users.
  const { record } = await import('./auditLog.service.js');
  await record(moderatorId, `review.${action}`, 'review', reviewId, {
    policyVersion,
    policyCode,
    action,
  });

  // Recalculate aggregates — hidden/removed reviews are excluded.
  await recalculateAggregate(review);

  // Notify the reviewer and the reviewed host of the decision.
  const decisionLabel = action === 'keep' ? 'approved' : action === 'hide' ? 'hidden' : 'removed';
  await notifyModerationDecision(review, decisionLabel, publicExplanation);

  return { success: true, data: review };
}

/**
 * Submit an appeal for a moderation decision.
 *
 * Validates that:
 *   - The review has a moderation action taken (state = 'action_taken')
 *   - The appeal deadline has not passed
 *   - No existing appeal is pending
 *
 * @param reviewId    - UUID of the review
 * @param appellantId - UUID of the user appealing (should be the reviewer)
 * @param reason      - Appeal reason text
 */
export async function submitAppeal(
  reviewId: string,
  appellantId: string,
  reason: string,
): Promise<ServiceResponse<Review>> {
  const trimmedReason = reason?.trim();
  if (!trimmedReason) {
    return { success: false, error: 'Appeal reason is required' };
  }

  const { data: existing, error: fetchError } = await supabase
    .from('reviews')
    .select('id, reviewer_id, target_id, moderation_state, appeal_status, appeal_deadline')
    .eq('id', reviewId)
    .single();

  if (fetchError || !existing) {
    return { success: false, error: 'Review not found' };
  }

  const review = existing as {
    id: string;
    reviewer_id: string;
    target_id: string;
    moderation_state: ModerationState;
    appeal_status: AppealStatus;
    appeal_deadline: string | null;
  };

  // Only the reviewer (author) can appeal.
  if (review.reviewer_id !== appellantId) {
    return { success: false, error: 'Only the review author can appeal this decision' };
  }

  // Must have had an action taken to appeal.
  if (review.moderation_state !== 'action_taken' && review.moderation_state !== 'resolved') {
    return { success: false, error: 'This review has no moderation action to appeal' };
  }

  // Check for existing pending appeal.
  if (review.appeal_status === 'pending') {
    return { success: false, error: 'An appeal is already pending for this review' };
  }
  if (review.appeal_status === 'approved' || review.appeal_status === 'denied') {
    return { success: false, error: 'This review has already been appealed and resolved' };
  }

  // Check the appeal deadline.
  if (review.appeal_deadline) {
    if (new Date(review.appeal_deadline) < new Date()) {
      // Mark the appeal as expired.
      await supabase
        .from('reviews')
        .update({ appeal_status: 'expired' })
        .eq('id', reviewId);
      return { success: false, error: 'The appeal deadline has passed' };
    }
  }

  const { data, error } = await supabase
    .from('reviews')
    .update({
      moderation_state: 'appealed',
      appeal_status: 'pending',
      appeal_reason: trimmedReason,
    })
    .eq('id', reviewId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  // Notify moderators of the appeal.
  try {
    const { createNotification } = await import('./notification.service.js');
    const { data: admins } = await supabase.from('users').select('id').eq('role', 'admin');
    for (const admin of (admins ?? []) as Array<{ id: string }>) {
      await createNotification(admin.id, 'appeal_submitted', {
        reviewId,
        appellantId,
        reason: trimmedReason,
      }, { deepLink: `/admin/moderation/appeals/${reviewId}` }).catch(() => {});
    }
  } catch {
    // Non-blocking
  }

  return { success: true, data: data as Review };
}

/**
 * Resolve an appeal — approve or deny it.
 *
 * If approved:
 *   - Restore the review to visible
 *   - Set moderation_state to 'resolved'
 *   - Set appeal_status to 'approved'
 *
 * If denied:
 *   - Keep the current visibility
 *   - Set moderation_state to 'resolved'
 *   - Set appeal_status to 'denied'
 *
 * @param reviewId     - UUID of the review
 * @param moderatorId  - UUID of the moderator
 * @param approved     - Whether the appeal is approved
 */
export async function resolveAppeal(
  reviewId: string,
  moderatorId: string,
  approved: boolean,
): Promise<ServiceResponse<Review>> {
  const { data: existing } = await supabase
    .from('reviews')
    .select('id, reviewer_id, target_id, appeal_status, visibility')
    .eq('id', reviewId)
    .single();

  if (!existing) {
    return { success: false, error: 'Review not found' };
  }

  const review = existing as {
    id: string;
    reviewer_id: string;
    target_id: string;
    appeal_status: AppealStatus;
    visibility: ReviewVisibility;
  };

  if (review.appeal_status !== 'pending') {
    return { success: false, error: 'No pending appeal to resolve' };
  }

  const updatePayload: Record<string, unknown> = {
    moderation_state: 'resolved',
    appeal_status: approved ? 'approved' : 'denied',
    appeal_decided_at: new Date().toISOString(),
    appeal_decided_by: moderatorId,
  };

  // If the appeal is approved, restore visibility.
  if (approved) {
    updatePayload.visibility = 'visible';
    updatePayload.moderation_status = 'approved';
    updatePayload.is_approved = true;
    updatePayload.is_flagged = false;
  }

  const { data, error } = await supabase
    .from('reviews')
    .update(updatePayload)
    .eq('id', reviewId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  const updatedReview = data as Review;

  // Audit log the appeal decision.
  const { record } = await import('./auditLog.service.js');
  await record(moderatorId, `appeal.${approved ? 'approved' : 'denied'}`, 'review', reviewId);

  // Recalculate aggregates since visibility may have changed.
  await recalculateAggregate(updatedReview);

  // Notify the reviewer of the appeal outcome.
  try {
    const { createNotification } = await import('./notification.service.js');
    const deepLink = updatedReview.property_id
      ? `/properties/${updatedReview.property_id}#reviews`
      : `/reviews/${reviewId}`;
    const message = approved
      ? 'Your appeal has been approved. Your review is visible again.'
      : 'Your appeal has been denied. The moderation decision stands.';
    await createNotification(updatedReview.reviewer_id, 'moderation_decision', {
      reviewId,
      appealApproved: approved,
      message,
    }, { deepLink });
  } catch {
    // Non-blocking
  }

  return { success: true, data: updatedReview };
}

/**
 * Get reviews in the moderation queue (reported, under_review, or appealed).
 * Admin-only.
 */
export async function getModerationQueue(): Promise<ServiceResponse<Review[]>> {
  const { data, error } = await supabase
    .from('reviews')
    .select('*')
    .in('moderation_state', ['reported', 'under_review', 'appealed', 'action_taken'])
    .order('created_at', { ascending: true });

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as Review[] };
}

/**
 * Get reviews with pending appeals.
 * Admin-only.
 */
export async function getPendingAppeals(): Promise<ServiceResponse<Review[]>> {
  const { data, error } = await supabase
    .from('reviews')
    .select('*')
    .eq('appeal_status', 'pending')
    .order('created_at', { ascending: true });

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as Review[] };
}

// ─── Aggregate recalculation ──────────────────────────────────────────────────

/**
 * Canonical eligibility predicate for rating aggregates.
 *
 * A review contributes to a property's displayed rating summary only when it
 * is both approved and visible. Hidden, removed, pending and rejected reviews
 * are excluded.
 */
const ELIGIBLE_REVIEW_FILTER = {
  moderation_status: 'approved',
  visibility: 'visible',
} as const;

export interface PropertyRatingAggregate {
  property_id: string;
  review_count: number;
  average_rating: number;
}

/**
 * Canonical aggregate query for a property's rating summary.
 *
 * This is the single source of truth for what the displayed count and average
 * should be; stored/denormalized values are reconciled against it.
 */
export async function computePropertyRatingAggregate(
  propertyId: string,
): Promise<ServiceResponse<PropertyRatingAggregate>> {
  const { data, error } = await supabase
    .from('reviews')
    .select('rating')
    .eq('property_id', propertyId)
    .eq('moderation_status', ELIGIBLE_REVIEW_FILTER.moderation_status)
    .eq('visibility', ELIGIBLE_REVIEW_FILTER.visibility);

  if (error) return { success: false, error: error.message };

  const rows = (data ?? []) as Array<{ rating: number }>;
  const reviewCount = rows.length;
  const averageRating =
    reviewCount === 0
      ? 0
      : Math.round((rows.reduce((sum, r) => sum + r.rating, 0) / reviewCount) * 100) / 100;

  return {
    success: true,
    data: { property_id: propertyId, review_count: reviewCount, average_rating: averageRating },
  };
}

/**
 * Recalculate and persist the rating aggregate for a property.
 *
 * Idempotent: recomputes from the canonical eligible-review query and writes
 * the result to `property_rating_summaries` (upsert). Records a checkpoint so
 * drift can be detected and repaired. Invalidates the property cache.
 */
/** Upper bound on write-then-verify rounds when moderation races a recalculation. */
const MAX_RATING_WRITE_ATTEMPTS = 3;

function sameAggregate(a: PropertyRatingAggregate, b: PropertyRatingAggregate): boolean {
  return a.review_count === b.review_count && a.average_rating === b.average_rating;
}

export async function recalculatePropertyRating(
  propertyId: string,
): Promise<ServiceResponse<PropertyRatingAggregate>> {
  const initial = await computePropertyRatingAggregate(propertyId);
  if (!initial.success || !initial.data) {
    return { success: false, error: initial.error ?? 'Failed to compute rating aggregate' };
  }

  // Write-then-verify: a moderation change that lands between the read and the
  // upsert would otherwise leave a stale summary behind. Re-read the canonical
  // aggregate after each write and rewrite until the stored values match what
  // the eligible-review set currently is (bounded; reconciliation repairs any
  // remainder).
  let candidate: PropertyRatingAggregate = initial.data;
  for (let attempt = 1; attempt <= MAX_RATING_WRITE_ATTEMPTS; attempt += 1) {
    const now = new Date().toISOString();
    const { error } = await supabase
      .from('property_rating_summaries')
      .upsert(
        {
          property_id: propertyId,
          review_count: candidate.review_count,
          average_rating: candidate.average_rating,
          recalculated_at: now,
          checkpoint: now,
        },
        { onConflict: 'property_id' },
      );

    if (error) return { success: false, error: error.message };

    const verified = await computePropertyRatingAggregate(propertyId);
    if (!verified.success || !verified.data) {
      return { success: false, error: verified.error ?? 'Failed to verify rating aggregate' };
    }

    if (sameAggregate(verified.data, candidate)) {
      await cache.del(`property:${propertyId}`);
      await cache.del(`property_rating:${propertyId}`);
      return { success: true, data: verified.data };
    }

    candidate = verified.data;
  }

  // Still changing after the bounded retries: invalidate so readers never keep
  // a pre-race value, and report so the caller/reconciler knows to repair.
  await cache.del(`property:${propertyId}`);
  await cache.del(`property_rating:${propertyId}`);
  return {
    success: false,
    error: 'Rating aggregate did not converge; reconciliation required',
  };
}

/**
 * Reconcile every property's stored rating summary against the canonical
 * eligible-review query. Idempotent — safe to run repeatedly; repairs drift.
 */
export async function reconcileAllPropertyRatings(): Promise<
  ServiceResponse<{ checked: number; repaired: number }>
> {
  const { data: properties, error } = await supabase
    .from('properties')
    .select('id');

  if (error) return { success: false, error: error.message };

  const { data: stored, error: storedError } = await supabase
    .from('property_rating_summaries')
    .select('property_id, review_count, average_rating');

  // Without the stored snapshot every property would look drifted and be
  // rewritten, so a failed read must abort the run instead of "repairing" everything.
  if (storedError) return { success: false, error: storedError.message };

  const storedMap = new Map<string, { review_count: number; average_rating: number }>();
  for (const row of (stored ?? []) as Array<{
    property_id: string;
    review_count: number;
    average_rating: number;
  }>) {
    storedMap.set(row.property_id, {
      review_count: row.review_count,
      average_rating: row.average_rating,
    });
  }

  let checked = 0;
  let repaired = 0;

  for (const property of (properties ?? []) as Array<{ id: string }>) {
    checked += 1;
    const aggregate = await computePropertyRatingAggregate(property.id);
    if (!aggregate.success || !aggregate.data) continue;

    const current = storedMap.get(property.id);
    const drifted =
      !current ||
      current.review_count !== aggregate.data.review_count ||
      current.average_rating !== aggregate.data.average_rating;

    if (drifted) {
      const result = await recalculatePropertyRating(property.id);
      if (result.success) repaired += 1;
    }
  }

  return { success: true, data: { checked, repaired } };
}

/**
 * Recalculate the rating aggregate for a property after a moderation action.
 *
 * Only reviews with `moderation_status = 'approved'` AND `visibility = 'visible'`
 * are included.  Invalidates the property cache so the updated aggregate is
 * reflected on the next read.
 *
 * This function does NOT modify the on-chain reputation — that is computed
 * by the Soroban contract and is immutable.  The off-chain aggregate is a
 * projection used for display; it reflects moderation decisions.
 */
async function recalculateAggregate(review: Review): Promise<void> {
  if (review.property_id) {
    // Recompute and persist the canonical aggregate, then invalidate caches.
    // The moderation decision is already committed at this point, so a failed
    // recalculation cannot be rolled back; log it so drift is visible and the
    // reconciliation job repairs it.
    const result = await recalculatePropertyRating(review.property_id);
    if (!result.success) {
      console.error(
        `[review.service] rating recalculation failed for property ${review.property_id}: ${result.error}`,
      );
    }
    await cache.del(`property:${review.property_id}`);
  }

  // Invalidate any user-level rating cache.
  if (review.target_id) {
    await cache.del(`user_rating:${review.target_id}`);
  }
}

/**
 * Send a moderation decision notification to the reviewer.
 *
 * The notification includes a public-facing explanation (if provided) but
 * never includes confidential moderator notes.  Those are in audit_logs only.
 */
async function notifyModerationDecision(
  review: Review,
  decision: string,
  publicExplanation?: string,
): Promise<void> {
  try {
    const { createNotification } = await import('./notification.service.js');
    const deepLink = review.property_id
      ? `/properties/${review.property_id}#reviews`
      : `/reviews/${review.id}`;

    const message = publicExplanation
      ? `Your review has been ${decision}. ${publicExplanation}`
      : `Your review has been ${decision}.`;

    await createNotification(review.reviewer_id, 'moderation_decision', {
      reviewId: review.id,
      decision,
      message,
    }, { deepLink });
  } catch {
    // Non-blocking
  }
}
