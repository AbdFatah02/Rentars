/**
 * Backend client for the Review Soroban contract.
 *
 * ABI reference: apps/contracts/review_abi.json
 *
 * This module wraps the @stellar/stellar-sdk contract invocation API and
 * provides typed methods that mirror every function in the ABI.
 */

import {
  Contract,
  Keypair,
  Networks,
  rpc,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import type {
  Review,
  ReviewCommitment,
  SubmitReviewCommitmentParams,
  SubmitReviewCommitmentResult,
  SubmitReviewParams,
  TransactionConfirmation,
} from './types.js';

// ─── Errors ──────────────────────────────────────────────────────────────────

/**
 * Raised when a review commitment cannot be submitted because the underlying
 * relationship is not eligible (e.g. the booking is not completed, the
 * reviewer is not a participant, or the property does not match).
 *
 * This is a permanent failure: retrying the same request will not succeed.
 */
export class ReviewEligibilityError extends Error {
  readonly code: string;

  constructor(message: string, code = 'REVIEW_INELIGIBLE') {
    super(message);
    this.name = 'ReviewEligibilityError';
    this.code = code;
  }
}

/**
 * Raised when a review commitment for the same eligible relationship has
 * already been anchored on-chain (or is already known to the client).
 *
 * This is a permanent failure: the caller should reconcile with the existing
 * review instead of resubmitting.
 */
export class DuplicateReviewError extends Error {
  readonly code = 'REVIEW_DUPLICATE';
  readonly existingCommitment: string | null;

  constructor(message: string, existingCommitment: string | null = null) {
    super(message);
    this.name = 'DuplicateReviewError';
    this.existingCommitment = existingCommitment;
  }
}

/**
 * Raised when a review submission fails permanently on-chain (e.g. the
 * contract rejects the operation). Transient/pending states are reported via
 * the returned status instead of throwing.
 */
export class ReviewSubmissionError extends Error {
  readonly code: string;
  readonly txHash: string | null;

  constructor(message: string, code = 'REVIEW_SUBMISSION_FAILED', txHash: string | null = null) {
    super(message);
    this.name = 'ReviewSubmissionError';
    this.code = code;
    this.txHash = txHash;
  }
}

/**
 * Optional server-side eligibility check injected into the client. It must
 * resolve to `true` only when the reviewer is an eligible participant of a
 * completed booking for the given property and no review has been recorded
 * for that relationship yet.
 */
export type ReviewEligibilityCheck = (
  params: SubmitReviewCommitmentParams,
) => Promise<boolean> | boolean;

// ─── ABI metadata (sourced from review_abi.json) ─────────────────────────────
const ABI_VERSION = '0.1.0';
const CONTRACT_NAME = 'review-contract';

// ─── Pagination limits ───────────────────────────────────────────────────────

/**
 * Maximum number of review IDs the contract will return in a single page.
 * Chosen to stay well within Soroban CPU/memory limits for a single
 * simulation; the contract enforces the same cap.
 */
export const MAX_REVIEW_PAGE_SIZE = 50;

/** A single bounded page of review IDs plus the cursor for the next page. */
export interface ReviewIdPage {
  /** Review IDs in deterministic (ascending) order. */
  ids: bigint[];
  /**
   * Cursor to pass as `start` for the next page, or `null` when the
   * collection has been fully traversed.
   */
  nextCursor: bigint | null;
}

// ─── Client ──────────────────────────────────────────────────────────────────

export class ReviewClient {
  private readonly contract: Contract;
  private readonly server: rpc.Server;
  private readonly networkPassphrase: string;
  private readonly eligibilityCheck?: ReviewEligibilityCheck;

  constructor(
    contractId: string,
    rpcUrl: string,
    networkPassphrase: string = Networks.TESTNET,
    options: { eligibilityCheck?: ReviewEligibilityCheck } = {},
  ) {
    this.contract = new Contract(contractId);
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
    this.networkPassphrase = networkPassphrase;
    this.eligibilityCheck = options.eligibilityCheck;
  }

  // ── Read-only queries ─────────────────────────────────────────────────────

  /**
   * Retrieve a review by its global ID.
   *
   * ABI: get_review(id: u64) -> Review
   */
  async getReview(id: bigint): Promise<Review> {
    const result = await this.simulateReadOnly('get_review', [
      nativeToScVal(id, { type: 'u64' }),
    ]);
    return scValToNative(result) as Review;
  }

  /**
   * Return a bounded page of review IDs submitted for a given reviewee.
   *
   * ABI: get_reviews_for_user_paged(reviewee: Address, start: u64, limit: u32)
   *        -> Vec<u64>
   *
   * `start` is an exclusive keyset cursor: the first returned ID is strictly
   * greater than `start`. Pass `0n` to begin from the start of the collection.
   * `limit` is clamped to [1, MAX_REVIEW_PAGE_SIZE].
   *
   * `nextCursor` is `null` when fewer than `limit` IDs were returned, meaning
   * the collection has been fully traversed.
   */
  async getReviewsForUserPage(
    reviewee: string,
    start: bigint = 0n,
    limit: number = MAX_REVIEW_PAGE_SIZE,
  ): Promise<ReviewIdPage> {
    if (start < 0n) {
      throw new RangeError(`Cursor must be non-negative, got ${start}`);
    }
    const pageSize = Math.min(
      Math.max(Math.trunc(limit), 1),
      MAX_REVIEW_PAGE_SIZE,
    );

    const result = await this.simulateReadOnly('get_reviews_for_user_paged', [
      nativeToScVal(reviewee, { type: 'address' }),
      nativeToScVal(start, { type: 'u64' }),
      nativeToScVal(pageSize, { type: 'u32' }),
    ]);
    const native = scValToNative(result) as (number | string)[];
    const ids = native.map((v) => BigInt(v));

    const nextCursor =
      ids.length < pageSize ? null : ids[ids.length - 1] ?? null;

    return { ids, nextCursor };
  }

  /**
   * Iterate over every review ID for a reviewee using bounded pages.
   *
   * Yields IDs in deterministic ascending order with no duplicates or gaps.
   * Each page is fetched lazily, so callers can stop early without paying for
   * the remainder of the collection.
   */
  async *iterateReviewsForUser(
    reviewee: string,
    pageSize: number = MAX_REVIEW_PAGE_SIZE,
  ): AsyncGenerator<bigint, void, undefined> {
    let cursor = 0n;
    for (;;) {
      const page = await this.getReviewsForUserPage(reviewee, cursor, pageSize);
      for (const id of page.ids) {
        yield id;
      }
      if (page.nextCursor === null) {
        return;
      }
      cursor = page.nextCursor;
    }
  }

  /**
   * Collect the complete review history for a reviewee by paging internally.
   *
   * Prefer {@link iterateReviewsForUser} for large histories; this helper is
   * provided for callers that need the full list in memory.
   */
  async getAllReviewsForUser(
    reviewee: string,
    pageSize: number = MAX_REVIEW_PAGE_SIZE,
  ): Promise<bigint[]> {
    const all: bigint[] = [];
    for await (const id of this.iterateReviewsForUser(reviewee, pageSize)) {
      all.push(id);
    }
    return all;
  }

  /**
   * Return the average rating for a reviewee scaled by 100.
   *
   * ABI: get_reputation(reviewee: Address) -> u32
   *
   * Returns 0 if no reviews exist. Divide by 100 to get the decimal average
   * (e.g. 450 → 4.50 stars).
   */
  async getReputation(reviewee: string): Promise<number> {
    const result = await this.simulateReadOnly('get_reputation', [
      nativeToScVal(reviewee, { type: 'address' }),
    ]);
    return scValToNative(result) as number;
  }

  /**
   * Return the total number of reviews ever submitted.
   *
   * ABI: review_count() -> u64
   */
  async reviewCount(): Promise<bigint> {
    const result = await this.simulateReadOnly('review_count', []);
    return BigInt(scValToNative(result) as number | string);
  }

  /**
   * Look up an on-chain review reference by its commitment hash.
   *
   * ABI: get_review_by_commitment(commitment: BytesN<32>) -> Option<ReviewCommitment>
   *
   * Returns `null` when no review has been anchored for the given commitment.
   * Only the commitment and non-sensitive identifiers are ever stored on-chain;
   * the raw review content is never published.
   */
  async getReviewByCommitment(commitment: string): Promise<ReviewCommitment | null> {
    const commitmentBytes = this.parseCommitment(commitment);
    const result = await this.simulateReadOnly('get_review_by_commitment', [
      nativeToScVal(commitmentBytes, { type: 'bytes' }),
    ]);

    const native = scValToNative(result);
    if (native === null || native === undefined) {
      return null;
    }

    return native as ReviewCommitment;
  }

  // ── State-changing operations ─────────────────────────────────────────────

  /**
   * Build the XDR operation for submit_review.
   *
   * ABI: submit_review(reviewer, reviewee, rating, comment) -> u64
   *
   * The caller is responsible for wrapping in a transaction, signing with
   * the reviewer's keypair, and submitting via the Stellar network.
   *
   * Constraints enforced on-chain:
   *   - rating must be 1–5 inclusive
   *   - reviewer may only review each reviewee once
   */
  buildSubmitReview(params: SubmitReviewParams): xdr.Operation {
    if (params.rating < 1 || params.rating > 5) {
      throw new RangeError(
        `Rating must be between 1 and 5 inclusive, got ${params.rating}`,
      );
    }

    return this.contract.call(
      'submit_review',
      nativeToScVal(params.reviewer, { type: 'address' }),
      nativeToScVal(params.reviewee, { type: 'address' }),
      nativeToScVal(params.rating, { type: 'u32' }),
      nativeToScVal(params.comment, { type: 'string' }),
    );
  }

  /**
   * Build the XDR operation for submit_review_commitment.
   *
   * ABI: submit_review_commitment(
   *   reviewer: Address,
   *   commitment: BytesN<32>,
   *   booking_id: String,
   *   property_id: String,
   *   nonce: BytesN<32>,
   * ) -> u64
   *
   * Only the privacy-safe commitment and non-sensitive identifiers are passed
   * to the contract. Raw review text, ratings and personal data must never be
   * included here.
   */
  buildSubmitReviewCommitment(
    params: SubmitReviewCommitmentParams,
  ): xdr.Operation {
    this.assertCommitmentParams(params);

    return this.contract.call(
      'submit_review_commitment',
      nativeToScVal(params.reviewer, { type: 'address' }),
      nativeToScVal(this.parseCommitment(params.commitment), { type: 'bytes' }),
      nativeToScVal(params.bookingId, { type: 'string' }),
      nativeToScVal(params.propertyId, { type: 'string' }),
      nativeToScVal(this.parseCommitment(params.nonce), { type: 'bytes' }),
    );
  }

  /**
   * Submit a review commitment on-chain and wait for confirmation.
   *
   * The caller supplies a signed transaction envelope (built from
   * `buildSubmitReviewCommitment`) so that signing stays with the reviewer's
   * keypair. Returns the transaction hash, ledger and confirmation status.
   *
   * A failed or pending transaction is reported as such; it never implies the
   * off-chain review is verified.
   */
  async submitReviewCommitment(
    params: SubmitReviewCommitmentParams,
    signedEnvelopeXdr: string,
  ): Promise<SubmitReviewCommitmentResult> {
    this.assertCommitmentParams(params);

    // Guard against forged or duplicate submissions before touching the
    // network. Eligibility is derived server-side from completed bookings,
    // never from values supplied by the review request.
    await this.assertEligible(params);

    const envelope = TransactionBuilder.fromXDR(
      signedEnvelopeXdr,
      this.networkPassphrase,
    );

    const sendResponse = await this.server.sendTransaction(envelope);
    const txHash = sendResponse.hash;

    if (sendResponse.status === 'ERROR') {
      throw new ReviewSubmissionError(
        `Review commitment submission rejected by the network: ${txHash}`,
        'REVIEW_SUBMISSION_REJECTED',
        txHash,
      );
    }

    const confirmation = await this.waitForConfirmation(txHash);

    if (confirmation.status === 'failed') {
      throw new ReviewSubmissionError(
        `Review commitment transaction failed on-chain: ${txHash}`,
        'REVIEW_SUBMISSION_FAILED',
        txHash,
      );
    }

    return {
      txHash,
      ledger: confirmation.ledger,
      status: confirmation.status,
      commitment: params.commitment,
    };
  }

  /**
   * Reconcile a legacy review that was anchored before eligibility rules were
   * enforced. Returns the existing on-chain commitment when present so callers
   * can surface it instead of attempting a duplicate submission.
   */
  async reconcileLegacyReview(
    commitment: string,
  ): Promise<ReviewCommitment | null> {
    return this.getReviewByCommitment(commitment);
  }

  /**
   * Poll the RPC until the transaction is confirmed (SUCCESS), fails
   * (FAILED) or the polling budget is exhausted (NOT_FOUND).
   *
   * Pending transactions are never treated as confirmed.
   */
  async waitForConfirmation(
    txHash: string,
    options: { attempts?: number; intervalMs?: number } = {},
  ): Promise<TransactionConfirmation> {
    const attempts = options.attempts ?? 20;
    const intervalMs = options.intervalMs ?? 1_500;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const response = await this.server.getTransaction(txHash);

      if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          txHash,
          ledger: response.ledger,
          status: 'confirmed',
        };
      }

      if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
        return {
          txHash,
          ledger: response.ledger ?? null,
          status: 'failed',
        };
      }

      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }

    return { txHash, ledger: null, status: 'pending' };
  }

  // ── Internal helpers ──────────────────────────────────────────────────────

  /**
   * Validate the shape of commitment submission parameters before any
   * network or eligibility work is performed.
   */
  private assertCommitmentParams(params: SubmitReviewCommitmentParams): void {
    if (!params.reviewer) {
      throw new ReviewEligibilityError('Reviewer address is required', 'REVIEW_INVALID_PARAMS');
    }
    if (!params.bookingId) {
      throw new ReviewEligibilityError('Booking id is required', 'REVIEW_INVALID_PARAMS');
    }
    if (!params.propertyId) {
      throw new ReviewEligibilityError('Property id is required', 'REVIEW_INVALID_PARAMS');
    }
    this.parseCommitment(params.commitment);
    this.parseCommitment(params.nonce);
  }

  /**
   * Enforce eligibility and uniqueness before submitting a commitment.
   *
   * - Runs the injected server-side eligibility check (participant, terminal
   *   booking status, policy window) when configured.
   * - Rejects commitments that are already anchored on-chain, preventing
   *   duplicate submissions for the same relationship.
   */
  private async assertEligible(params: SubmitReviewCommitmentParams): Promise<void> {
    if (this.eligibilityCheck) {
      const eligible = await this.eligibilityCheck(params);
      if (!eligible) {
        throw new ReviewEligibilityError(
          'Reviewer is not eligible to review this booking/property',
        );
      }
    }

    const existing = await this.getReviewByCommitment(params.commitment);
    if (existing !== null) {
      throw new DuplicateReviewError(
        'A review commitment for this relationship has already been submitted',
        params.commitment,
      );
    }
  }

  /**
   * Normalise a hex commitment/nonce string into raw bytes.
   *
   * Accepts an optional `0x` prefix and requires exactly 32 bytes so that the
   * value maps to the contract's BytesN<32> type.
   */
  private parseCommitment(value: string): Buffer {
    const hex = value.startsWith('0x') ? value.slice(2) : value;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new RangeError(
        'Commitment and nonce must be 32-byte hex strings (64 hex characters)',
      );
    }
    return Buffer.from(hex, 'hex');
  }

  /**
   * Simulate a read-only contract call and return the result ScVal.
   */
  private async simulateReadOnly(
    method: string,
    args: xdr.ScVal[],
  ): Promise<xdr.ScVal> {
    const sourceAccount = await this.server.getAccount(
      process.env.STELLAR_SOURCE_ACCOUNT ||
        'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
    );

    const tx = new TransactionBuilder(sourceAccount, {
      fee: '100',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const simResult = await this.server.simulateTransaction(tx);

    if (rpc.Api.isSimulationError(simResult)) {
      throw new Error(
        `Contract simulation failed [${CONTRACT_NAME}@${ABI_VERSION}::${method}]: ${simResult.error}`,
      );
    }

    const successResult = simResult as rpc.Api.SimulateTransactionSuccessResponse;
    if (!successResult.result?.retval) {
      throw new Error(`No return value from ${method}`);
    }

    return successResult.result.retval;
  }
}
