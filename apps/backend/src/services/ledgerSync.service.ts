/**
 * ledgerSync.service.ts — replay-safe blockchain event processing.
 *
 * Provides the building blocks for idempotent ledger-event workers:
 *
 *  1. **Event inbox** — record an event as "received" before projection so a
 *     worker restart cannot skip events already delivered to the inbox.
 *  2. **Idempotency check** — before applying side effects, verify the event
 *     has not already been projected.  Duplicate delivery (from replay or
 *     redelivery) is silently skipped.
 *  3. **Cursor persistence** — workers save their last-processed sequence/ID so
 *     they can resume from a known point after a restart rather than
 *     reprocessing from the beginning.
 *  4. **Lag measurement** — exposes the difference between the latest on-chain
 *     sequence and the worker's cursor so operators can alert on stale workers.
 *  5. **Dead-letter management** — events that exhaust retries are quarantined
 *     with full context; operators can inspect and re-queue them.
 *
 * Database tables required:
 *
 *   ledger_event_inbox (
 *     event_key       TEXT PRIMARY KEY,   -- unique ID for this event
 *     worker_id       TEXT NOT NULL,
 *     received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
 *     projected_at    TIMESTAMPTZ,        -- NULL until successfully projected
 *     attempts        INT NOT NULL DEFAULT 0,
 *     last_error      TEXT,
 *     status          TEXT NOT NULL DEFAULT 'received'
 *                     CHECK (status IN ('received','projected','dead_letter')),
 *     correlation_id  TEXT,               -- originating request correlation ID
 *     booking_id      TEXT,               -- originating booking (if any)
 *     operation_id    TEXT                -- originating operation (if any)
 *   );
 *
 *   ledger_sync_cursors (
 *     cursor_key      TEXT PRIMARY KEY,
 *     last_value      TEXT NOT NULL,      -- opaque; typically a bigint or hash
 *     updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
 *   );
 */

import { supabase } from '@/config/supabase.js';
import type { ServiceResponse } from './index.js';
import { metrics } from '@/observability/metrics.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type InboxStatus = 'received' | 'projected' | 'dead_letter';

export interface InboxRecord {
    event_key: string;
    worker_id: string;
    received_at: string;
    projected_at: string | null;
    attempts: number;
    last_error: string | null;
    status: InboxStatus;
    correlation_id: string | null;
    booking_id: string | null;
    operation_id: string | null;
    /** Provider-side event id (e.g. Stripe event id, Stellar tx hash). */
    provider_event_id: string | null;
    /** Provider name that emitted the event, when applicable. */
    provider: string | null;
    /** Discrepancy classification recorded for operator review, if any. */
    failure_class: ReconciliationFailureClass | null;
}

/**
 * Classification of a reconciliation discrepancy.
 *
 * Transient delays are kept separate from hard mismatches so operators can
 * distinguish "wait for the provider" from "a human must investigate".
 */
export type ReconciliationFailureClass =
    | 'transient_delay'
    | 'amount_mismatch'
    | 'account_mismatch'
    | 'booking_mismatch'
    | 'unknown_event';

export interface ProviderEventContext extends CorrelationContext {
    /** Provider-side event id used for durable deduplication. */
    providerEventId?: string | null;
    /** Provider name (e.g. `stripe`, `stellar`). */
    provider?: string | null;
}

/**
 * Normalise a provider event id before persistence.  Returns null for values
 * that are missing or not opaque identifiers.
 */
export function sanitizeProviderEventId(value: string | null | undefined): string | null {
    return sanitizeCorrelationId(value);
}

/**
 * Correlation identifiers carried through asynchronous work.
 *
 * Persisted on the inbox record so a worker that restarts (or a retry that
 * runs in a different process) can restore the originating operation context.
 * All values are nonsecret identifiers — never tokens or payment credentials.
 */
export interface CorrelationContext {
    correlationId?: string | null;
    bookingId?: string | null;
    operationId?: string | null;
}

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Normalise a user-supplied identifier before it is persisted or logged.
 *
 * Returns null when the value is missing or does not look like an opaque ID,
 * so arbitrary user input can never leak into logs or the inbox table.
 */
export function sanitizeCorrelationId(value: string | null | undefined): string | null {
    if (!value) return null;
    const trimmed = value.trim();
    if (!CORRELATION_ID_PATTERN.test(trimmed)) return null;
    return trimmed;
}

/**
 * Build a log-safe correlation suffix, e.g. ` correlation_id=abc booking_id=42`.
 * Missing identifiers are omitted; values are sanitised first.
 */
export function formatCorrelationContext(context: CorrelationContext): string {
    const parts: string[] = [];
    const correlationId = sanitizeCorrelationId(context.correlationId);
    const bookingId = sanitizeCorrelationId(context.bookingId);
    const operationId = sanitizeCorrelationId(context.operationId);
    if (correlationId) parts.push(`correlation_id=${correlationId}`);
    if (bookingId) parts.push(`booking_id=${bookingId}`);
    if (operationId) parts.push(`operation_id=${operationId}`);
    return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

const REDACTED = '[REDACTED]';
const SENSITIVE_KEY_PATTERN =
    /(authorization|auth|token|secret|password|passwd|private[_-]?key|mnemonic|seed|wallet|signature|api[_-]?key|credential|card|cvv|pan|iban|payment[_-]?payload)/i;

/**
 * Recursively redact secrets from a value before it is logged.
 *
 * Removes auth headers, wallet secrets, and full payment payloads while
 * preserving the shape of the object for debugging.
 */
export function redactForLog(value: unknown, depth = 0): unknown {
    if (depth > 6) return REDACTED;
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
        return value.length > 512 ? `${value.slice(0, 512)}…` : value;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        return value.slice(0, 50).map((item) => redactForLog(item, depth + 1));
    }
    if (typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
            out[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redactForLog(entry, depth + 1);
        }
        return out;
    }
    return REDACTED;
}

