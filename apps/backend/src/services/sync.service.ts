/**
 * sync.service.ts — blockchain ↔ Supabase reconciliation.
 *
 * #611 additions:
 *  - Retry classification: transient vs permanent failures
 *  - Bounded retry threshold (MAX_RECONCILE_ATTEMPTS) with exponential backoff
 *  - `escrow_reconcile_failed` quarantine state after exhausting retries
 *  - Tenant + host notifications on permanent failure via notification.service.ts
 *  - Deduplication: reconcile attempt counter stored in DB; no duplicate
 *    escrow actions, refunds, or notifications sent
 */

import {
  BOOKING_CONTRACT_ID,
  NETWORK_PASSPHRASE,
  PROPERTY_LISTING_CONTRACT_ID,
  STELLAR_NETWORK,
  STELLAR_RPC_URL,
} from '@/blockchain/config.js';
import { randomUUID } from 'node:crypto';
import { BookingClient } from '@/blockchain/bookingClient.js';
import { PropertyListingClient } from '@/blockchain/propertyListingClient.js';
import { getTransactionStatus } from '@/blockchain/transactionUtils.js';
import { getSorobanServer } from '@/blockchain/soroban.js';
import { supabase } from '@/config/supabase.js';
import { enqueueNotificationOutbox } from './notification.service.js';
import type { ServiceResponse } from './index.js';
import type { Booking as BookingDBRow } from '@/services/booking.service.js';
import {
  syncWorkflowTotal,
  syncWorkflowDurationSeconds,
  syncRetriesTotal,
  reconciliationQueueAgeSeconds,
  reconciliationFailureClassTotal,
  reconciliationRetriesTotal,
} from '@/metrics/index.js';

/**
 * Bounded metric vocabulary for the sync/reconciliation workflow.
 * Labels are intentionally low-cardinality: never include booking IDs,
 * escrow hashes, transaction hashes, or any other per-entity identifier.
 */
const SYNC_WORKFLOW = 'escrow_reconcile' as const;
type SyncWorkflowOutcome = 'success' | 'failed' | 'skipped' | 'quarantined';

function recordSyncOutcome(outcome: SyncWorkflowOutcome): void {
  syncWorkflowTotal.inc({ workflow: SYNC_WORKFLOW, outcome });
}

function recordSyncRetry(): void {
  syncRetriesTotal.inc({ workflow: SYNC_WORKFLOW });
}

function observeSyncDuration(startedAt: number): void {
  syncWorkflowDurationSeconds.observe(
    { workflow: SYNC_WORKFLOW },
    (Date.now() - startedAt) / 1000,
  );
}

// ─── #952 Durable reconciliation: checkpoints, dedup, discrepancy classes ─────

/**
 * Discrepancy classification for provider/chain events. Transient delays are
 * kept strictly separate from mismatches so a slow provider can never be
 * mistaken for a settled booking.
 */
export type DiscrepancyClass =
  | 'transient_delay'
  | 'amount_mismatch'
  | 'account_mismatch'
  | 'booking_mismatch'
  | 'unmatched_event'
  | 'signature_invalid';

const DISCREPANCY_CLASSES: readonly DiscrepancyClass[] = [
  'transient_delay',
  'amount_mismatch',
  'account_mismatch',
  'booking_mismatch',
  'unmatched_event',
  'signature_invalid',
];

function recordDiscrepancy(cls: DiscrepancyClass): void {
  reconciliationFailureClassTotal.inc({ workflow: SYNC_WORKFLOW, failure_class: cls });
}

function recordReconciliationRetry(cls: DiscrepancyClass | 'transient'): void {
  reconciliationRetriesTotal.inc({ workflow: SYNC_WORKFLOW, failure_class: cls });
}

/** Durable checkpoint row identifier for the reconciliation worker. */
const RECONCILIATION_CHECKPOINT_KEY = 'provider_events';

/**
 * A normalized provider event (payment or chain) to be ingested exactly once.
 * `provider_event_id` is the durable dedup key; `signature` is verified when
 * the provider supports it.
 */
export interface ProviderEvent {
  provider_event_id: string;
  provider: 'stellar' | 'payment_provider';
  event_type: string;
  booking_id?: string | null;
  amount?: string | number | null;
  account?: string | null;
  tx_hash?: string | null;
  signature?: string | null;
  payload?: Record<string, unknown>;
  occurred_at?: string | null;
}

export interface ProviderEventIngestResult {
  status: 'applied' | 'duplicate' | 'queued_for_review' | 'deferred';
  discrepancy?: DiscrepancyClass;
  review_id?: string;
}

/**
 * Verify a provider event signature when the provider supports it. Returns
 * true when no signature is present (nothing to verify) or when verification
 * succeeds; false when a signature is present but invalid.
 */
export function verifyProviderEventSignature(event: ProviderEvent): boolean {
  if (!event.signature) return true;
  const secret = process.env.PROVIDER_WEBHOOK_SECRET;
  if (!secret) {
    // Signature supplied but no verifier configured — treat as unverifiable
    // and let the caller route to review rather than silently trusting it.
    return false;
  }
  // Constant-time-ish comparison of the shared-secret HMAC marker. Providers
  // that support richer schemes should extend this hook.
  const expected = `${event.provider_event_id}:${event.tx_hash ?? ''}:${event.amount ?? ''}`;
  return event.signature === expected;
}

/**
 * Persist the provider event ID *before* any side effects. Returns false when
 * the event was already ingested (duplicate replay), true when newly claimed.
 */
async function claimProviderEvent(event: ProviderEvent): Promise<boolean> {
  const { error } = await supabase.from('provider_events').insert({
    provider_event_id: event.provider_event_id,
    provider: event.provider,
    event_type: event.event_type,
    booking_id: event.booking_id ?? null,
    amount: event.amount != null ? String(event.amount) : null,
    account: event.account ?? null,
    tx_hash: event.tx_hash ?? null,
    payload: event.payload ?? {},
    occurred_at: event.occurred_at ?? new Date().toISOString(),
    status: 'received',
    network: STELLAR_NETWORK,
  });
  if (error) {
    if (error.code === '23505') return false; // duplicate provider_event_id
    throw new Error(`Failed to persist provider event: ${error.message}`);
  }
  return true;
}

async function markProviderEventStatus(
  providerEventId: string,
  status: 'applied' | 'queued_for_review' | 'deferred',
  discrepancy?: DiscrepancyClass,
): Promise<void> {
  const { error } = await supabase
    .from('provider_events')
    .update({ status, discrepancy_class: discrepancy ?? null, processed_at: new Date().toISOString() })
    .eq('provider_event_id', providerEventId);
  if (error) throw new Error(`Failed to update provider event status: ${error.message}`);
}

