/**
 * Idempotency service — stores and replays responses for idempotent POST
 * requests so that network retries and double-clicks never create duplicate
 * bookings or escrow transactions.
 *
 * Keys are scoped per user (the unique constraint is on (user_id, key)) and
 * expire after RETENTION_HOURS hours.  Expired rows are purged by the
 * scheduled cleanup in cleanup-schedular.ts.
 *
 * Algorithm
 * ---------
 * 1. Controller reads the `Idempotency-Key` header and the authenticated
 *    user-id, then calls `lookup(userId, key)`.
 * 2. If a record is found AND the stored request_hash matches the current
 *    request hash → replay the stored response (HTTP 200/201 with original
 *    body).
 * 3. If a record is found BUT the hash differs → return 422 (key reused with
 *    a different payload).
 * 4. If no record is found → let the request proceed, then call
 *    `store(userId, key, requestHash, responseBody, statusCode)`.
 *
 * Request hash
 * ------------
 * We hash the serialised JSON body with SHA-256 (hex) so that reordered keys
 * or whitespace differences in a textually-equivalent body are treated as the
 * same request.  The hash is stored as a 64-character hex string that fits
 * cleanly into `VARCHAR(64)`.
 *
 * Correlation
 * -----------
 * Each record also persists the originating `correlation_id`, `booking_id`
 * and `operation_id` so that deferred work (queue records, retries, workers)
 * can restore the operation context after a restart.  These are non-secret
 * identifiers only — auth headers, wallet secrets and full payment payloads
 * are never persisted or logged here.
 */

import { createHash } from 'node:crypto';
import { supabase } from '@/config/supabase.js';
import type { ServiceResponse } from './index.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** How long an idempotency record is retained before it may be purged. */
export const IDEMPOTENCY_RETENTION_HOURS = 24;

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Non-secret identifiers that tie a request to its asynchronous work.
 * All fields are optional so callers that do not yet have them can omit them.
 */
export interface CorrelationContext {
  /** Request-scoped correlation id (e.g. from `X-Correlation-Id`). */
  correlation_id?: string | null;
  /** Booking id created or referenced by the request, if any. */
  booking_id?: string | null;
  /** Operation id for the deferred unit of work, if any. */
  operation_id?: string | null;
}

export interface IdempotencyRecord {
  id: string;
  key: string;
  user_id: string;
  request_hash: string;
  /** Stored as JSONB in the DB, returned as a plain JS object here. */
  response_body: Record<string, unknown>;
  status_code: number;
  /**
   * 'processing' = request in flight; 'completed' = safe to replay;
   * 'deferred' = operation queued for later execution (e.g. escrow provider
   * outage) and must be executed at most once by a worker.
   */
  status: 'processing' | 'completed' | 'deferred';
  /** Correlation id of the originating request (nonsecret). */
  correlation_id: string | null;
  /** Booking id associated with the request, if any (nonsecret). */
  booking_id: string | null;
  /** Operation id for deferred work, if any (nonsecret). */
  operation_id: string | null;
  created_at: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Produces a stable SHA-256 hex digest of `body`.
 *
 * The body object is serialised with sorted keys so that `{b:1,a:2}` and
 * `{a:2,b:1}` produce the same hash.
 */
export function hashRequestBody(body: unknown): string {
  return createHash('sha256').update(stableSerialize(body)).digest('hex');
}

/**
 * Deterministic JSON serialisation: object keys are sorted at every depth and
 * array order is preserved. Nested key reordering must not turn a retry into a
 * "different payload" conflict.
 */
function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableSerialize(item)}`)
    .join(',')}}`;
}

/** Keys whose values must never be persisted or logged. */
const SENSITIVE_KEYS = new Set([
  'authorization',
  'auth',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'secret',
  'wallet_secret',
  'private_key',
  'seed_phrase',
  'mnemonic',
  'password',
  'card_number',
  'cvv',
  'cvc',
  'payment_payload',
  'payment_credentials',
]);