export interface CursorRecord {
    cursor_key: string;
    last_value: string;
    updated_at: string;
}

export interface LagReport {
    cursor_key: string;
    cursor_value: bigint;
    latest_on_chain: bigint;
    lag: bigint;
}

/**
 * A single ledger event as delivered by the chain indexer.  `sequence` is a
 * monotonically increasing, gap-free integer assigned by the indexer; it is
 * the stable cursor used for keyset pagination.
 */
export interface LedgerEvent {
    sequence: bigint;
    event_key: string;
    /** Raw event payload; escrow transitions must be derived from this only. */
    payload: Record<string, unknown>;
}

export interface PageResult {
    /** Events in ascending `sequence` order, at most `pageSize` entries. */
    events: LedgerEvent[];
    /** Cursor to persist after this page is fully projected. */
    nextCursor: string;
    /** True when no further events exist beyond this page. */
    done: boolean;
}

/**
 * Hard upper bound on events processed per page.  Kept small so a single
 * worker tick stays well within Soroban/RPC resource limits and so a crash
 * mid-page only ever replays a bounded amount of work.
 */
export const MAX_PAGE_SIZE = 50;

// ─── Event Inbox ──────────────────────────────────────────────────────────────

/**
 * Record an event as received in the inbox before projection begins.
 *
 * Uses INSERT with ON CONFLICT DO NOTHING so duplicate deliveries for an
 * event_key that has already been received are silently ignored.  This is safe
 * to call multiple times for the same event_key.
 *
 * @returns true  if this is the first time the event was received (new row).
 * @returns false if the event_key already existed (duplicate; skip processing).
 */
export async function recordEventInbox(
    eventKey: string,
    workerId: string,
    context: ProviderEventContext = {},
): Promise<ServiceResponse<{ isNew: boolean }>> {
    const providerEventId = sanitizeProviderEventId(context.providerEventId);
    const provider = sanitizeCorrelationId(context.provider);

    // Durable provider-event dedupe: if this provider event id was already
    // ingested under a different event_key, treat it as a duplicate delivery.
    if (providerEventId) {
        const { data: existing, error: existingError } = await supabase
            .from('ledger_event_inbox')
            .select('event_key')
            .eq('provider_event_id', providerEventId)
            .maybeSingle();

        if (existingError) {
            return {
                success: false,
                error: `Failed to check provider event id: ${existingError.message}`,
            };
        }
        if (existing && (existing as InboxRecord).event_key !== eventKey) {
            return { success: true, data: { isNew: false } };
        }
    }

    const { data, error } = await supabase
        .from('ledger_event_inbox')
        .upsert(
            {
                event_key: eventKey,
                worker_id: workerId,
                received_at: new Date().toISOString(),
                status: 'received',
                attempts: 0,
                correlation_id: sanitizeCorrelationId(context.correlationId),
                booking_id: sanitizeCorrelationId(context.bookingId),
                operation_id: sanitizeCorrelationId(context.operationId),
                provider_event_id: providerEventId,
                provider,
            },
            { onConflict: 'event_key', ignoreDuplicates: true },
        )
        .select('event_key')
        .maybeSingle();

    if (error) {
        return { success: false, error: `Failed to record event inbox: ${error.message}` };
    }

    return { success: true, data: { isNew: data !== null } };
}

/**
 * Check whether an event has already been successfully projected.
 *
 * Call this after recordEventInbox and before applying any side effects.
 * Returns true when the event can be safely skipped.
 */
export async function isEventProjected(
    eventKey: string,
): Promise<ServiceResponse<boolean>> {
    const { data, error } = await supabase
        .from('ledger_event_inbox')
        .select('status')
        .eq('event_key', eventKey)
        .maybeSingle();

    if (error) {
        return { success: false, error: `Failed to check event status: ${error.message}` };
    }

    const alreadyProjected = (data as InboxRecord | null)?.status === 'projected';
    return { success: true, data: alreadyProjected };
}

/**
 * Restore the persisted correlation context for an event.
 *
 * Workers call this after a restart (or when picking up a deferred retry) so
 * downstream logs and provider calls retain the originating operation context.
 */
export async function loadEventCorrelation(
    eventKey: string,
): Promise<ServiceResponse<CorrelationContext>> {
    const { data, error } = await supabase
        .from('ledger_event_inbox')
        .select('correlation_id, booking_id, operation_id')
        .eq('event_key', eventKey)
        .maybeSingle();

    if (error) {
        return { success: false, error: `Failed to load event correlation: ${error.message}` };
    }

    const record = data as InboxRecord | null;
    return {
        success: true,
        data: {
            correlationId: record?.correlation_id ?? null,
            bookingId: record?.booking_id ?? null,
            operationId: record?.operation_id ?? null,
        },
    };
}

/**
 * Mark an event as successfully projected.
 *
 * Call this inside the same database transaction (or immediately after) the
 * domain-state write so the inbox record and the projection are atomic.
 */