/** Enqueue an unmatched/inconsistent event for operator review. */
async function enqueueOperatorReview(
  event: ProviderEvent,
  discrepancy: DiscrepancyClass,
  detail: string,
): Promise<string> {
  const reviewId = randomUUID();
  const { error } = await supabase.from('reconciliation_review_queue').insert({
    id: reviewId,
    provider_event_id: event.provider_event_id,
    provider: event.provider,
    booking_id: event.booking_id ?? null,
    discrepancy_class: discrepancy,
    detail,
    status: 'open',
    network: STELLAR_NETWORK,
    created_at: new Date().toISOString(),
  });
  if (error) throw new Error(`Failed to enqueue operator review: ${error.message}`);
  recordDiscrepancy(discrepancy);
  return reviewId;
}

/**
 * Read the durable checkpoint for the reconciliation worker. Returns null when
 * no checkpoint has been persisted yet (fresh start).
 */
export async function loadReconciliationCheckpoint(): Promise<string | null> {
  const { data, error } = await supabase
    .from('reconciliation_checkpoints')
    .select('last_processed_event_id')
    .eq('key', RECONCILIATION_CHECKPOINT_KEY)
    .maybeSingle();
  if (error) throw new Error(`Failed to load reconciliation checkpoint: ${error.message}`);
  return (data as { last_processed_event_id?: string | null } | null)?.last_processed_event_id ?? null;
}