/**
 * Recursively redact sensitive values from a response body before it is
 * persisted.  Auth headers, wallet secrets and full payment payloads are
 * replaced with `'[REDACTED]'` so they can never leak into the idempotency
 * store (and therefore never into replay responses or logs).
 */
export function redactForStorage(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactForStorage(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : redactForStorage(v);
    }
    return out;
  }
  return value;
}

/** Normalise a correlation context, coercing missing values to `null`. */
function normaliseCorrelation(ctx?: CorrelationContext): Required<CorrelationContext> {
  return {
    correlation_id: ctx?.correlation_id ?? null,
    booking_id: ctx?.booking_id ?? null,
    operation_id: ctx?.operation_id ?? null,
  };
}

// ─── Service ──────────────────────────────────────────────────────────────────

/**
 * Look up an existing idempotency record for `(userId, key)`.
 *
 * @returns
 *   - `{ success: true, data: IdempotencyRecord }` if a live record exists.
 *   - `{ success: true, data: null }` if no record exists (first request).
 *   - `{ success: false, error }` on a database error.
 */
export async function lookup(
  userId: string,
  key: string,
): Promise<ServiceResponse<IdempotencyRecord | null>> {
  const cutoff = new Date(Date.now() - IDEMPOTENCY_RETENTION_HOURS * 60 * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from('idempotency_keys')
    .select('*')
    .eq('user_id', userId)
    .eq('key', key)
    .gte('created_at', cutoff)
    .maybeSingle();

  if (error) {
    return { success: false, error: `Idempotency lookup failed: ${error.message}` };
  }

  return { success: true, data: data as IdempotencyRecord | null };
}

/**
 * Atomically claim an idempotency key with status='processing'.
 *
 * Returns `{ claimed: true, id }` when this call wins the INSERT race and may
 * proceed with the real request.  Returns `{ claimed: false, existing }` when a
 * record already exists (either in-flight or completed) so the caller can
 * replay or reject.
 *
 * @param userId      - Authenticated user ID (scopes the key).
 * @param key         - Value of the `Idempotency-Key` header.
 * @param requestHash - SHA-256 hex digest of the canonical request body.
 * @param correlation - Nonsecret correlation identifiers to persist so that
 *                      deferred work can restore the operation context.
 */
export async function lockKey(
  userId: string,
  key: string,
  requestHash: string,
  correlation?: CorrelationContext,
): Promise<ServiceResponse<{ claimed: true; id: string } | { claimed: false; existing: IdempotencyRecord }>> {
  const cutoff = new Date(Date.now() - IDEMPOTENCY_RETENTION_HOURS * 60 * 60 * 1000).toISOString();
  const ctx = normaliseCorrelation(correlation);

  const { data: inserted, error: insertError } = await supabase
    .from('idempotency_keys')
    .insert({
      key,
      user_id: userId,
      request_hash: requestHash,
      response_body: {},
      status_code: 0,
      status: 'processing',
      correlation_id: ctx.correlation_id,
      booking_id: ctx.booking_id,
      operation_id: ctx.operation_id,
    })
    .select('id')
    .single();

  if (!insertError && inserted) {
    return { success: true, data: { claimed: true, id: (inserted as { id: string }).id } };
  }

  // Unique constraint fired — fetch the existing record.
  const { data: existing, error: fetchError } = await supabase
    .from('idempotency_keys')
    .select('*')
    .eq('user_id', userId)
    .eq('key', key)
    .gte('created_at', cutoff)
    .maybeSingle();

  if (fetchError || !existing) {
    return { success: false, error: `Idempotency lock failed: ${fetchError?.message ?? 'record not found'}` };
  }

  return { success: true, data: { claimed: false, existing: existing as IdempotencyRecord } };
}

/**
 * Complete a previously claimed idempotency record by storing the response.
 *
 * @param id          - UUID of the record returned by lockKey.
 * @param responseBody - The JSON-serialisable response body that was sent.
 * @param statusCode  - The HTTP status code that was sent (e.g. 201).
 * @param correlation - Optional correlation identifiers to persist/update
 *                      (e.g. a booking_id discovered while handling the request).
 */
export async function completeKey(
  id: string,
  responseBody: Record<string, unknown>,
  statusCode: number,
  correlation?: CorrelationContext,
): Promise<ServiceResponse<void>> {
  const update: Record<string, unknown> = {
    status: 'completed',
    response_body: redactForStorage(responseBody),
    status_code: statusCode,
  };

  if (correlation) {
    const ctx = normaliseCorrelation(correlation);
    if (ctx.correlation_id !== null) update.correlation_id = ctx.correlation_id;
    if (ctx.booking_id !== null) update.booking_id = ctx.booking_id;
    if (ctx.operation_id !== null) update.operation_id = ctx.operation_id;
  }

  const { error } = await supabase
    .from('idempotency_keys')
    .update(update)
    .eq('id', id);

  if (error) {
    return { success: false, error: `Idempotency complete failed: ${error.message}` };
  }

  return { success: true };
}

/**
 * Release a processing record when the underlying request fails, so the key
 * can be retried with the same payload.
 */
export async function releaseKey(id: string): Promise<void> {
  await supabase.from('idempotency_keys').delete().eq('id', id).eq('status', 'processing');
}

// ─── Deferred operations ──────────────────────────────────────────────────────

/**
 * Durable record of an operation that was deferred because a downstream
 * provider (e.g. Trustless Work escrow) was unavailable.
 *
 * The `operation_id` is a stable, caller-supplied identifier (typically
 * derived from the booking id and operation type) so that recovery workers
 * can re-attempt the operation without creating duplicate provider calls or
 * duplicate payment attempts.
 */
export interface DeferredOperation {
  operation_id: string;
  user_id: string;
  /** Logical operation type, e.g. 'escrow.create' or 'escrow.fund'. */
  operation_type: string;
  /** Nonsecret payload needed to execute the operation later. */
  payload: Record<string, unknown>;
  /** 'pending' = awaiting execution; 'completed' = executed once. */
  status: 'pending' | 'completed';
  correlation_id: string | null;
  booking_id: string | null;
  /** Number of execution attempts made so far (bounded by the worker). */
  attempts: number;
  /** Last error message observed, if any (nonsecret). */
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Enqueue a deferred operation keyed by a stable `operation_id`.
 *
 * The insert is idempotent: if a record with the same `operation_id` already
 * exists (e.g. a retry of the same request during an outage), the existing
 * record is returned instead of creating a duplicate.  This guarantees that
 * recovery after an outage never duplicates provider calls or payment
 * attempts.
 *
 * @returns `{ success: true, data: { operation, created } }` where `created`
 *          is `true` when this call inserted the record and `false` when an
 *          existing record was returned.
 */
export async function enqueueDeferredOperation(
  operationId: string,
  userId: string,
  operationType: string,
  payload: Record<string, unknown>,
  correlation?: CorrelationContext,
): Promise<ServiceResponse<{ operation: DeferredOperation; created: boolean }>> {
  const ctx = normaliseCorrelation(correlation);
  const now = new Date().toISOString();

  const { data: inserted, error: insertError } = await supabase
    .from('deferred_operations')
    .insert({
      operation_id: operationId,
      user_id: userId,
      operation_type: operationType,
      payload: redactForStorage(payload),
      status: 'pending',
      correlation_id: ctx.correlation_id,
      booking_id: ctx.booking_id,
      attempts: 0,
      last_error: null,
      created_at: now,
      updated_at: now,
    })
    .select()
    .single();

  if (!insertError && inserted) {
    return {
      success: true,
      data: { operation: inserted as DeferredOperation, created: true },
    };
  }

  // Unique constraint on operation_id fired — return the existing record so
  // the caller can treat this as an idempotent no-op.
  const { data: existing, error: fetchError } = await supabase
    .from('deferred_operations')
    .select('*')
    .eq('operation_id', operationId)
    .maybeSingle();

  if (fetchError || !existing) {
    return {
      success: false,
      error: `Deferred operation enqueue failed: ${fetchError?.message ?? insertError?.message ?? 'record not found'}`,
    };
  }

  return {
    success: true,
    data: { operation: existing as DeferredOperation, created: false },
  };
}

/**
 * Fetch a deferred operation by its stable `operation_id`.
 */
export async function getDeferredOperation(
  operationId: string,
): Promise<ServiceResponse<DeferredOperation | null>> {
  const { data, error } = await supabase
    .from('deferred_operations')
    .select('*')
    .eq('operation_id', operationId)
    .maybeSingle();

  if (error) {
    return { success: false, error: `Deferred operation lookup failed: ${error.message}` };
  }

  return { success: true, data: (data as DeferredOperation | null) ?? null };
}

/**
 * Atomically claim a pending deferred operation for execution.
 *
 * Uses a conditional update (`status = 'pending'`) so that only one worker
 * can claim a given operation at a time.  Returns `{ claimed: true, operation }`
 * when this worker won the claim, or `{ claimed: false }` when the operation
 * is already completed or claimed by another worker.
 */
export async function claimDeferredOperation(
  operationId: string,
): Promise<ServiceResponse<{ claimed: true; operation: DeferredOperation } | { claimed: false }>> {
  const now = new Date().toISOString();

  const { data, error } = await supabase
    .from('deferred_operations')
    .update({ status: 'processing', updated_at: now })
    .eq('operation_id', operationId)
    .eq('status', 'pending')
    .select()
    .maybeSingle();

  if (error) {
    return { success: false, error: `Deferred operation claim failed: ${error.message}` };
  }

  if (!data) {
    return { success: true, data: { claimed: false } };
  }

  return {
    success: true,
    data: { claimed: true, operation: data as DeferredOperation },
  };
}

/**
 * Mark a deferred operation as completed after it has been executed exactly
 * once.  Only transitions from 'processing' are allowed so a completed
 * operation can never be re-executed.
 */
export async function completeDeferredOperation(
  operationId: string,
  result?: Record<string, unknown>,
): Promise<ServiceResponse<void>> {
  const now = new Date().toISOString();
  const update: Record<string, unknown> = {
    status: 'completed',
    updated_at: now,
    last_error: null,
  };
  if (result) {
    update.payload = redactForStorage(result);
  }

  const { error } = await supabase
    .from('deferred_operations')
    .update(update)
    .eq('operation_id', operationId)
    .eq('status', 'processing');

  if (error) {
    return { success: false, error: `Deferred operation complete failed: ${error.message}` };
  }

  return { success: true };
}

/**
 * Record a failed execution attempt and return the operation to 'pending' so
 * it can be retried later (bounded by the worker's retry policy).
 */
export async function failDeferredOperation(
  operationId: string,
  errorMessage: string,
): Promise<ServiceResponse<void>> {
  const now = new Date().toISOString();

  const { data: current, error: fetchError } = await supabase
    .from('deferred_operations')
    .select('attempts')
    .eq('operation_id', operationId)
    .maybeSingle();

  if (fetchError || !current) {
    return {
      success: false,
      error: `Deferred operation fail update failed: ${fetchError?.message ?? 'record not found'}`,
    };
  }

  const attempts = ((current as { attempts: number }).attempts ?? 0) + 1;

  const { error } = await supabase
    .from('deferred_operations')
    .update({
      status: 'pending',
      attempts,
      last_error: errorMessage,
      updated_at: now,
    })
    .eq('operation_id', operationId)
    .eq('status', 'processing');

  if (error) {
    return { success: false, error: `Deferred operation fail update failed: ${error.message}` };
  }

  return { success: true };
}

/**
 * List pending deferred operations for a user (or all users when `userId` is
 * omitted) so operators and recovery workers can inspect the queue.
 */
export async function listDeferredOperations(
  userId?: string,
): Promise<ServiceResponse<DeferredOperation[]>> {
  let query = supabase
    .from('deferred_operations')
    .select('*')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });

  if (userId) {
    query = query.eq('user_id', userId);
  }

  const { data, error } = await query;

  if (error) {
    return { success: false, error: `Deferred operation list failed: ${error.message}` };
  }

  return { success: true, data: (data as DeferredOperation[]) ?? [] };
}