export async function markEventProjected(
    eventKey: string,
): Promise<ServiceResponse<void>> {
    // Guarded transition: only a non-terminal inbox row may move to
    // 'projected'.  Replaying the same event therefore cannot flip a terminal
    // record twice or overwrite a dead-lettered event.
    const { data, error } = await supabase
        .from('ledger_event_inbox')
        .update({
            status: 'projected',
            projected_at: new Date().toISOString(),
        })
        .eq('event_key', eventKey)
        .in('status', ['received'])
        .select('event_key')
        .maybeSingle();

    if (error) {
        return { success: false, error: `Failed to mark event projected: ${error.message}` };
    }

    if (!data) {
        // Either already projected (idempotent no-op) or dead-lettered.
        const statusResult = await isEventProjected(eventKey);
        if (statusResult.success && statusResult.data) {
            return { success: true };
        }
        return {
            success: false,
            error: `Event ${eventKey} is not in a projectable state`,
        };
    }

    return { success: true };
}

/**
 * Increment the attempt counter and record the last error for an event.
 *
 * Call this when projection fails before deciding whether to quarantine.
 */
export async function recordEventAttemptFailure(
    eventKey: string,
    errorMessage: string,
): Promise<ServiceResponse<{ attempts: number }>> {
    const { data: current, error: fetchError } = await supabase
        .from('ledger_event_inbox')
        .select('attempts')
        .eq('event_key', eventKey)
        .maybeSingle();

    if (fetchError) {
        return { success: false, error: `Failed to fetch attempt count: ${fetchError.message}` };
    }

    const attempts = ((current as InboxRecord | null)?.attempts ?? 0) + 1;

    const { error } = await supabase
        .from('ledger_event_inbox')
        .update({ attempts, last_error: errorMessage })
        .eq('event_key', eventKey);

    if (error) {
        return { success: false, error: `Failed to record attempt failure: ${error.message}` };
    }

    return { success: true, data: { attempts } };
}

/**
 * Move an event to the dead-letter state after exhausting retries.
 *
 * Idempotent — calling this multiple times for the same key is safe.
 */
export async function quarantineEvent(
    eventKey: string,
    reason: string,
    context: CorrelationContext = {},
    failureClass: ReconciliationFailureClass = 'unknown_event',
): Promise<ServiceResponse<void>> {
    // Never demote an already-projected event into the dead-letter queue.
    const { error } = await supabase
        .from('ledger_event_inbox')
        .update({
            status: 'dead_letter',
            last_error: reason,
            failure_class: failureClass,
        })
        .eq('event_key', eventKey)
        .neq('status', 'projected');

    if (error) {
        return { success: false, error: `Failed to quarantine event: ${error.message}` };
    }

    metrics.reconciliationFailureClass.inc({ failure_class: failureClass });
    console.error(
        `[LedgerSync] DEAD_LETTER event_key=${eventKey} failure_class=${failureClass}` +
            `${formatCorrelationContext(context)} reason="${reason}"`,
    );
    return { success: true };
}

/**
 * Record a discrepancy for operator review without settling the booking.
 *
 * Used when an event is unmatched or inconsistent (amount/account/booking
 * mismatch).  The inbox row is moved to `dead_letter` with a classification so
 * it surfaces in the operator review queue, and the booking is never settled.
 */
export async function recordDiscrepancyForReview(
    eventKey: string,
    failureClass: ReconciliationFailureClass,
    reason: string,
    context: CorrelationContext = {},
): Promise<ServiceResponse<void>> {
    return quarantineEvent(eventKey, reason, context, failureClass);
}

/**
 * List inbox events awaiting operator review (dead-lettered or classified).
 */
export async function listReviewQueue(
    workerId?: string,
): Promise<ServiceResponse<InboxRecord[]>> {
    let query = supabase
        .from('ledger_event_inbox')
        .select('*')
        .eq('status', 'dead_letter')
        .order('received_at', { ascending: true });

    if (workerId) {
        query = query.eq('worker_id', workerId);
    }

    const { data, error } = await query;
    if (error) {
        return { success: false, error: `Failed to list review queue: ${error.message}` };
    }
    return { success: true, data: (data ?? []) as InboxRecord[] };
}

// ─── Cursor Management ────────────────────────────────────────────────────────

/**
 * Persist the worker's cursor so it can resume from this point after a restart.
 *
 * `cursorKey` identifies the worker (e.g. `"booking_sync"`, `"property_sync"`).
 * `value` is the last successfully processed sequence number or event ID.
 */
export async function saveCursor(
    cursorKey: string,
    value: string,
): Promise<ServiceResponse<void>> {
    const { error } = await supabase
        .from('ledger_sync_cursors')
        .upsert(
            {
                cursor_key: cursorKey,
                last_value: value,
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'cursor_key' },
        );

    if (error) {
        return { success: false, error: `Failed to save cursor: ${error.message}` };
    }

    return { success: true };
}

/**
 * Load the worker's saved cursor.
 *
 * Returns null when no cursor exists (worker starting from scratch).
 */
export async function loadCursor(
    cursorKey: string,
): Promise<ServiceResponse<string | null>> {
    const { data, error } = await supabase
        .from('ledger_sync_cursors')
        .select('last_value')
        .eq('cursor_key', cursorKey)
        .maybeSingle();

    if (error) {
        return { success: false, error: `Failed to load cursor: ${error.message}` };
    }

    return { success: true, data: (data as CursorRecord | null)?.last_value ?? null };
}

/**
 * Load the durable checkpoint for a reconciliation worker.
 *
 * Returns `null` when the worker has never checkpointed, so the caller starts
 * from the beginning rather than skipping events.
 */
