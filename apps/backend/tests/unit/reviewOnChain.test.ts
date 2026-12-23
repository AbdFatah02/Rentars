/**
 * Unit tests for on-chain review linkage (#1170).
 *
 * A fake `reviews` table and a scripted chain adapter let the tests show that:
 * - a chain outcome never changes off-chain moderation state;
 * - only a SUCCESS status is labelled confirmed;
 * - a recorded transaction is never duplicated while pending or unreadable;
 * - a failed chain transaction is retry-safe.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test';

// Env validation requires well-formed Stellar contract IDs (C + 55 base32 chars).
const CONTRACT_ID = `C${'A'.repeat(55)}`;
process.env.PROPERTY_LISTING_CONTRACT_ID ??= CONTRACT_ID;
process.env.BOOKING_CONTRACT_ID ??= CONTRACT_ID;

// ── In-memory reviews table ──────────────────────────────────────────────────

type Row = Record<string, any>;
const db: { reviews: Row[] } = { reviews: [] };

class FakeReviewsQuery implements PromiseLike<{ data: any; error: { message: string } | null }> {
  private filters: Array<[string, unknown]> = [];
  private patch: Row | null = null;

  select() {
    return this;
  }
  update(patch: Row) {
    this.patch = patch;
    return this;
  }
  eq(col: string, value: unknown) {
    this.filters.push([col, value]);
    return this;
  }
  single() {
    return this.exec();
  }
  then<TR1 = unknown, TR2 = never>(
    onfulfilled?: ((value: any) => TR1 | PromiseLike<TR1>) | null,
    onrejected?: ((reason: unknown) => TR2 | PromiseLike<TR2>) | null
  ): PromiseLike<TR1 | TR2> {
    return this.exec().then(onfulfilled, onrejected);
  }

  private async exec() {
    const rows = db.reviews.filter((r) => this.filters.every(([c, v]) => r[c] === v));
    if (this.patch) {
      for (const row of rows) Object.assign(row, this.patch);
    }
    const row = rows[0];
    return { data: row ? { ...row } : null, error: row ? null : { message: 'not found' } };
  }
}

mock.module('../../src/config/supabase.js', () => ({
  supabase: { from: () => new FakeReviewsQuery() },
}));

mock.module('../../src/services/cache.service.js', () => ({
  del: mock(async () => {}),
}));

const { outcomeForStatus, resolveTransaction, submitCommitmentAndResolve, setReviewChainAdapter } =
  await import('../../src/services/reviewChain.js');
const { retryOnChainSubmission } = await import('../../src/services/review.service.js');

// ── Scripted chain adapter ───────────────────────────────────────────────────

type Status = 'pending' | 'confirmed' | 'failed' | 'unknown' | 'throw';

function scriptedAdapter(
  opts: { submit?: 'ok' | 'reject'; status?: Status; txHash?: string } = {}
) {
  const calls = { submit: 0, status: 0 };
  const txHash = opts.txHash ?? `tx-${Math.random().toString(36).slice(2, 10)}`;
  return {
    calls,
    adapter: {
      async submitCommitment() {
        calls.submit += 1;
        if (opts.submit === 'reject') throw new Error('network rejected');
        return { txHash };
      },
      async getTransactionStatus() {
        calls.status += 1;
        if (opts.status === 'throw') throw new Error('rpc unavailable');
        return opts.status ?? 'confirmed';
      },
    },
  };
}

function review(overrides: Row = {}): Row {
  return {
    id: 'rev-1',
    booking_id: 'b-1',
    reviewer_id: 'u-1',
    rating: 5,
    moderation_status: 'approved',
    visibility: 'visible',
    on_chain_status: 'pending',
    on_chain_commitment: 'c0ffee',
    on_chain_nonce: 'n-1',
    on_chain_network: 'testnet',
    on_chain_tx_hash: null,
    on_chain_retry_count: 0,
    ...overrides,
  };
}

beforeEach(() => {
  db.reviews = [];
  setReviewChainAdapter(null);
});

// ── Outcome rules ────────────────────────────────────────────────────────────

describe('outcomeForStatus', () => {
  it('labels only a SUCCESS transaction as confirmed', () => {
    const update = outcomeForStatus('tx-1', 'confirmed', new Date('2026-06-01T00:00:00Z'));
    expect(update).toMatchObject({
      on_chain_status: 'confirmed',
      on_chain_tx_hash: 'tx-1',
      on_chain_error: null,
      reconciliation_status: 'matched',
    });
  });

  it('keeps a pending transaction pending, with its hash, and never verified', () => {
    const update = outcomeForStatus('tx-2', 'pending');
    expect(update.on_chain_status).toBe('pending');
    expect(update.on_chain_tx_hash).toBe('tx-2');
    expect(update.on_chain_confirmed_at).toBeUndefined();
  });

  it('keeps an unreadable transaction pending, not failed and not verified', () => {
    const update = outcomeForStatus('tx-3', 'unknown');
    expect(update.on_chain_status).toBe('pending');
    expect(update.on_chain_error).toBeTruthy();
  });

  it('records a chain FAILED transaction as failed and unmatched', () => {
    const update = outcomeForStatus('tx-4', 'failed');
    expect(update).toMatchObject({
      on_chain_status: 'failed',
      reconciliation_status: 'unmatched',
      on_chain_tx_hash: 'tx-4',
    });
  });
});

describe('submitCommitmentAndResolve', () => {
  it('records a rejected submission as failed with no transaction hash', async () => {
    const { adapter } = scriptedAdapter({ submit: 'reject' });
    const update = await submitCommitmentAndResolve(
      { reviewId: 'r', commitment: 'c', nonce: 'n', network: 'testnet' },
      adapter
    );
    expect(update.on_chain_status).toBe('failed');
    expect(update.on_chain_tx_hash).toBeUndefined();
    expect(update.on_chain_error).toBe('network rejected');
  });

  it('fails closed when no adapter is configured', async () => {
    const update = await submitCommitmentAndResolve({
      reviewId: 'r',
      commitment: 'c',
      nonce: 'n',
      network: 'testnet',
    });
    expect(update.on_chain_status).toBe('failed');
    expect(update.on_chain_error).toContain('not configured');
  });

  it('keeps a submitted transaction pending when its status cannot be read', async () => {
    const { adapter } = scriptedAdapter({ status: 'throw', txHash: 'tx-x' });
    const update = await resolveTransaction('tx-x', 'testnet', adapter);
    expect(update.on_chain_status).toBe('pending');
    expect(update.on_chain_tx_hash).toBe('tx-x');
  });
});

// ── Retry safety through retryOnChainSubmission ──────────────────────────────

describe('retryOnChainSubmission', () => {
  it('returns a confirmed review unchanged and never calls the chain', async () => {
    db.reviews = [review({ on_chain_status: 'confirmed', on_chain_tx_hash: 'tx-ok' })];
    const { adapter, calls } = scriptedAdapter();
    setReviewChainAdapter(adapter);

    const result = await retryOnChainSubmission('rev-1');

    expect(result.success).toBe(true);
    expect(result.data?.on_chain_status).toBe('confirmed');
    expect(calls.submit + calls.status).toBe(0);
  });

  it('submits once and records confirmation, leaving moderation untouched', async () => {
    db.reviews = [review()];
    const { adapter, calls } = scriptedAdapter({ status: 'confirmed', txHash: 'tx-new' });
    setReviewChainAdapter(adapter);

    const result = await retryOnChainSubmission('rev-1');

    expect(calls.submit).toBe(1);
    expect(result.data).toMatchObject({
      on_chain_status: 'confirmed',
      on_chain_tx_hash: 'tx-new',
      moderation_status: 'approved',
      visibility: 'visible',
    });
  });

  it('does not resubmit while a recorded transaction is still pending (delayed confirmation)', async () => {
    db.reviews = [review({ on_chain_tx_hash: 'tx-slow' })];
    const { adapter, calls } = scriptedAdapter({ status: 'pending' });
    setReviewChainAdapter(adapter);

    const result = await retryOnChainSubmission('rev-1');

    expect(calls.submit).toBe(0);
    expect(result.data?.on_chain_status).toBe('pending');
    expect(result.data?.on_chain_tx_hash).toBe('tx-slow');
  });

  it('promotes a delayed transaction to confirmed on a later retry, without resubmitting', async () => {
    db.reviews = [review({ on_chain_tx_hash: 'tx-slow' })];
    const { adapter, calls } = scriptedAdapter({ status: 'confirmed' });
    setReviewChainAdapter(adapter);

    const result = await retryOnChainSubmission('rev-1');

    expect(calls.submit).toBe(0);
    expect(result.data?.on_chain_status).toBe('confirmed');
  });

  it('does not duplicate a transaction whose status cannot be read', async () => {
    db.reviews = [review({ on_chain_tx_hash: 'tx-unknown' })];
    const { adapter, calls } = scriptedAdapter({ status: 'throw' });
    setReviewChainAdapter(adapter);

    const result = await retryOnChainSubmission('rev-1');

    expect(calls.submit).toBe(0);
    expect(result.data?.on_chain_status).toBe('pending');
  });

  it('allows a resubmission only after the chain reports the earlier transaction as failed', async () => {
    db.reviews = [review({ on_chain_tx_hash: 'tx-dead' })];
    const { adapter, calls } = scriptedAdapter({ status: 'failed', txHash: 'tx-retry' });
    setReviewChainAdapter(adapter);

    const result = await retryOnChainSubmission('rev-1');

    expect(calls.submit).toBe(1);
    expect(result.data?.on_chain_tx_hash).toBe('tx-retry');
    expect(result.data?.on_chain_status).toBe('failed');
  });

  it('keeps repeated retries of a pending submission to one on-chain transaction', async () => {
    db.reviews = [review()];
    const { adapter, calls } = scriptedAdapter({ status: 'pending', txHash: 'tx-once' });
    setReviewChainAdapter(adapter);

    await retryOnChainSubmission('rev-1');
    await retryOnChainSubmission('rev-1');
    await retryOnChainSubmission('rev-1');

    expect(calls.submit).toBe(1);
  });

  it('a failed submission leaves off-chain moderation accurate and is retry-safe', async () => {
    db.reviews = [review({ moderation_status: 'pending' })];
    const failing = scriptedAdapter({ submit: 'reject' });
    setReviewChainAdapter(failing.adapter);

    const first = await retryOnChainSubmission('rev-1');
    expect(first.data).toMatchObject({ on_chain_status: 'failed', moderation_status: 'pending' });

    const recovering = scriptedAdapter({ status: 'confirmed', txHash: 'tx-good' });
    setReviewChainAdapter(recovering.adapter);
    const second = await retryOnChainSubmission('rev-1');
    expect(recovering.calls.submit).toBe(1);
    expect(second.data).toMatchObject({
      on_chain_status: 'confirmed',
      moderation_status: 'pending',
    });
  });
});
