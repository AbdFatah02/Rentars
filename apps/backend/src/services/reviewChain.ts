/**
 * On-chain review submission outcomes (#1170).
 *
 * A review is written off-chain first. Its on-chain commitment is then submitted
 * through a chain adapter, and the transaction outcome is recorded on the review.
 * This module owns the rules for turning a submission attempt into a database
 * update, so the off-chain record and moderation state are never affected by chain
 * results:
 *
 * - A failed submission is recorded as `failed` with no transaction hash.
 * - A submitted transaction is `confirmed` only when the chain reports SUCCESS.
 * - A transaction that is still pending, or whose status cannot be read, is
 *   `pending`. It is never labelled verified, and it keeps its hash so a retry
 *   checks the existing transaction before submitting anything new.
 * - A transaction the chain reports as FAILED is `failed`. A retry may then submit
 *   again, because the earlier transaction did not record anything.
 *
 * Only on-chain columns are ever written here. Moderation status, visibility and
 * the off-chain content are left to their owners.
 */

export type ReviewChainStatus = 'pending' | 'confirmed' | 'failed' | 'unknown';

export interface ReviewCommitmentSubmission {
  reviewId: string;
  /** Privacy-safe commitment (hash). Never the review content. */
  commitment: string;
  nonce: string;
  network: string;
}

/** Adapter to the review contract. Implementations hold the signing and RPC details. */
export interface ReviewChainAdapter {
  /** Submit the commitment. Resolves with the transaction hash, or throws if the network rejects it. */
  submitCommitment(params: ReviewCommitmentSubmission): Promise<{ txHash: string }>;
  /** Read the final status of a previously submitted transaction. */
  getTransactionStatus(txHash: string, network: string): Promise<ReviewChainStatus>;
}

/** Raised when no chain adapter is configured, so submission fails closed. */
export class ReviewChainNotConfiguredError extends Error {
  constructor() {
    super('On-chain review submission is not configured');
    this.name = 'ReviewChainNotConfiguredError';
  }
}

const unconfiguredAdapter: ReviewChainAdapter = {
  async submitCommitment() {
    throw new ReviewChainNotConfiguredError();
  },
  async getTransactionStatus() {
    return 'unknown';
  },
};

let activeAdapter: ReviewChainAdapter = unconfiguredAdapter;

/** Install the chain adapter (or reset to the fail-closed default with `null`). */
export function setReviewChainAdapter(adapter: ReviewChainAdapter | null): void {
  activeAdapter = adapter ?? unconfiguredAdapter;
}

export function getReviewChainAdapter(): ReviewChainAdapter {
  return activeAdapter;
}

/** Column updates for the on-chain linkage of a review. */
export interface OnChainRecordUpdate {
  on_chain_status: 'pending' | 'confirmed' | 'failed';
  on_chain_tx_hash?: string;
  on_chain_error: string | null;
  on_chain_confirmed_at?: string;
  reconciliation_status: 'pending' | 'matched' | 'unmatched';
}

function failedUpdate(message: string, txHash?: string): OnChainRecordUpdate {
  return {
    on_chain_status: 'failed',
    ...(txHash ? { on_chain_tx_hash: txHash } : {}),
    on_chain_error: message,
    reconciliation_status: 'unmatched',
  };
}

/**
 * Map a transaction's chain status to the on-chain columns. Anything other than a
 * confirmed SUCCESS is kept as pending or failed, never verified.
 */
export function outcomeForStatus(
  txHash: string,
  status: ReviewChainStatus,
  now: Date = new Date()
): OnChainRecordUpdate {
  switch (status) {
    case 'confirmed':
      return {
        on_chain_status: 'confirmed',
        on_chain_tx_hash: txHash,
        on_chain_error: null,
        on_chain_confirmed_at: now.toISOString(),
        reconciliation_status: 'matched',
      };
    case 'failed':
      return failedUpdate('Review transaction failed on-chain', txHash);
    default:
      // 'pending' and 'unknown' both stay pending, never verified.
      return {
        on_chain_status: 'pending',
        on_chain_tx_hash: txHash,
        on_chain_error: status === 'unknown' ? 'Transaction status not yet available' : null,
        reconciliation_status: 'pending',
      };
  }
}

/**
 * Resolve the status of a transaction that already exists. Read errors are treated
 * as `unknown`, which keeps the review pending rather than failed or verified.
 */
export async function resolveTransaction(
  txHash: string,
  network: string,
  adapter: ReviewChainAdapter = activeAdapter
): Promise<OnChainRecordUpdate> {
  let status: ReviewChainStatus;
  try {
    status = await adapter.getTransactionStatus(txHash, network);
  } catch {
    status = 'unknown';
  }
  return outcomeForStatus(txHash, status);
}

/**
 * Submit a commitment and record what happened. A rejected submission yields a
 * `failed` update with no hash. An accepted one is resolved by its status.
 */
export async function submitCommitmentAndResolve(
  submission: ReviewCommitmentSubmission,
  adapter: ReviewChainAdapter = activeAdapter
): Promise<OnChainRecordUpdate> {
  let txHash: string;
  try {
    const result = await adapter.submitCommitment(submission);
    if (!result?.txHash) throw new Error('Review contract did not return a transaction hash');
    txHash = result.txHash;
  } catch (err) {
    return failedUpdate(err instanceof Error ? err.message : 'On-chain submission failed');
  }
  return resolveTransaction(txHash, submission.network, adapter);
}