export async function loadCheckpoint(
    workerKey: string,
): Promise<ServiceResponse<string | null>> {
    return loadCursor(workerKey);
}

/**
 * Persist the durable checkpoint for a reconciliation worker.
 *
 * Checkpoints are only advanced after the corresponding events are durably
 * recorded, so a restart resumes from the last safe point without gaps.
 */
export async function saveCheckpoint(
    workerKey: string,
    value: string,
): Promise<ServiceResponse<void>> {
    return saveCursor(workerKey, value);
}

// ─── Lag Measurement ─────────────────────────────────────────────────────────

/**
 * Measure how far behind the worker is relative to the latest on-chain event.
 *
 * Both `cursorValue` and `latestOnChain` are treated as unsigned integers
 * (bigint) representing monotonically increasing sequence numbers.
 *
 * A lag of 0 means the worker is fully caught up.
 * A large lag signals a stalled worker that may need intervention.
 */
export function measureLag(cursorKey: string, cursorValue: bigint, latestOnChain: bigint): LagReport {
    const lag = latestOnChain > cursorValue ? latestOnChain - cursorValue : 0n;
    // Expose lag as a gauge.  `cursorKey` is a bounded worker identifier
    // (e.g. "booking_sync"), never a user/booking/transaction ID.
    metrics.ledgerSyncLagSeconds.set({ worker: cursorKey }, Number(lag));
    return { cursor_key: cursorKey, cursor_value: cursorValue, latest_on_chain: latestOnChain, lag };
}

/**
 * Emit a structured lag log line including the worker's correlation context.
 *
 * Used by sync workers so operators can tie a stalled cursor back to the
 * originating request/booking/operation without exposing secrets.
 */
export function logLagReport(report: LagReport, context: CorrelationContext = {}): void {
    console.info(
        `[LedgerSync] LAG cursor_key=${report.cursor_key} cursor_value=${report.cursor_value} ` +
            `latest_on_chain=${report.latest_on_chain} lag=${report.lag}${formatCorrelationContext(context)}`,
    );
}

// ─── Dead-Letter Inspection ───────────────────────────────────────────────────

/**
 * Return all events currently in the dead-letter queue for a given worker.
 *
 * If `workerId` is omitted, returns all dead-lettered events across workers.
 */
export async function listDeadLetterEvents(
    workerId?: string,
): Promise<ServiceResponse<InboxRecord[]>> {
    let query = supabase
        .from('ledger_event_inbox')
        .select('*')
        .eq('status', 'dead_letter')
        .order('received_at', { ascending: true });

    if (workerId) {
        query = query.eq('worker_id', workerId);
    }

    const { data, error } = await query;

    if (error) {
        return { success: false, error: `Failed to list dead-letter events: ${error.message}` };
    }

    return { success: true, data: (data ?? []) as InboxRecord[] };
}

/**
 * Re-queue a dead-lettered event for reprocessing by resetting its status to
 * `received` and clearing its error and attempt count.
 *
 * The caller is responsible for re-driving the event through the projection
 * pipeline after calling this function.
 */
export async function retryDeadLetterEvent(
    eventKey: string,
): Promise<ServiceResponse<void>> {
    const { error } = await supabase
        .from('ledger_event_inbox')
        .update({
            status: 'received',
            attempts: 0,
            last_error: null,
            projected_at: null,
        })
        .eq('event_key', eventKey)
        .eq('status', 'dead_letter');

    if (error) {
        return { success: false, error: `Failed to retry dead-letter event: ${error.message}` };
    }

    return { success: true };
}

// ─── Bounded Page Processing ──────────────────────────────────────────────────

/**
 * Fetch one bounded page of ledger events strictly after `afterSequence`.
 *
 * Keyset (cursor) pagination — never offset-based — so concurrent inserts
 * cannot cause duplicates or gaps.  `pageSize` is clamped to `MAX_PAGE_SIZE`.
 */
export async function fetchEventPage(
    afterSequence: bigint,
    pageSize: number = MAX_PAGE_SIZE,
): Promise<ServiceResponse<PageResult>> {
    const limit = Math.max(1, Math.min(pageSize, MAX_PAGE_SIZE));

    const { data, error } = await supabase
        .from('ledger_events')
        .select('sequence, event_key, payload')
        .gt('sequence', afterSequence.toString())
        .order('sequence', { ascending: true })
        .limit(limit);

    if (error) {
        return { success: false, error: `Failed to fetch event page: ${error.message}` };
    }

    const events: LedgerEvent[] = (data ?? []).map((row) => ({
        sequence: BigInt(row.sequence as string),
        event_key: row.event_key as string,
        payload: (row.payload ?? {}) as Record<string, unknown>,
    }));

    const last = events.length > 0 ? events[events.length - 1].sequence : afterSequence;

    return {
        success: true,
        data: {
            events,
            nextCursor: last.toString(),
            done: events.length < limit,
        },
    };
}

/**
 * Process ledger events in bounded pages, resuming from the persisted cursor.
 *
 * Guarantees:
 *  - Each event is applied at most once (delegated to `processEventOnce`).
 *  - The cursor only advances after a page is fully projected, so a crash
 *    mid-page replays that page — duplicates are skipped by the inbox.
 *  - Escrow transitions are only applied through `project`, which callers must
 *    derive from verified ledger payloads (never from off-chain callbacks).
 *
 * @param cursorKey  - Worker identity, e.g. `"escrow_sync"`.
 * @param project    - Applies domain side effects for one verified event.
 * @param options.maxPages - Stop after this many pages (bounds a single tick).
 */