/**
 * Persist an idempotency record after a successful (or deterministic) response.
 *
 * An `upsert` with `ignoreDuplicates: false` ensures that if two concurrent
 * requests with the same key slip through the lookup guard at the same time,
 * only the first insert wins and subsequent ones are treated as conflicts that
 * can be resolved by the caller's next `lookup()`.
 *
 * @param userId      - Authenticated user ID (scopes the key).
 * @param key         - Value of the `Idempotency-Key` header.
 * @param requestHash - SHA-256 hex digest of the canonical request body.
 * @param responseBody - The JSON-serialisable response body that was sent.
 * @param statusCode  - The HTTP status code that was sent (e.g. 201).
 * @param correlation - Nonsecret correlation identifiers to persist.
 */
export async function store(
  userId: string,
  key: string,
  requestHash: string,
  responseBody: Record<string, unknown>,
  statusCode: number,
  correlation?: CorrelationContext,
): Promise<ServiceResponse<IdempotencyRecord>> {
  const ctx = normaliseCorrelation(correlation);

  const { data, error } = await supabase
    .from('idempotency_keys')
    .insert({
      key,
      user_id: userId,
      request_hash: requestHash,
      response_body: redactForStorage(responseBody),
      status_code: statusCode,
      status: 'completed',
      correlation_id: ctx.correlation_id,
      booking_id: ctx.booking_id,
      operation_id: ctx.operation_id,
    })
    .select()
    .single();

  if (error) {
    return { success: false, error: `Idempotency store failed: ${error.message}` };
  }

  return { success: true, data: data as IdempotencyRecord };
}