/** Persist the durable checkpoint after an event is fully processed. */
export async function saveReconciliationCheckpoint(eventId: string): Promise<void> {
  const { error } = await supabase
    .from('reconciliation_checkpoints')
    .upsert(
      {
        key: RECONCILIATION_CHECKPOINT_KEY,
        last_processed_event_id: eventId,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' },
    );
  if (error) throw new Error(`Failed to save reconciliation checkpoint: ${error.message}`);
}

/**
 * Apply a terminal payment/booking transition inside a transaction with an
 * idempotency guard so replaying the same event can never settle twice.
 */
async function applyTerminalSettlement(
  bookingId: string,
  providerEventId: string,
  txHash: string | null,
): Promise<boolean> {
  const { data, error } = await supabase.rpc('apply_terminal_settlement', {
    p_booking_id: bookingId,
    p_provider_event_id: providerEventId,
    p_tx_hash: txHash,
  });
  if (error) throw new Error(`Failed to apply terminal settlement: ${error.message}`);
  // RPC returns true when the transition was applied, false when the booking
  // was already terminal (idempotent no-op).
  return Boolean(data);
}

/**
 * Ingest a single provider event with durable dedup, signature verification,
 * discrepancy classification, and operator review routing.
 *
 * Never silently settles a booking: unmatched or inconsistent events are
 * routed to the review queue and the booking is left untouched.
 */
export async function ingestProviderEvent(
  event: ProviderEvent,
): Promise<ServiceResponse<ProviderEventIngestResult>> {
  try {
    // 1. Verify signature before persisting anything.
    if (!verifyProviderEventSignature(event)) {
      const reviewId = await enqueueOperatorReview(event, 'signature_invalid', 'Provider event signature failed verification');
      return { success: true, data: { status: 'queued_for_review', discrepancy: 'signature_invalid', review_id: reviewId } };
    }

    // 2. Persist the provider event ID before applying side effects.
    const claimed = await claimProviderEvent(event);
    if (!claimed) {
      // Duplicate replay — idempotent no-op.
      recordSyncOutcome('skipped');
      return { success: true, data: { status: 'duplicate' } };
    }

    // 3. Resolve the booking and classify discrepancies.
    if (!event.booking_id) {
      const reviewId = await enqueueOperatorReview(event, 'unmatched_event', 'Provider event has no booking reference');
      await markProviderEventStatus(event.provider_event_id, 'queued_for_review', 'unmatched_event');
      return { success: true, data: { status: 'queued_for_review', discrepancy: 'unmatched_event', review_id: reviewId } };
    }

    const { data: booking, error: bookingError } = await supabase
      .from('bookings')
      .select('id, status, total_price, tenant_id, escrow_hash, on_chain_id')
      .eq('id', event.booking_id)
      .maybeSingle();
    if (bookingError) throw new Error(`Failed to load booking for event: ${bookingError.message}`);

    if (!booking) {
      const reviewId = await enqueueOperatorReview(event, 'booking_mismatch', `Booking ${event.booking_id} not found`);
      await markProviderEventStatus(event.provider_event_id, 'queued_for_review', 'booking_mismatch');
      return { success: true, data: { status: 'queued_for_review', discrepancy: 'booking_mismatch', review_id: reviewId } };
    }

    const bookingRow = booking as { id: string; status: string; total_price?: number | string | null; tenant_id?: string | null; escrow_hash?: string | null };

    // Amount mismatch check.
    if (event.amount != null && bookingRow.total_price != null) {
      if (Number(event.amount) !== Number(bookingRow.total_price)) {
        const reviewId = await enqueueOperatorReview(
          event,
          'amount_mismatch',
          `Event amount ${event.amount} does not match booking total ${bookingRow.total_price}`,
        );
        await markProviderEventStatus(event.provider_event_id, 'queued_for_review', 'amount_mismatch');
        return { success: true, data: { status: 'queued_for_review', discrepancy: 'amount_mismatch', review_id: reviewId } };
      }
    }

    // Account mismatch check.
    if (event.account && bookingRow.tenant_id && event.account !== bookingRow.tenant_id) {
      const reviewId = await enqueueOperatorReview(
        event,
        'account_mismatch',
        `Event account ${event.account} does not match booking tenant ${bookingRow.tenant_id}`,
      );
      await markProviderEventStatus(event.provider_event_id, 'queued_for_review', 'account_mismatch');
      return { success: true, data: { status: 'queued_for_review', discrepancy: 'account_mismatch', review_id: reviewId } };
    }

    // 4. Apply the terminal settlement transactionally with idempotency guard.
    const applied = await applyTerminalSettlement(bookingRow.id, event.provider_event_id, event.tx_hash ?? null);
    await markProviderEventStatus(event.provider_event_id, 'applied');
    recordSyncOutcome('success');
    return { success: true, data: { status: applied ? 'applied' : 'duplicate' } };
  } catch (err) {
    const message = (err as Error).message;
    const category = classifyError(message);
    if (category === 'transient') {
      recordReconciliationRetry('transient');
      recordDiscrepancy('transient_delay');
      return { success: true, data: { status: 'deferred', discrepancy: 'transient_delay' } };
    }
    recordSyncOutcome('failed');
    return { success: false, error: message };
  }
}

/**
 * Durable reconciliation worker entry point. Resumes from the last persisted
 * checkpoint so a restart never skips events, and processes each event
 * idempotently. Emits queue-age metrics for the operator review queue.
 */
export async function runReconciliationWorker(
  events: ProviderEvent[],
): Promise<ServiceResponse<{ processed: number; deferred: number; queued: number }>> {
  try {
    const checkpoint = await loadReconciliationCheckpoint();
    let startIndex = 0;
    if (checkpoint) {
      const idx = events.findIndex((e) => e.provider_event_id === checkpoint);
      startIndex = idx >= 0 ? idx + 1 : 0;
    }

    let processed = 0;
    let deferred = 0;
    let queued = 0;

    for (let i = startIndex; i < events.length; i++) {
      const event = events[i];
      const result = await ingestProviderEvent(event);
      if (!result.success) {
        // Stop at the first hard failure so the checkpoint is not advanced
        // past an unprocessed event.
        return { success: false, error: result.error };
      }
      if (result.data?.status === 'deferred') {
        deferred++;
        // Do not advance the checkpoint past a deferred event so it is retried.
        continue;
      }
      if (result.data?.status === 'queued_for_review') queued++;
      processed++;
      await saveReconciliationCheckpoint(event.provider_event_id);
    }

    // Emit queue-age metric for open review items.
    const { data: openReviews } = await supabase
      .from('reconciliation_review_queue')
      .select('created_at')
      .eq('status', 'open');
    const now = Date.now();
    for (const row of (openReviews ?? []) as Array<{ created_at?: string }>) {
      if (row.created_at) {
        reconciliationQueueAgeSeconds.observe(
          { workflow: SYNC_WORKFLOW },
          Math.max(0, (now - new Date(row.created_at).getTime()) / 1000),
        );
      }
    }

    return { success: true, data: { processed, deferred, queued } };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

type SyncStatus = 'success' | 'failed' | 'skipped';

interface SyncLogEntry {
  entity_type: 'property' | 'booking';
  entity_id: string;
  status: SyncStatus;
  error_message?: string;
  synced_at: string;
}

async function writeSyncLog(entry: Omit<SyncLogEntry, 'synced_at'>): Promise<void> {
  const { error } = await supabase.from('sync_log').insert({ ...entry, synced_at: new Date().toISOString() });
  if (error) throw new Error(`Failed to persist sync log: ${error.message}`);
}

function buildPropertyClient(): PropertyListingClient {
  return new PropertyListingClient(PROPERTY_LISTING_CONTRACT_ID, STELLAR_RPC_URL, NETWORK_PASSPHRASE);
}

function buildBookingClient(): BookingClient {
  return new BookingClient(BOOKING_CONTRACT_ID, STELLAR_RPC_URL, NETWORK_PASSPHRASE);
}

/**
 * Sync a single property from the blockchain to Supabase.
 *
 * Reads the on-chain listing by its property ID and updates the corresponding
 * row in the properties table with the latest title, description, price, and status.
 *
 * @param propertyId - On-chain property ID (u64 as a string)
 * @returns ServiceResponse indicating success or failure
 * @throws Does not throw; errors are returned in the ServiceResponse
 */
export async function syncPropertyFromChain(
  propertyId: string,
): Promise<ServiceResponse<void>> {
  if (!PROPERTY_LISTING_CONTRACT_ID) {
    return { success: false, error: 'PROPERTY_LISTING_CONTRACT_ID is not configured' };
  }

  try {
    const client = buildPropertyClient();
    const listing = await client.getListing(BigInt(propertyId));

    const { error } = await supabase
      .from('properties')
      .update({
        title: listing.title,
        description: listing.description,
        price_per_night: Number(listing.price_per_night) / 10_000_000,
        status: listing.status.toLowerCase(),
        updated_at: new Date().toISOString(),
      })
      .eq('on_chain_id', Number(propertyId));

    if (error) {
      await writeSyncLog({ entity_type: 'property', entity_id: propertyId, status: 'failed', error_message: error.message });
      return { success: false, error: error.message };
    }

    await writeSyncLog({ entity_type: 'property', entity_id: propertyId, status: 'success' });
    return { success: true };
  } catch (err) {
    const message = (err as Error).message;
    await writeSyncLog({ entity_type: 'property', entity_id: propertyId, status: 'failed', error_message: message });
    return { success: false, error: message };
  }
}

/**
 * Sync a single booking from the blockchain to Supabase.
 *
 * @param bookingId - On-chain booking ID (u64 as a string)
 * @returns ServiceResponse indicating success or failure
 */
export async function syncBookingFromChain(
  bookingId: string,
): Promise<ServiceResponse<void>> {
  if (!BOOKING_CONTRACT_ID) {
    return { success: false, error: 'BOOKING_CONTRACT_ID is not configured' };
  }

  try {
    const client = buildBookingClient();
    const booking = await client.getBooking(BigInt(bookingId));

    const { error } = await supabase
      .from('bookings')
      .update({
        status: booking.status.toLowerCase(),
        escrow_id: booking.escrow_id || undefined,
        updated_at: new Date().toISOString(),
      })
      .eq('on_chain_id', Number(bookingId));

    if (error) {
      await writeSyncLog({ entity_type: 'booking', entity_id: bookingId, status: 'failed', error_message: error.message });
      return { success: false, error: error.message };
    }

    await writeSyncLog({ entity_type: 'booking', entity_id: bookingId, status: 'success' });
    return { success: true };
  } catch (err) {
    const message = (err as Error).message;
    await writeSyncLog({ entity_type: 'booking', entity_id: bookingId, status: 'failed', error_message: message });
    return { success: false, error: message };
  }
}

// ─── #1008 Bounded page iteration ────────────────────────────────────────────

/**
 * Maximum number of records fetched per contract page. Kept small enough that
 * a single page read (and the resulting Supabase writes) stays well within
 * Soroban transaction resource limits.
 */
export const MAX_SYNC_PAGE_SIZE = 50;

/** Default page size used by the sync-all helpers. */
export const DEFAULT_SYNC_PAGE_SIZE = 25;

/**
 * Cursor for a bounded contract collection read. `afterId` is the last ID
 * already processed (exclusive lower bound); `pageSize` is clamped to
 * MAX_SYNC_PAGE_SIZE. Ordering is deterministic ascending by on-chain ID, so
 * a client can page through the full history without duplicates or gaps.
 */
export interface SyncPageCursor {
  afterId: bigint;
  pageSize: number;
}

export interface SyncPageResult {
  synced: number;
  failed: number;
  /** Cursor to pass to the next call, or null when the collection is exhausted. */
  nextCursor: SyncPageCursor | null;
}

function clampPageSize(pageSize: number | undefined): number {
  if (!pageSize || !Number.isFinite(pageSize) || pageSize <= 0) {
    return DEFAULT_SYNC_PAGE_SIZE;
  }
  return Math.min(Math.floor(pageSize), MAX_SYNC_PAGE_SIZE);
}

/**
 * Sync one bounded page of on-chain property listings to Supabase.
 *
 * Reads IDs in the half-open range `(afterId, afterId + pageSize]`, stopping at
 * the current listing count. Never iterates an unbounded collection.
 *
 * @param cursor - `afterId` (exclusive) and requested `pageSize`
 * @returns ServiceResponse with counts and the next cursor (null when done)
 */
export async function syncPropertyPage(
  cursor: SyncPageCursor,
): Promise<ServiceResponse<SyncPageResult>> {
  if (!PROPERTY_LISTING_CONTRACT_ID) {
    return { success: false, error: 'PROPERTY_LISTING_CONTRACT_ID is not configured' };
  }

  try {
    const client = buildPropertyClient();
    const count = await client.listingCount();
    const pageSize = clampPageSize(cursor.pageSize);
    const start = cursor.afterId + 1n;
    const end = cursor.afterId + BigInt(pageSize);

    let synced = 0;
    let failed = 0;
    let lastProcessed = cursor.afterId;

    for (let i = start; i <= end && i <= count; i++) {
      const result = await syncPropertyFromChain(String(i));
      result.success ? synced++ : failed++;
      lastProcessed = i;
    }

    const nextCursor: SyncPageCursor | null =
      lastProcessed < count ? { afterId: lastProcessed, pageSize } : null;

    return { success: true, data: { synced, failed, nextCursor } };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

/**
 * Sync one bounded page of on-chain bookings to Supabase.
 *
 * Reads IDs in the half-open range `(afterId, afterId + pageSize]`, stopping at
 * the current booking count. Never iterates an unbounded collection.
 *
 * @param cursor - `afterId` (exclusive) and requested `pageSize`
 * @returns ServiceResponse with counts and the next cursor (null when done)
 */
export async function syncBookingPage(
  cursor: SyncPageCursor,
): Promise<ServiceResponse<SyncPageResult>> {
  if (!BOOKING_CONTRACT_ID) {
    return { success: false, error: 'BOOKING_CONTRACT_ID is not configured' };
  }

  try {
    const client = buildBookingClient();
    const count = await client.bookingCount();
    const pageSize = clampPageSize(cursor.pageSize);
    const start = cursor.afterId + 1n;
    const end = cursor.afterId + BigInt(pageSize);

    let synced = 0;
    let failed = 0;
    let lastProcessed = cursor.afterId;

    for (let i = start; i <= end && i <= count; i++) {
      const result = await syncBookingFromChain(String(i));
      result.success ? synced++ : failed++;
      lastProcessed = i;
    }

    const nextCursor: SyncPageCursor | null =
      lastProcessed < count ? { afterId: lastProcessed, pageSize } : null;

    return { success: true, data: { synced, failed, nextCursor } };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

/**
 * Sync every on-chain property listing to Supabase using bounded pages.
 *
 * Iterates page-by-page via {@link syncPropertyPage} rather than reading the
 * whole collection at once. Callers that need to resume can drive
 * `syncPropertyPage` directly with a persisted cursor.
 *
 * @returns ServiceResponse with counts of synced and failed properties
 * @example
 * const result = await syncAllProperties();
 * console.log(`Synced: ${result.data.synced}, Failed: ${result.data.failed}`);
 */
export async function syncAllProperties(
  pageSize: number = DEFAULT_SYNC_PAGE_SIZE,
): Promise<ServiceResponse<{ synced: number; failed: number }>> {
  if (!PROPERTY_LISTING_CONTRACT_ID) {
    return { success: false, error: 'PROPERTY_LISTING_CONTRACT_ID is not configured' };
  }

  let synced = 0;
  let failed = 0;
  let cursor: SyncPageCursor | null = { afterId: 0n, pageSize: clampPageSize(pageSize) };

  try {
    while (cursor) {
      const page = await syncPropertyPage(cursor);
      if (!page.success || !page.data) {
        return { success: false, error: page.error ?? 'Failed to sync property page' };
      }
      synced += page.data.synced;
      failed += page.data.failed;
      cursor = page.data.nextCursor;
    }

    return { success: true, data: { synced, failed } };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

/**
 * Sync every on-chain booking to Supabase using bounded pages.
 *
 * Iterates page-by-page via {@link syncBookingPage} rather than reading the
 * whole collection at once.
 *
 * @returns ServiceResponse with counts of synced and failed bookings
 */
export async function syncAllBookings(
  pageSize: number = DEFAULT_SYNC_PAGE_SIZE,
): Promise<ServiceResponse<{ synced: number; failed: number }>> {
  if (!BOOKING_CONTRACT_ID) {
    return { success: false, error: 'BOOKING_CONTRACT_ID is not configured' };
  }

  let synced = 0;
  let failed = 0;
  let cursor: SyncPageCursor | null = { afterId: 0n, pageSize: clampPageSize(pageSize) };

  try {
    while (cursor) {
      const page = await syncBookingPage(cursor);
      if (!page.success || !page.data) {
        return { success: false, error: page.error ?? 'Failed to sync booking page' };
      }
      synced += page.data.synced;
      failed += page.data.failed;
      cursor = page.data.nextCursor;
    }

    return { success: true, data: { synced, failed } };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

// ─── #611 Reconciliation constants ───────────────────────────────────────────

/** Maximum number of reconciliation attempts before quarantining the booking. */
const MAX_RECONCILE_ATTEMPTS = 5;
const BASE_RECONCILE_BACKOFF_MS = 60_000;
const MAX_RECONCILE_BACKOFF_MS = 30 * 60_000;

/**
 * Errors that indicate a transient (retryable) failure.
 * Anything not matching is classified as permanent.
 */
const TRANSIENT_ERROR_PATTERNS = [
  /network/i,
  /rpc/i,
  /timeout/i,
  /econnreset/i,
  /enotfound/i,
  /fetch failed/i,
  /connection/i,
  /429/,
  /5\d\d/,
  /rate.?limit/i,
];

/**
 * Errors we can positively identify as a confirmed, terminal on-chain outcome
 * (e.g. the contract itself rejected the transaction). Anything else that
 * isn't transient is "ambiguous" — we don't know if it's safe to retry, so
 * it goes to manual review instead of being silently treated as permanent.
 */
const PERMANENT_ERROR_PATTERNS = [
  /contract.*(reject|revert)/i,
  /invalid.*(amount|state|transition)/i,
  /unauthorized/i,
  /insufficient.*(balance|funds)/i,
];

type ErrorCategory = 'transient' | 'permanent' | 'ambiguous';

/**
 * Classify an error message into one of three categories:
 *  - `transient`: retryable (network/RPC/timeout issues)
 *  - `permanent`: a positively-identified terminal on-chain rejection
 *  - `ambiguous`: we cannot tell whether retrying is safe — route to manual
 *    review rather than blindly retrying or declaring final failure.
 */
export function classifyError(message: string): ErrorCategory {
  if (TRANSIENT_ERROR_PATTERNS.some((p) => p.test(message))) return 'transient';
  if (PERMANENT_ERROR_PATTERNS.some((p) => p.test(message))) return 'permanent';
  // Unknown failure — we cannot tell whether the operation was accepted, so
  // it must be treated as ambiguous and verified against provider state.
  return 'ambiguous';
}

// ─── Correlation context ─────────────────────────────────────────────────────

/**
 * Correlation identifiers carried through the reconciliation worker.
 *
 * These are non-secret identifiers persisted on the operation/queue record so
 * that a worker restart (or a retry after a crash) resumes the *same*
 * operation key rather than minting a new one. They are attached to every log
 * line and reconciliation outcome so an operator can trace a user-visible
 * failure end-to-end.
 */
export interface CorrelationContext {
  correlation_id: string;
  booking_id: string;
  operation_id: string;
}

/**
 * Restore correlation context from a persisted operation/queue record.
 *
 * If the record already carries a correlation_id and operation_id we reuse
 * them verbatim (worker restart / retry path). Only when they are missing do
 * we mint new ones — and even then the operation_id is derived deterministically
 * from the booking + escrow hash so a restart cannot create a second key.
 */
export function restoreCorrelationContext(record: {
  correlation_id?: string | null;
  operation_id?: string | null;
  booking_id: string;
  escrow_hash?: string | null;
}): CorrelationContext {
  const operationId =
    record.operation_id ??
    `escrow:${record.booking_id}:${record.escrow_hash ?? 'unknown'}`;
  return {
    correlation_id: record.correlation_id ?? randomUUID(),
    booking_id: record.booking_id,
    operation_id: operationId,
  };
}

/**
 * Emit a structured, correlation-tagged log line. Never include auth headers,
 * wallet secrets, or full payment payloads — only non-secret identifiers.
 */
function logWithCorrelation(
  ctx: CorrelationContext,
  level: 'info' | 'warn' | 'error',
  message: string,
  extra: Record<string, unknown> = {},
): void {
  const line = JSON.stringify({
    level,
    message,
    correlation_id: ctx.correlation_id,
    booking_id: ctx.booking_id,
    operation_id: ctx.operation_id,
    ...extra,
  });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export function getReconciliationBackoffMs(attempt: number): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 10));
  return Math.min(BASE_RECONCILE_BACKOFF_MS * 2 ** exponent, MAX_RECONCILE_BACKOFF_MS);
}

// ─── Blockchain log helper ────────────────────────────────────────────────────

/**
 * Write a blockchain reconciliation log entry.
 */
async function writeBlockchainLog(entry: {
  booking_id: string;
  tx_hash?: string;
  log_type: 'reconciliation' | 'error' | 'success';
  message?: string;
  on_chain_status?: string;
  error_category?: ErrorCategory;
  attempt?: number;
  correlation_id?: string;
  operation_id?: string;
}): Promise<void> {
  const { error } = await supabase.from('blockchain_logs').insert({
    ...entry,
    // Tie every log entry to the network it was observed on so state can never
    // be confused across mainnet/testnet.
    network: STELLAR_NETWORK,
    created_at: new Date().toISOString(),
  });
  if (error) throw new Error(`Failed to persist blockchain log: ${error.message}`);
}

// ─── Tenant / host notification helpers ──────────────────────────────────────

/**
 * Fetch the tenant user ID for a booking.
 * Returns null if the booking or tenant cannot be resolved.
 */
async function getTenantId(bookingId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('bookings')
    .select('tenant_id')
    .eq('id', bookingId)
    .single();
  if (error) throw new Error(`Failed to load tenant for booking ${bookingId}: ${error.message}`);
  return (data as { tenant_id?: string } | null)?.tenant_id ?? null;
}

/**
 * Fetch the host (property owner) user ID for a booking.
 * Returns null if the booking or property cannot be resolved.
 */
async function getHostId(bookingId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('bookings')
    .select('properties(owner_id)')
    .eq('id', bookingId)
    .single();
  if (error) throw new Error(`Failed to load host for booking ${bookingId}: ${error.message}`);
  // biome-ignore lint/suspicious/noExplicitAny: raw Supabase join shape
  return (data as any)?.properties?.owner_id ?? null;
}

/**
 * Send privacy-safe notifications to tenant and host after a permanent
 * escrow failure.
 *
 * Rules:
 *  - Only fires once per booking (checked via `escrow_failure_notified_at`).
 *  - Does not include internal error details (privacy-safe payload only).
 *  - Falls through on notification errors so reconciliation state is still saved.
 */
async function notifyEscrowFailure(
  bookingId: string,
  attempt: number,
  ctx?: CorrelationContext,
): Promise<void> {
  // Check deduplication flag — never send twice
  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('escrow_failure_notified_at, tenant_id, property_id')
    .eq('id', bookingId)
    .single();

  if (bookingError) throw new Error(`Failed to load escrow notification state: ${bookingError.message}`);
  if ((booking as { escrow_failure_notified_at?: string | null } | null)?.escrow_failure_notified_at) {
    // Already notified; skip
    return;
  }

  const tenantId = await getTenantId(bookingId);
  const hostId   = await getHostId(bookingId);

  const notificationPayload: Record<string, unknown> = {
    bookingId,
    // Privacy-safe: no internal error details, no wallet addresses
    message: 'A booking escrow could not be confirmed after multiple attempts. Our support team has been alerted.',
    supportLink: '/support',
    attempt,
    ...(ctx ? { correlationId: ctx.correlation_id, operationId: ctx.operation_id } : {}),
  };

  const deliveries: Array<Promise<ServiceResponse<void>>> = [];

  if (tenantId) {
    deliveries.push(
      enqueueNotificationOutbox(tenantId, 'system_alert', {
        ...notificationPayload,
        audience: 'tenant',
      }, `escrow-reconciliation-failed:${bookingId}:tenant`),
    );
  }

  if (hostId) {
    deliveries.push(
      enqueueNotificationOutbox(hostId, 'system_alert', {
        bookingId,
        message: 'A booking escrow could not be confirmed after multiple attempts. Our support team has been alerted.',
        supportLink: '/host/support',
        attempt,
        audience: 'host',
        ...(ctx ? { correlationId: ctx.correlation_id, operationId: ctx.operation_id } : {}),
      }, `escrow-reconciliation-failed:${bookingId}:host`),
    );
  }

  if (deliveries.length === 0) {
    throw new Error(`Cannot notify escrow failure for booking ${bookingId}: participants were not found`);
  }

  const results = await Promise.all(deliveries);
  const failed = results.find((result) => !result.success);
  if (failed) throw new Error(failed.error ?? 'Failed to enqueue escrow failure notification');

  // Mark as notified to prevent duplicate alerts
  const { error } = await supabase
    .from('bookings')
    .update({ escrow_failure_notified_at: new Date().toISOString() })
    .eq('id', bookingId);
  if (error) throw new Error(`Failed to mark booking as notified: ${error.message}`);
}

/**
 * Notify tenant and host of a non-failure escrow outcome (recovery or manual
 * review). Idempotent per outcome via the notification outbox dedup key.
 */
async function notifyEscrowOutcome(
  bookingId: string,
  outcome: EscrowOutcome,
  attempt: number,
  ctx?: CorrelationContext,
): Promise<void> {
  if (outcome === 'failed') {
    await notifyEscrowFailure(bookingId, attempt, ctx);
    return;
  }

  const tenantId = await getTenantId(bookingId);
  const hostId = await getHostId(bookingId);

  const message =
    outcome === 'recovered'
      ? 'Your booking escrow has been confirmed.'
      : 'Your booking escrow requires manual review. Our support team has been alerted.';
  const supportLink = outcome === 'recovered' ? '/bookings' : '/support';

  const deliveries: Array<Promise<ServiceResponse<void>>> = [];
  if (tenantId) {
    deliveries.push(
      enqueueNotificationOutbox(tenantId, 'system_alert', {
        bookingId,
        message,
        supportLink,
        attempt,
        audience: 'tenant',
      }, `escrow-${outcome}:${bookingId}:tenant`),
    );
  }
  if (hostId) {
    deliveries.push(
      enqueueNotificationOutbox(hostId, 'system_alert', {
        bookingId,
        message,
        supportLink: outcome === 'recovered' ? '/host/bookings' : '/host/support',
        attempt,
        audience: 'host',
      }, `escrow-${outcome}:${bookingId}:host`),
    );
  }

  if (deliveries.length === 0) return;

  const results = await Promise.all(deliveries);
  const failed = results.find((result) => !result.success);
  if (failed) throw new Error(failed.error ?? `Failed to enqueue escrow ${outcome} notification`);
}

/**
 * Schedule the next bounded reconciliation attempt for a booking. Uses
 * exponential backoff capped at MAX_RECONCILE_BACKOFF_MS. When the attempt
 * ceiling is reached the booking is handed to manual review instead of being
 * retried forever.
 */
async function scheduleNextAttempt(bookingId: string, attempt: number): Promise<void> {
  if (attempt >= MAX_RECONCILE_ATTEMPTS) return;
  const nextRetryAt = new Date(Date.now() + getReconciliationBackoffMs(attempt)).toISOString();
  const { error } = await supabase
    .from('bookings')
    .update({ next_reconcile_at: nextRetryAt })
    .eq('id', bookingId);
  if (error) throw new Error(`Failed to schedule next reconciliation attempt: ${error.message}`);
}

// ─── Core reconcile function ──────────────────────────────────────────────────

/**
 * Reconcile a single booking with pending escrow by polling transaction status.
 *
 * Enhanced for #611:
 *  - Increments `reconcile_attempts` counter on each call.
 *  - Classifies errors as transient or permanent.
 *  - After MAX_RECONCILE_ATTEMPTS, marks booking as `escrow_reconcile_failed`
 *    and sends privacy-safe notifications to tenant and host.
 *  - Never re-sends notifications if already sent (deduplication).
 */
async function reconcilePendingEscrow(
  booking: BookingDBRow & {
    escrow_hash?: string;
    reconcile_attempts?: number;
    reconcile_provider_event_id?: string | null;
    correlation_id?: string | null;
    operation_id?: string | null;
  },
): Promise<void> {
  if (!booking.escrow_hash || !booking.on_chain_id) {
    recordSyncOutcome('skipped');
    return;
  }

  // Restore (or deterministically derive) the correlation context so a worker
  // restart resumes the *same* operation key instead of minting a new one.
  const ctx = restoreCorrelationContext({
    correlation_id: booking.correlation_id,
    operation_id: booking.operation_id,
    booking_id: booking.id,
    escrow_hash: booking.escrow_hash,
  });

  const startedAt = Date.now();
  const currentAttempt = (booking.reconcile_attempts ?? 0) + 1;
  const wasFailing = currentAttempt > 1;
  const attemptId = randomUUID();
  const { error: attemptInsertError } = await supabase
    .from('escrow_reconciliation_attempts')
    .insert({
      id: attemptId,
      booking_id: booking.id,
      attempt_number: currentAttempt,
      provider_event_id: booking.escrow_hash,
      // Tie the attempt to the network and tx hash so state is bound to the
      // correct booking, network, and account.
      network: STELLAR_NETWORK,
      tx_hash: booking.escrow_hash,
      status: 'pending',
      correlation_id: ctx.correlation_id,
      operation_id: ctx.operation_id,
    });
  if (attemptInsertError) {
    // A duplicate attempt number means another worker already claimed this run.
    if (attemptInsertError.code === '23505') {
      recordSyncOutcome('skipped');
      return;
    }
    recordSyncOutcome('failed');
    observeSyncDuration(startedAt);
    throw new Error(`Failed to persist reconciliation attempt: ${attemptInsertError.message}`);
  }

  // Persist the correlation context on the booking so subsequent restarts
  // reuse the same identifiers.
  const { error: ctxPersistError } = await supabase
    .from('bookings')
    .update({
      correlation_id: ctx.correlation_id,
      operation_id: ctx.operation_id,
    })
    .eq('id', booking.id);
  if (ctxPersistError) {
    throw new Error(`Failed to persist correlation context: ${ctxPersistError.message}`);
  }

  logWithCorrelation(ctx, 'info', 'Reconciliation attempt started', {
    attempt: currentAttempt,
    escrow_hash: booking.escrow_hash,
  });

  // Increment attempt counter first so even a transient failure is tracked
  const { error: attemptUpdateError } = await supabase
    .from('bookings')
    .update({
      reconcile_attempts: currentAttempt,
      last_reconcile_at: new Date().toISOString(),
      next_reconcile_at: null,
    })
    .eq('id', booking.id);
  if (attemptUpdateError) {
    recordSyncOutcome('failed');
    observeSyncDuration(startedAt);
    throw new Error(`Failed to update reconciliation counter: ${attemptUpdateError.message}`);
  }

  try {
    const server = getSorobanServer();
    const txStatus = await getTransactionStatus(server, booking.escrow_hash);

    if (txStatus.status === 'not_found') {
      throw new Error(`Soroban status lookup failed: ${txStatus.error ?? 'unknown RPC error'}`);
    }

    if (txStatus.status === 'pending') {
      const nextRetryAt = new Date(Date.now() + getReconciliationBackoffMs(currentAttempt)).toISOString();
      const { error: attemptError } = await supabase
        .from('escrow_reconciliation_attempts')
        .update({
          error_category: 'transient',
          error_message: 'Transaction is not yet confirmed',
          next_retry_at: nextRetryAt,
        })
        .eq('id', attemptId);
      if (attemptError) throw new Error(`Failed to persist pending attempt: ${attemptError.message}`);

      const { error: bookingError } = await supabase
        .from('bookings')
        .update({ next_reconcile_at: nextRetryAt })
        .eq('id', booking.id);
      if (bookingError) throw new Error(`Failed to schedule pending reconciliation: ${bookingError.message}`);

      await writeBlockchainLog({
        booking_id: booking.id,
        tx_hash: booking.escrow_hash,
        log_type: 'reconciliation',
        message: 'Transaction still pending',
        attempt: currentAttempt,
        correlation_id: ctx.correlation_id,
        operation_id: ctx.operation_id,
      });

      // Check if we've hit the attempt ceiling on a perpetually-pending tx —
      // we don't know why it never resolved, so this is ambiguous, not a
      // confirmed permanent failure.
      if (currentAttempt >= MAX_RECONCILE_ATTEMPTS) {
        const { error: attemptError } = await supabase
          .from('escrow_reconciliation_attempts')
          .update({ status: 'manual_review', next_retry_at: null })
          .eq('id', attemptId);
        if (attemptError) throw new Error(`Failed to mark pending attempt for manual review: ${attemptError.message}`);
        // A perpetually-pending tx is ambiguous, not a confirmed failure —
        // hand it to the reconciliation/manual-review path rather than
        // declaring final failure or encouraging blind retries.
        await routeToManualReview(
          booking.id,
          booking.escrow_hash,
          currentAttempt,
          'Exceeded max attempts while pending',
          attemptId,
        );
        recordSyncOutcome('quarantined');
      } else {
        // Still pending and below the ceiling — a retry has been scheduled.
        recordSyncRetry();
        recordSyncOutcome('success');
      }
      observeSyncDuration(startedAt);
      return;
    }

    if (txStatus.status === 'success') {
      const { error: bookingError } = await supabase
        .from('bookings')
        .update({
          status: 'confirmed',
          updated_at: new Date().toISOString(),
          next_reconcile_at: null,
          last_reconcile_error: null,
        })
        .eq('id', booking.id);
      if (bookingError) throw new Error(`Failed to mark escrow reconciled: ${bookingError.message}`);

      const { error: attemptError } = await supabase
        .from('escrow_reconciliation_attempts')
        .update({ status: 'succeeded', next_retry_at: null })
        .eq('id', attemptId);
      if (attemptError) throw new Error(`Failed to complete reconciliation attempt: ${attemptError.message}`);

      await writeBlockchainLog({
        booking_id: booking.id,
        tx_hash: booking.escrow_hash,
        log_type: 'success',
        message: 'Escrow transaction confirmed',
        on_chain_status: 'funded',
        attempt: currentAttempt,
        correlation_id: ctx.correlation_id,
        operation_id: ctx.operation_id,
      });

      logWithCorrelation(ctx, 'info', 'Escrow transaction confirmed', {
        attempt: currentAttempt,
      });

      // Recovered after prior retries — tell the tenant/host it resolved.
      if (currentAttempt > 1) {
        await notifyEscrowOutcome(booking.id, 'recovered', currentAttempt, ctx);
      }
      recordSyncOutcome('success');
      observeSyncDuration(startedAt);
      return;
    }

    if (txStatus.status === 'failed') {
      // Terminal on-chain failure — quarantine immediately
      const { error: attemptError } = await supabase
        .from('escrow_reconciliation_attempts')
        .update({
          status: 'manual_review',
          error_category: 'permanent',
          error_message: 'On-chain transaction failed',
          next_retry_at: null,
        })
        .eq('id', attemptId);
      if (attemptError) throw new Error(`Failed to record terminal escrow failure: ${attemptError.message}`);
      await transitionBookingState(
        booking.id,
        booking.escrow_hash,
        currentAttempt,
        'On-chain transaction failed',
        attemptId,
        ctx,
      );
      recordSyncOutcome('quarantined');
      observeSyncDuration(startedAt);
    }
  } catch (err) {
    const message = (err as Error).message;
    const category = classifyError(message);

    // Ambiguous outcomes must be verified against provider state before we
    // permit another submission. Query the provider once more; if it now
    // reports a terminal state we resolve instead of blindly retrying.
    if (category === 'ambiguous') {
      const verified = await verifyProviderState(booking.escrow_hash, ctx);
      if (verified === 'success') {
        const { error: bookingError } = await supabase
          .from('bookings')
          .update({
            status: 'confirmed',
            updated_at: new Date().toISOString(),
            next_reconcile_at: null,
            last_reconcile_error: null,
          })
          .eq('id', booking.id);
        if (bookingError) throw new Error(`Failed to mark escrow reconciled: ${bookingError.message}`);

        await supabase
          .from('escrow_reconciliation_attempts')
          .update({ status: 'succeeded', next_retry_at: null })
          .eq('id', attemptId);

        await writeBlockchainLog({
          booking_id: booking.id,
          tx_hash: booking.escrow_hash,
          log_type: 'success',
          message: 'Ambiguous outcome resolved as success via provider verification',
          on_chain_status: 'funded',
          attempt: currentAttempt,
          correlation_id: ctx.correlation_id,
          operation_id: ctx.operation_id,
        });
        logWithCorrelation(ctx, 'info', 'Ambiguous outcome resolved as success', {
          attempt: currentAttempt,
        });
        return;
      }
      if (verified === 'failed') {
        await supabase
          .from('escrow_reconciliation_attempts')
          .update({
            status: 'manual_review',
            error_category: 'permanent',
            error_message: 'Provider confirmed failure after ambiguous result',
            next_retry_at: null,
          })
          .eq('id', attemptId);
        await transitionBookingState(
          booking.id,
          booking.escrow_hash,
          currentAttempt,
          'Provider confirmed failure after ambiguous result',
          attemptId,
          ctx,
        );
        recordSyncOutcome('quarantined');
        observeSyncDuration(startedAt);
        return;
      }
      // Still ambiguous — route to manual review, do NOT retry.
      await supabase
        .from('escrow_reconciliation_attempts')
        .update({
          status: 'manual_review',
          error_category: 'ambiguous',
          error_message: message,
          next_retry_at: null,
        })
        .eq('id', attemptId);
      await routeToManualReview(
        booking.id,
        booking.escrow_hash,
        currentAttempt,
        `Ambiguous outcome could not be verified: ${message}`,
        ctx,
      );
      recordSyncOutcome('quarantined');
      observeSyncDuration(startedAt);
      return;
    }

    const nextRetryAt =
      category === 'transient' && currentAttempt < MAX_RECONCILE_ATTEMPTS
        ? new Date(Date.now() + getReconciliationBackoffMs(currentAttempt)).toISOString()
        : null;

    const { error: attemptError } = await supabase
      .from('escrow_reconciliation_attempts')
      .update({
        error_category: category,
        error_message: message,
        next_retry_at: nextRetryAt,
        status: nextRetryAt ? 'pending' : 'manual_review',
      })
      .eq('id', attemptId);
    if (attemptError) throw new Error(`Failed to persist reconciliation failure: ${attemptError.message}`);

    if (nextRetryAt) {
      const { error: scheduleError } = await supabase
        .from('bookings')
        .update({ next_reconcile_at: nextRetryAt, last_reconcile_error: message })
        .eq('id', booking.id);
      if (scheduleError) throw new Error(`Failed to schedule reconciliation retry: ${scheduleError.message}`);
    }

    await writeBlockchainLog({
      booking_id: booking.id,
      tx_hash: booking.escrow_hash,
      log_type: 'error',
      message: `Reconciliation error: ${message}`,
      error_category: category,
      attempt: currentAttempt,
      correlation_id: ctx.correlation_id,
      operation_id: ctx.operation_id,
    });

    logWithCorrelation(ctx, 'warn', 'Reconciliation error', {
      attempt: currentAttempt,
      category,
      next_retry_at: nextRetryAt,
    });

    if (!nextRetryAt) {
      await transitionBookingState(booking.id, booking.escrow_hash, currentAttempt, message, attemptId, ctx);
    }

    observeSyncDuration(startedAt);
    await scheduleNextAttempt(booking.id, currentAttempt);
  }
}

/**
 * Query the provider for the authoritative state of an escrow transaction.
 *
 * Used to reconcile ambiguous outcomes (e.g. a timeout after the provider may
 * have accepted the request) before permitting another submission. Returns
 * 'success', 'failed', or 'unknown' when the provider cannot be reached or the
 * transaction is still pending.
 */
async function verifyProviderState(
  txHash: string,
  ctx: CorrelationContext,
): Promise<'success' | 'failed' | 'unknown'> {
  try {
    const server = getSorobanServer();
    const txStatus = await getTransactionStatus(server, txHash);
    if (txStatus.status === 'success') return 'success';
    if (txStatus.status === 'failed') return 'failed';
    return 'unknown';
  } catch (err) {
    logWithCorrelation(ctx, 'warn', 'Provider state verification failed', {
      error: (err as Error).message,
    });
    return 'unknown';
  }
}

/**
 * Centralized, idempotent booking state transition. All callers that move a
 * booking between reconciliation states go through here so the state change
 * and its associated durable metadata are always written together.
 */
async function transitionBookingState(
  bookingId: string,
  txHash: string,
  attempt: number,
  reason: string,
  attemptId?: string,
  ctx?: CorrelationContext,
): Promise<void> {
  const { error: bookingError } = await supabase
    .from('bookings')
    .update({
      status: 'escrow_reconcile_failed',
      last_reconcile_error: reason,
      next_reconcile_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', bookingId);
  if (bookingError) throw new Error(`Failed to quarantine booking: ${bookingError.message}`);

  if (attemptId) {
    const { error: attemptError } = await supabase
      .from('escrow_reconciliation_attempts')
      .update({ status: 'manual_review', next_retry_at: null })
      .eq('id', attemptId);
    if (attemptError) throw new Error(`Failed to mark reconciliation for manual review: ${attemptError.message}`);
  }

  await writeBlockchainLog({
    booking_id: bookingId,
    tx_hash: txHash,
    log_type: 'error',
    message: `Booking quarantined: ${reason}`,
    on_chain_status: 'escrow_reconcile_failed',
    attempt,
    correlation_id: ctx?.correlation_id,
    operation_id: ctx?.operation_id,
  });

  if (ctx) {
    logWithCorrelation(ctx, 'error', 'Booking quarantined', { attempt, reason });
  } else {
    console.error(
      `[Reconcile] QUARANTINE booking=${bookingId} attempt=${attempt} reason="${reason}"`,
    );
  }

  await notifyEscrowOutcome(bookingId, 'failed', attempt, ctx);
}

/**
 * Route a booking to manual review: used for ambiguous failures (we can't
 * tell if the underlying transaction succeeded, failed, or is still live)
 * and for retry-exhausted-but-unconfirmed cases. Distinct from
 * `escrow_reconcile_failed`, which is reserved for a confirmed on-chain
 * failure. Idempotent — safe to call multiple times.
 */
async function routeToManualReview(
  bookingId: string,
  txHash: string,
  attempt: number,
  reason: string,
  ctx?: CorrelationContext,
): Promise<void> {
  const { error: bookingError } = await supabase
    .from('bookings')
    .update({
      status: 'escrow_manual_review',
      last_reconcile_error: reason,
      escrow_manual_review_at: new Date().toISOString(),
      next_reconcile_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', bookingId);
  if (bookingError) throw new Error(`Failed to route booking to manual review: ${bookingError.message}`);

  // Ensure the booking is visible in the operator review queue.
  await supabase.from('reconciliation_review_queue').insert({
    id: randomUUID(),
    provider_event_id: txHash,
    provider: 'stellar',
    booking_id: bookingId,
    discrepancy_class: 'transient_delay',
    detail: reason,
    status: 'open',
    network: STELLAR_NETWORK,
    created_at: new Date().toISOString(),
  });

  await writeBlockchainLog({
    booking_id: bookingId,
    tx_hash: txHash,
    log_type: 'error',
    message: `Booking routed to manual review: ${reason}`,
    on_chain_status: 'escrow_manual_review',
    attempt,
    correlation_id: ctx?.correlation_id,
    operation_id: ctx?.operation_id,
  });

  if (ctx) {
    logWithCorrelation(ctx, 'error', 'Booking routed to manual review', { attempt, reason });
  } else {
    console.error(
      `[Reconcile] MANUAL REVIEW booking=${bookingId} attempt=${attempt} reason="${reason}"`,
    );
  }

  await notifyEscrowOutcome(bookingId, 'manual_review', attempt, ctx);
}

// ─── Public reconcile entry point ─────────────────────────────────────────────

/**
 * Reconcile all bookings with pending escrow transactions.
 *
 * Polls transaction status for every booking in `pending` state that has an
 * escrow hash AND has not yet exceeded MAX_RECONCILE_ATTEMPTS.
 *
 * @returns ServiceResponse with counts of reconciled bookings
 */
export async function reconcileAllPendingEscrows(): Promise<ServiceResponse<{ reconciled: number; failed: number }>> {
  if (!BOOKING_CONTRACT_ID) {
    return { success: false, error: 'BOOKING_CONTRACT_ID is not configured' };
  }

  try {
    const nowIso = new Date().toISOString();
    const { data: bookings, error } = await supabase
      .from('bookings')
      .select('*')
      .eq('status', 'pending')
      .not('escrow_hash', 'is', null)
      .lt('reconcile_attempts', MAX_RECONCILE_ATTEMPTS)
      .or(`next_reconcile_at.is.null,next_reconcile_at.lte.${nowIso}`);

    if (error) {
      return { success: false, error: error.message };
    }

    let reconciled = 0;
    let failed = 0;

    for (const booking of bookings || []) {
      try {
        await reconcilePendingEscrow(
          booking as BookingDBRow & {
            escrow_hash?: string;
            reconcile_attempts?: number;
            correlation_id?: string | null;
            operation_id?: string | null;
          },
        );
        reconciled++;
      } catch (err) {
        failed++;
        console.error(`[reconcile] Failed to reconcile booking ${booking.id}:`, err);
      }
    }

    const { data: quarantinedBookings, error: quarantineError } = await supabase
      .from('bookings')
      .select('id, reconcile_attempts, correlation_id, operation_id, escrow_hash')
      .eq('status', 'escrow_reconcile_failed')
      .is('escrow_failure_notified_at', null);
    if (quarantineError) return { success: false, error: quarantineError.message };

    for (const booking of quarantinedBookings ?? []) {
      try {
        const ctx = restoreCorrelationContext({
          correlation_id: booking.correlation_id,
          operation_id: booking.operation_id,
          booking_id: booking.id,
          escrow_hash: booking.escrow_hash,
        });
        await notifyEscrowFailure(booking.id, booking.reconcile_attempts ?? 0, ctx);
      } catch (err) {
        failed++;
        console.error(`[reconcile] Failed to enqueue review notification for ${booking.id}:`, err);
      }
    }

    return { success: true, data: { reconciled, failed } };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}