export async function processEventPages(
    cursorKey: string,
    project: (event: LedgerEvent) => Promise<void>,
    {
        maxPages = 10,
        pageSize = MAX_PAGE_SIZE,
        maxAttempts = 5,
    }: { maxPages?: number; pageSize?: number; maxAttempts?: number } = {},
): Promise<ServiceResponse<{ processed: number; deadLettered: number; cursor: string; done: boolean }>> {
    const cursorResult = await loadCursor(cursorKey);
    if (!cursorResult.success) {
        return { success: false, error: cursorResult.error };
    }

    let cursor = BigInt(cursorResult.data ?? '0');
    let processed = 0;
    let deadLettered = 0;
    let done = false;

    for (let page = 0; page < maxPages; page++) {
        const pageResult = await fetchEventPage(cursor, pageSize);
        if (!pageResult.success) {
            return { success: false, error: pageResult.error };
        }

        const { events, nextCursor, done: pageDone } = pageResult.data;
        done = pageDone;

        if (events.length === 0) {
            break;
        }

        for (const event of events) {
            const outcome = await processEventOnce(
                { eventKey: event.event_key, workerId: cursorKey },
                () => project(event),
                { maxAttempts },
            );

            if (!outcome.success) {
                // Stop the page; cursor is NOT advanced past this event so the
                // next tick retries it rather than silently skipping it.
                return {
                    success: false,
                    error: `Failed processing ${event.event_key}: ${outcome.error}`,
                };
            }

            if (outcome.data.outcome === 'dead_letter') {
                deadLettered++;
            } else if (outcome.data.outcome === 'projected') {
                processed++;
            }
        }

        // Persist cursor only after the whole page is projected.
        const saveResult = await saveCursor(cursorKey, nextCursor);
        if (!saveResult.success) {
            return { success: false, error: saveResult.error };
        }
        cursor = BigInt(nextCursor);

        if (pageDone) {
            break;
        }
    }

    return {
        success: true,
        data: { processed, deadLettered, cursor: cursor.toString(), done },
    };
}

// ─── Idempotent Projection Helper ─────────────────────────────────────────────

/**
 * High-level helper that combines inbox receipt, idempotency check, projection,
 * and failure tracking into a single call.
 *
 * Usage:
 * ```ts
 * await processEventOnce(
 *   { eventKey: 'booking:created:42', workerId: 'booking_sync' },
 *   async () => {
 *     // apply side effects — called at most once per eventKey
 *     await applyBookingCreated(event);
 *   },
 *   { maxAttempts: 5 },
 * );
 * ```
 *
 * @param eventKey   - Globally unique key for this event (e.g. `"booking:42:created"`).
 * @param workerId   - Identifier for the calling worker.
 * @param project    - Async function that applies the domain side effects.
 * @param maxAttempts - Quarantine after this many failed attempts.
 */
export async function processEventOnce(
    {
        eventKey,
        workerId,
        correlationId,
        bookingId,
        operationId,
        providerEventId,
        provider,
    }: { eventKey: string; workerId: string } & ProviderEventContext,
    project: (context: CorrelationContext) => Promise<void>,
    { maxAttempts = 5 }: { maxAttempts?: number } = {},
): Promise<ServiceResponse<{ outcome: 'projected' | 'skipped' | 'dead_letter' }>> {
    // 1. Record in inbox — idempotent; duplicate delivery → isNew = false.
    //    Correlation IDs and provider event ids are persisted so a restart can
    //    restore the context and deduplicate redelivered provider events.
    const inboxResult = await recordEventInbox(eventKey, workerId, {
        correlationId,
        bookingId,
        operationId,
        providerEventId,
        provider,
    });
    if (!inboxResult.success) {
        finish('failed');
        return { success: false, error: inboxResult.error };
    }

    // 2. Check if already projected (covers restarts that skip the inbox insert)
    const projectedResult = await isEventProjected(eventKey);
    if (!projectedResult.success) {
        finish('failed');
        return { success: false, error: projectedResult.error };
    }
    if (projectedResult.data) {
        finish('duplicate');
        return { success: true, data: { outcome: 'skipped' } };
    }

    // 3. Restore correlation context from the inbox record.  On a fresh
    //    delivery this matches the caller's values; after a restart it is the
    //    only source of truth, so prefer the persisted record when present.
    const storedResult = await loadEventCorrelation(eventKey);
    const context: CorrelationContext = storedResult.success
        ? {
              correlationId: storedResult.data.correlationId ?? sanitizeCorrelationId(correlationId),
              bookingId: storedResult.data.bookingId ?? sanitizeCorrelationId(bookingId),
              operationId: storedResult.data.operationId ?? sanitizeCorrelationId(operationId),
          }
        : {
              correlationId: sanitizeCorrelationId(correlationId),
              bookingId: sanitizeCorrelationId(bookingId),
              operationId: sanitizeCorrelationId(operationId),
          };

    // 4. Attempt projection
    try {
        await project(context);

        const markResult = await markEventProjected(eventKey);
        if (!markResult.success) {
            console.error(
                `[LedgerSync] Failed to mark ${eventKey} projected${formatCorrelationContext(context)}: ${markResult.error}`,
            );
        }

        finish('projected');
        return { success: true, data: { outcome: 'projected' } };
    } catch (err) {
        const message = (err as Error).message;
        const failureClass = classifyReconciliationError(err);
        const failureResult = await recordEventAttemptFailure(eventKey, message);

        if (!failureResult.success) {
            finish('failed');
            return { success: false, error: failureResult.error };
        }

        metrics.reconciliationRetries.inc({ worker: workerId });

        // Hard mismatches go straight to operator review; transient delays
        // retry until maxAttempts is exhausted.
        if (
            failureClass !== 'transient_delay' ||
            failureResult.data.attempts >= maxAttempts
        ) {
            await quarantineEvent(eventKey, message, context, failureClass);
            return { success: true, data: { outcome: 'dead_letter' } };
        }

        console.warn(
            `[LedgerSync] Projection failed event_key=${eventKey} attempt=${failureResult.data.attempts}` +
                `${formatCorrelationContext(context)} error=${JSON.stringify(redactForLog(message))}`,
        );

        return {
            success: false,
            error: `Projection failed (attempt ${failureResult.data.attempts})${formatCorrelationContext(context)}: ${message}`,
        };
    }
}