/**
 * Restore the correlation context for a previously stored record.
 *
 * Workers and retry jobs call this to reattach the originating request,
 * booking and operation identifiers after a restart, without needing access to
 * the original request (and therefore without touching auth headers or
 * payment payloads).
 *
 * @returns `{ success: true, data: CorrelationContext }` when the record
 *          exists, or `{ success: false, error }` otherwise.
 */
export async function getCorrelation(
  id: string,
): Promise<ServiceResponse<CorrelationContext>> {
  const { data, error } = await supabase
    .from('idempotency_keys')
    .select('correlation_id, booking_id, operation_id')
    .eq('id', id)
    .maybeSingle();

  if (error) {
    return { success: false, error: `Idempotency correlation lookup failed: ${error.message}` };
  }
  if (!data) {
    return { success: false, error: 'Idempotency record not found' };
  }

  const row = data as Pick<IdempotencyRecord, 'correlation_id' | 'booking_id' | 'operation_id'>;
  return {
    success: true,
    data: {
      correlation_id: row.correlation_id ?? null,
      booking_id: row.booking_id ?? null,
      operation_id: row.operation_id ?? null,
    },
  };
}

/**
 * Delete all idempotency_keys rows older than `retentionHours`.
 * Called by the scheduled cleanup job.
 *
 * @returns The number of rows deleted, or an error message.
 */
export async function purgeExpired(
  retentionHours: number = IDEMPOTENCY_RETENTION_HOURS,
): Promise<ServiceResponse<{ deleted: number }>> {
  const cutoff = new Date(Date.now() - retentionHours * 60 * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from('idempotency_keys')
    .delete()
    .lt('created_at', cutoff)
    .select('id');

  if (error) {
    return { success: false, error: `Idempotency purge failed: ${error.message}` };
  }

  const deleted = Array.isArray(data) ? data.length : 0;
  return { success: true, data: { deleted } };
}