/**
 * Classify a projection error into a reconciliation failure class.
 *
 * Transient delays (network/timeouts/rate limits) are separated from hard
 * mismatches so they are retried rather than surfaced as discrepancies.
 */
export function classifyReconciliationError(err: unknown): ReconciliationFailureClass {
    const message = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
    if (/amount|mismatch.*amount|underpaid|overpaid/.test(message)) return 'amount_mismatch';
    if (/account|wallet|address/.test(message)) return 'account_mismatch';
    if (/booking|reservation/.test(message)) return 'booking_mismatch';
    if (/timeout|timed out|network|econn|rate.?limit|temporar|unavailable|503|429/.test(message)) {
        return 'transient_delay';
    }
    return 'unknown_event';
}

// ─── Payment Reconciliation ───────────────────────────────────────────────────

/**
 * A single immutable payment event as stored in the payment ledger.
 *
 * Events are append-only: each attempt or state transition produces a new
 * record rather than mutating a prior one.  The current payment status is
 * *derived* from the ordered set of events, never stored as mutable state.
 */
export interface PaymentLedgerEvent {
    /** Globally unique event id (idempotency key for the ledger append). */
    event_id: string;
    /** Booking this event belongs to. */
    booking_id: string;
    /** Quote the payment was created against, when known. */
    quote_id: string | null;
    /** Payment provider (e.g. `stripe`, `circle`). */
    provider: string;
    /** Network for on-chain payments (e.g. `ethereum`, `stellar`); null for fiat. */
    network: string | null;
    /** Amount in minor units as a decimal string — exact currency precision. */
    amount: string;
    /** ISO-4217 currency code (e.g. `USD`, `USDC`). */
    currency: string;
    /** Provider-side reference (charge id, tx hash, etc.). */
    external_reference: string | null;
    /** Correlation id propagated across every external call. */
    correlation_id: string | null;
    /** Event kind: attempt, authorization, capture, failure, refund, etc. */
    event_type: PaymentEventType;
    /** Monotonically increasing provider sequence, when available. */
    provider_sequence: string | null;
    /** When the provider reported the event (may arrive out of order). */
    occurred_at: string;
}

export type PaymentEventType =
    | 'attempt'
    | 'authorized'
    | 'captured'
    | 'failed'
    | 'refunded'
    | 'cancelled';

export type DerivedPaymentStatus =
    | 'pending'
    | 'authorized'
    | 'captured'
    | 'failed'
    | 'refunded'
    | 'cancelled';

/** Terminal event types that must not be overridden by later, stale events. */
const TERMINAL_EVENT_TYPES: ReadonlySet<PaymentEventType> = new Set([
    'captured',
    'failed',
    'refunded',
    'cancelled',
]);

/**
 * Derive the current payment status from the stored event history.
 *
 * The derivation is deterministic and order-independent: events are sorted by
 * `provider_sequence` (falling back to `occurred_at`, then `event_id`) so that
 * out-of-order delivery yields the same result as in-order delivery.  Once a
 * terminal event is reached, later non-terminal events cannot regress it.
 *
 * This is a pure function — the same event set always produces the same status,
 * which is what makes the derived status reproducible from stored events.
 */
export function derivePaymentStatus(events: readonly PaymentLedgerEvent[]): DerivedPaymentStatus {
    if (events.length === 0) return 'pending';

    const ordered = [...events].sort(comparePaymentEvents);

    let status: DerivedPaymentStatus = 'pending';
    for (const event of ordered) {
        switch (event.event_type) {
            case 'attempt':
                if (status === 'pending') status = 'pending';
                break;
            case 'authorized':
                if (status === 'pending') status = 'authorized';
                break;
            case 'captured':
                status = 'captured';
                break;
            case 'failed':
                if (status !== 'captured' && status !== 'refunded') status = 'failed';
                break;
            case 'refunded':
                if (status === 'captured') status = 'refunded';
                break;
            case 'cancelled':
                if (status === 'pending' || status === 'authorized') status = 'cancelled';
                break;
        }
    }

    return status;
}

/**
 * Total captured amount (minor units) derived from the event history.
 *
 * Duplicate `captured` events sharing the same `event_id` are collapsed so a
 * redelivered callback cannot double-count the financial effect.
 */
export function deriveCapturedAmount(events: readonly PaymentLedgerEvent[]): bigint {
    const seen = new Set<string>();
    let total = 0n;
    for (const event of events) {
        if (event.event_type !== 'captured') continue;
        if (seen.has(event.event_id)) continue;
        seen.add(event.event_id);
        total += BigInt(event.amount);
    }
    return total;
}

function comparePaymentEvents(a: PaymentLedgerEvent, b: PaymentLedgerEvent): number {
    if (a.provider_sequence !== null && b.provider_sequence !== null) {
        const sa = BigInt(a.provider_sequence);
        const sb = BigInt(b.provider_sequence);
        if (sa !== sb) return sa < sb ? -1 : 1;
    }
    if (a.occurred_at !== b.occurred_at) {
        return a.occurred_at < b.occurred_at ? -1 : 1;
    }
    return a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0;
}

export interface ReconciliationReport {
    booking_id: string;
    derived_status: DerivedPaymentStatus;
    captured_amount: string;
    /** Event ids that were received more than once (duplicates collapsed). */
    duplicate_event_ids: string[];
    /** True when the derived status is terminal and no further action is needed. */
    settled: boolean;
    /** True when no provider callback has been observed for this booking. */
    missing_provider_callback: boolean;
    /**
     * True when the booking has a deferred escrow operation that has not yet
     * been confirmed by the provider.  Operators use this to distinguish a
     * genuinely unpaid booking from one whose confirmation is still queued.
     */
    pending_escrow_confirmation: boolean;
    /**
     * True when the derived state is consistent with the provider's reported
     * state (or no provider state was supplied).  False signals a divergence
     * that requires operator reconciliation.
     */
    reconciled: boolean;
    /** Human-readable reconciliation notes for operators (never secrets). */
    reconciliation_notes: string[];
}

/**
 * Reconcile a booking's stored payment events into a reproducible report.
 *
 * Handles the three failure modes support cares about:
 *  - **duplicate** callbacks: collapsed by `event_id`, no double financial effect;
 *  - **out-of-order** callbacks: ordering is normalized before derivation;
 *  - **missing** provider callbacks: surfaced via `missing_provider_callback`.
 */
export function reconcilePaymentEvents(
    bookingId: string,
    events: readonly PaymentLedgerEvent[],
    options: {
        /** Provider-reported status, when available after recovery. */
        providerStatus?: DerivedPaymentStatus | null;
        /** True when a deferred escrow confirmation is still queued. */
        pendingEscrowConfirmation?: boolean;
    } = {},
): ReconciliationReport {
    const counts = new Map<string, number>();
    for (const event of events) {
        counts.set(event.event_id, (counts.get(event.event_id) ?? 0) + 1);
    }
    const duplicate_event_ids = [...counts.entries()]
        .filter(([, count]) => count > 1)
        .map(([id]) => id)
        .sort();

    const derived_status = derivePaymentStatus(events);
    const captured_amount = deriveCapturedAmount(events).toString();

    const hasProviderCallback = events.some(
        (e) => e.external_reference !== null && e.event_type !== 'attempt',
    );

    const pending_escrow_confirmation = options.pendingEscrowConfirmation === true;
    const reconciliation_notes: string[] = [];

    if (duplicate_event_ids.length > 0) {
        reconciliation_notes.push(
            `collapsed ${duplicate_event_ids.length} duplicate event(s)`,
        );
    }
    if (!hasProviderCallback) {
        reconciliation_notes.push('no provider callback observed');
    }
    if (pending_escrow_confirmation) {
        reconciliation_notes.push('deferred escrow confirmation still queued');
    }

    let reconciled = true;
    const providerStatus = options.providerStatus ?? null;
    if (providerStatus !== null && providerStatus !== derived_status) {
        reconciled = false;
        reconciliation_notes.push(
            `provider reported ${providerStatus} but ledger derives ${derived_status}`,
        );
    }

    return {
        booking_id: bookingId,
        derived_status,
        captured_amount,
        duplicate_event_ids,
        settled: TERMINAL_EVENT_TYPES.has(
            derived_status === 'captured'
                ? 'captured'
                : derived_status === 'failed'
                    ? 'failed'
                    : derived_status === 'refunded'
                        ? 'refunded'
                        : derived_status === 'cancelled'
                            ? 'cancelled'
                            : 'attempt',
        ),
        missing_provider_callback: !hasProviderCallback,
        pending_escrow_confirmation,
        reconciled,
        reconciliation_notes,
    };
}

// ─── Deferred Escrow Reconciliation ───────────────────────────────────────────

/**
 * A deferred escrow operation queued while the provider was unavailable.
 *
 * Deferred operations are durable (persisted in the inbox) and keyed by a
 * deterministic `operation_key` so replay after recovery cannot duplicate the
 * provider call or the resulting ledger event.
 */
export interface DeferredEscrowOperation {
    /** Deterministic idempotency key, e.g. `escrow:confirm:booking:42`. */
    operation_key: string;
    booking_id: string;
    /** Kind of escrow action that was deferred. */
    operation_type: 'create_escrow' | 'confirm_escrow' | 'release_funds' | 'refund';
    /** Correlation id propagated across the deferred call. */
    correlation_id: string | null;
    /** ISO timestamp when the operation was queued. */
    queued_at: string;
    /** Number of delivery attempts so far. */
    attempts: number;
}

export interface EscrowReconciliationOutcome {
    booking_id: string;
    /** Operations that were applied during this reconciliation pass. */
    applied_operations: string[];
    /** Operations skipped because they were already applied (idempotent). */
    skipped_operations: string[];
    /** Operations that failed and remain queued for a later pass. */
    failed_operations: string[];
    /** Final derived payment status after reconciliation. */
    derived_status: DerivedPaymentStatus;
    /** True when the booking is fully reconciled with the provider. */
    reconciled: boolean;
    /** Operator-facing notes describing what happened. */
    notes: string[];
}

/**
 * Reconcile deferred escrow operations for a booking after provider recovery.
 *
 * Guarantees:
 *  - Each deferred operation is applied at most once, keyed by
 *    `operation_key`, so recovery replays cannot duplicate provider calls or
 *    ledger events.
 *  - A booking is never marked escrowed/paid unless the provider confirms it;
 *    failed operations remain queued and are reported to operators.
 *  - The returned outcome exposes reconciliation state for both users (via
 *    `derived_status`/`reconciled`) and operators (via `notes`).
 *
 * @param bookingId  - Booking being reconciled.
 * @param operations - Durable deferred operations queued during the outage.
 * @param apply      - Applies one operation against the provider.  Must be
 *                     idempotent with respect to `operation_key`.
 * @param events     - Payment ledger events observed so far for the booking.
 * @param options.providerStatus - Provider-reported status after recovery.
 */
export async function reconcileDeferredEscrowOperations(
    bookingId: string,
    operations: readonly DeferredEscrowOperation[],
    apply: (operation: DeferredEscrowOperation) => Promise<void>,
    events: readonly PaymentLedgerEvent[] = [],
    options: { providerStatus?: DerivedPaymentStatus | null } = {},
): Promise<ServiceResponse<EscrowReconciliationOutcome>> {
    const applied_operations: string[] = [];
    const skipped_operations: string[] = [];
    const failed_operations: string[] = [];
    const notes: string[] = [];

    // Deterministic ordering so recovery passes are reproducible.
    const ordered = [...operations].sort((a, b) =>
        a.queued_at < b.queued_at ? -1 : a.queued_at > b.queued_at ? 1 : a.operation_key < b.operation_key ? -1 : 1,
    );

    for (const operation of ordered) {
        const outcome = await processEventOnce(
            {
                eventKey: operation.operation_key,
                workerId: 'escrow_reconcile',
                correlationId: operation.correlation_id,
                bookingId: operation.booking_id,
                operationId: operation.operation_key,
            },
            async () => {
                await apply(operation);
            },
            { maxAttempts: 5 },
        );

        if (!outcome.success) {
            failed_operations.push(operation.operation_key);
            notes.push(`operation ${operation.operation_key} failed and remains queued`);
            continue;
        }

        if (outcome.data.outcome === 'skipped') {
            skipped_operations.push(operation.operation_key);
        } else if (outcome.data.outcome === 'projected') {
            applied_operations.push(operation.operation_key);
        } else {
            failed_operations.push(operation.operation_key);
            notes.push(`operation ${operation.operation_key} dead-lettered`);
        }
    }

    const report = reconcilePaymentEvents(bookingId, events, {
        providerStatus: options.providerStatus ?? null,
        pendingEscrowConfirmation: failed_operations.length > 0,
    });

    notes.push(...report.reconciliation_notes);

    if (applied_operations.length > 0) {
        notes.push(`applied ${applied_operations.length} deferred operation(s)`);
    }
    if (skipped_operations.length > 0) {
        notes.push(`skipped ${skipped_operations.length} already-applied operation(s)`);
    }

    const reconciled = report.reconciled && failed_operations.length === 0;

    console.info(
        `[LedgerSync] RECONCILE booking_id=${bookingId} derived_status=${report.derived_status} ` +
            `applied=${applied_operations.length} skipped=${skipped_operations.length} ` +
            `failed=${failed_operations.length} reconciled=${reconciled}`,
    );

    return {
        success: true,
        data: {
            booking_id: bookingId,
            applied_operations,
            skipped_operations,
            failed_operations,
            derived_status: report.derived_status,
            reconciled,
            notes,
        },
    };
}

/**
 * Compare an off-chain booking record against the derived payment state and
 * classify any discrepancy.  Returns `null` when the two agree.
 *
 * Never settles a booking: callers must route a non-null classification to
 * `recordDiscrepancyForReview` so the discrepancy is visible to operators.
 */
export function classifyBookingDiscrepancy(
    booking: { id: string; expected_amount?: string | null; currency?: string | null },
    events: readonly PaymentLedgerEvent[],
): ReconciliationFailureClass | null {
    if (events.length === 0) return 'transient_delay';

    const foreign = events.find((e) => e.booking_id !== booking.id);
    if (foreign) return 'booking_mismatch';

    if (booking.currency) {
        const currencyMismatch = events.find(
            (e) => e.event_type !== 'attempt' && e.currency !== booking.currency,
        );
        if (currencyMismatch) return 'amount_mismatch';
    }

    if (booking.expected_amount) {
        const captured = deriveCapturedAmount(events);
        const expected = BigInt(booking.expected_amount);
        if (captured > 0n && captured !== expected) return 'amount_mismatch';
    }

    return null;
}

/**
 * Emit queue-age and retry metrics for the operator review queue.
 */
export function recordReviewQueueMetrics(records: readonly InboxRecord[]): void {
    const now = Date.now();
    for (const record of records) {
        const receivedAt = Date.parse(record.received_at);
        if (!Number.isNaN(receivedAt)) {
            const ageSeconds = Math.max(0, Math.floor((now - receivedAt) / 1000));
            metrics.reconciliationQueueAgeSeconds.set(
                { worker: record.worker_id },
                ageSeconds,
            );
        }
    }
}
