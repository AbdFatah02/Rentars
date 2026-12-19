/**
 * Reconciliation Operations Controller (#772)
 *
 * Provides support staff and finance operators with a restricted, audited view
 * of payment/booking reconciliation mismatches.
 *
 * Design principles:
 *  - No raw PII beyond what is strictly needed (no email, no full wallet key).
 *  - No secret payloads (provider API keys, XDR blobs) in responses.
 *  - Every manual action (retry, escalate) requires a reason and is audited.
 *  - All mutating operations are idempotent.
 *  - Pagination prevents unbounded result sets.
 *
 * Role access (enforced by adminScope.middleware):
 *  - Read:  admin, finance, support    (admin:reconciliation:read)
 *  - Write: admin, finance only        (admin:reconciliation:write)
 */

import type { Response } from 'express';
import { z } from 'zod';
import { supabase } from '@/config/supabase.js';
import { auditLogger } from '@/services/auditLogger.service.js';
import type { AdminRequest } from '@/middleware/admin.middleware.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 20;

// ─── Validators ───────────────────────────────────────────────────────────────

const FAILURE_CLASSES = [
  'transient_delay',
  'amount_mismatch',
  'account_mismatch',
  'booking_mismatch',
  'unmatched_event',
  'unknown',
] as const;

const listQuerySchema = z.object({
  page:   z.coerce.number().int().min(1).default(1),
  limit:  z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  status: z.enum(['pending', 'mismatch', 'failed', 'escalated', 'resolved']).optional(),
  /** Only return cases older than this many minutes (default: 0 = all). */
  olderThanMinutes: z.coerce.number().int().min(0).default(0),
  /** Filter the operator review queue by discrepancy classification. */
  failureClass: z.enum(FAILURE_CLASSES).optional(),
  /** Only return cases that are unmatched/inconsistent and awaiting review. */
  needsReview: z.coerce.boolean().optional(),
});

const reviewSchema = z.object({
  reason: z.string().min(5, 'reason must be at least 5 characters').max(500),
  /** Operator decision for the review queue. Never settles a booking implicitly. */
  decision: z.enum(['acknowledge', 'mark_mismatch', 'escalate']).default('acknowledge'),
  failureClass: z.enum(FAILURE_CLASSES).optional(),
});

/**
 * Provider availability states surfaced to operators and users.
 * `unavailable` means the escrow provider is circuit-open: no funds are held
 * and no escrow confirmation may be implied.
 */
const PROVIDER_STATES = ['available', 'degraded', 'unavailable'] as const;
type ProviderState = (typeof PROVIDER_STATES)[number];

/**
 * Reconciliation states surfaced to operators and users.
 * `deferred` means the operation is durably queued and will be replayed
 * exactly once on provider recovery.
 */
const RECONCILIATION_STATES = [
  'in_sync',
  'pending',
  'deferred',
  'mismatch',
  'failed',
  'escalated',
  'resolved',
] as const;
type ReconciliationState = (typeof RECONCILIATION_STATES)[number];

const DEFAULT_HOLD_EXPIRY_MINUTES = 30;
=======

const retrySchema = z.object({
  reason: z.string().min(5, 'reason must be at least 5 characters').max(500),
});

const escalateSchema = z.object({
  reason:      z.string().min(5, 'reason must be at least 5 characters').max(500),
  escalateTo:  z.string().min(1, 'escalateTo must specify a team or person').max(200),
});

// ─── Row → safe DTO ───────────────────────────────────────────────────────────

/**
 * Strip any field that must never reach an operator console:
 *  - tenant's personal data beyond their ID
 *  - raw provider API payloads
 *  - internal secrets or XDR blobs
 */
// biome-ignore lint/suspicious/noExplicitAny: raw DB row
function toReconciliationDTO(row: any) {
  const providerState: ProviderState = PROVIDER_STATES.includes(row.provider_state)
    ? row.provider_state
    : 'available';

  // A case is only ever reported as escrowed when the provider confirmed it.
  // During an outage we must never imply funds are held.
  const escrowConfirmed = Boolean(row.escrow_hash || row.on_chain_id) && providerState !== 'unavailable';

  const reconciliationState: ReconciliationState = RECONCILIATION_STATES.includes(row.reconciliation_state)
    ? row.reconciliation_state
    : row.status === 'pending' && row.deferred_at
      ? 'deferred'
      : row.status === 'resolved'
        ? 'resolved'
        : row.status === 'escalated'
          ? 'escalated'
          : row.status === 'failed'
            ? 'failed'
            : row.status === 'mismatch'
              ? 'mismatch'
              : 'pending';

  const holdExpiresAt: string | null = row.hold_expires_at ?? null;
  const holdExpired = holdExpiresAt ? new Date(holdExpiresAt).getTime() <= Date.now() : false;

  return {
    id:                   row.id,
    bookingId:            row.booking_id,
    paymentId:            row.payment_id ?? null,
    tenantId:             row.tenant_id,          // pseudonymised; no email/name
    propertyId:           row.property_id,
    status:               row.status,
    failureClass:         row.failure_class ?? null,
    needsReview:          row.needs_review ?? false,
    providerEventId:      row.provider_event_id ?? null,
    checkpoint:           row.checkpoint ?? null,
    reconcileAttempts:    row.reconcile_attempts ?? 0,
    escrowHash:           row.escrow_hash ?? null, // on-chain TX reference
    onChainId:            row.on_chain_id ?? null,
    escrowConfirmed,
    // Provider availability + deferred operation status for operators/users.
    providerState,
    providerUnavailable:  providerState === 'unavailable',
    deferred:             reconciliationState === 'deferred',
    deferredAt:           row.deferred_at ?? null,
    deferredOperationId:  row.deferred_operation_id ?? null,
    // Unpaid hold expiry policy: holds are released when this timestamp passes.
    holdExpiresAt,
    holdExpired,
    lastReconcileAt:      row.last_reconcile_at ?? null,
    lastReconcileError:   row.last_reconcile_error ?? null,
    escalatedReason:      row.escalated_reason ?? null,
    escalatedTo:          row.escalated_to ?? null,
    escalatedAt:          row.escalated_at ?? null,
    // Correlation identifiers (nonsecret) so operators can trace a case
    // end-to-end through API and worker logs (#993).
    correlationId:        row.correlation_id ?? null,
    operationId:          row.operation_id ?? null,
    createdAt:            row.created_at,
    updatedAt:            row.updated_at,
    // Audit trail link (read-only; full records available via /admin/audit-logs)
    auditTrailRef:        `/api/v1/admin/audit-logs?resource_id=${row.booking_id}&resource_type=booking`,
  };
}

/**
 * Build a user-facing status summary that never implies funds are held
 * during a provider outage and clearly communicates hold expiry.
 */
export function toUserReconciliationStatus(row: any) {
  const dto = toReconciliationDTO(row);
  let message: string;
  if (dto.providerUnavailable) {
    message = dto.escrowConfirmed
      ? 'Escrow provider is temporarily unavailable. Your previous escrow confirmation is being verified; do not attempt a duplicate payment.'
      : 'Escrow provider is temporarily unavailable. No funds are held yet; your booking is reserved and will be confirmed automatically when the provider recovers. Do not attempt a duplicate payment.';
  } else if (dto.deferred) {
    message = 'Your escrow confirmation is queued and will be processed automatically. Do not attempt a duplicate payment.';
  } else if (dto.holdExpired) {
    message = 'Your unpaid hold has expired and the reservation has been released.';
  } else if (dto.escrowConfirmed) {
    message = 'Escrow confirmed.';
  } else {
    message = 'Awaiting escrow confirmation.';
  }

  return {
    bookingId: dto.bookingId,
    providerState: dto.providerState,
    reconciliationState: dto.reconciliationState,
    escrowConfirmed: dto.escrowConfirmed,
    deferred: dto.deferred,
    holdExpiresAt: dto.holdExpiresAt,
    holdExpired: dto.holdExpired,
    message,
  };
}

/**
 * Extract the nonsecret correlation identifiers for the current request.
 * These are safe to persist and log; they never contain auth headers,
 * wallet secrets, or payment payloads.
 */
function correlationContext(req: AdminRequest) {
  return {
    correlationId: req.correlationId ?? null,
    operationId:   req.operationId ?? null,
  };
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/reconciliation
 *
 * List reconciliation cases with optional status/age filters and pagination.
 *
 * Scopes required: admin:reconciliation:read
 */
export async function listReconciliationCases(req: AdminRequest, res: Response): Promise<void> {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const { page, limit, status, olderThanMinutes, failureClass, needsReview } = parsed.data;
  const offset = (page - 1) * limit;

  let query = supabase
    .from('reconciliation_cases')
    .select(
      'id, booking_id, payment_id, tenant_id, property_id, status, ' +
      'failure_class, needs_review, provider_event_id, checkpoint, ' +
      'reconcile_attempts, escrow_hash, on_chain_id, last_reconcile_at, ' +
      'last_reconcile_error, escalated_reason, escalated_to, escalated_at, ' +
      'correlation_id, operation_id, created_at, updated_at',
      { count: 'exact' },
    )
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (status) {
    query = query.eq('status', status);
  }

  if (failureClass) {
    query = query.eq('failure_class', failureClass);
  }

  if (needsReview) {
    query = query.eq('needs_review', true);
  }

  if (olderThanMinutes > 0) {
    const cutoff = new Date(Date.now() - olderThanMinutes * 60_000).toISOString();
    query = query.lt('created_at', cutoff);
  }

  const { data, error, count } = await query;

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: 'Unable to fetch reconciliation cases.' } });
    return;
  }

  res.json({
    data: (data ?? []).map(toReconciliationDTO),
    meta: {
      page,
      limit,
      total: count ?? 0,
      pages: Math.ceil((count ?? 0) / limit),
    },
  });
}

/**
 * GET /api/v1/admin/reconciliation/:id
 *
 * Retrieve a single reconciliation case with full audit trail reference.
 *
 * Scopes required: admin:reconciliation:read
 */
export async function getReconciliationCase(req: AdminRequest, res: Response): Promise<void> {
  const { id } = req.params;

  const { data, error } = await supabase
    .from('reconciliation_cases')
    .select(
      'id, booking_id, payment_id, tenant_id, property_id, status, ' +
      'failure_class, needs_review, provider_event_id, checkpoint, ' +
      'reconcile_attempts, escrow_hash, on_chain_id, last_reconcile_at, ' +
      'last_reconcile_error, escalated_reason, escalated_to, escalated_at, ' +
      'correlation_id, operation_id, created_at, updated_at',
    )
    .eq('id', id)
    .single();

  if (error || !data) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Reconciliation case not found.' } });
    return;
  }

  res.json({ data: toReconciliationDTO(data) });
}

/**
 * GET /api/v1/admin/reconciliation/provider-health
 *
 * Expose the current escrow-provider availability signal and a summary of
 * deferred operations and unpaid holds awaiting expiry. Operators use this to
 * decide whether retries are safe and to reconcile after recovery.
 *
 * Scopes required: admin:reconciliation:read
 */
export async function getProviderHealth(req: AdminRequest, res: Response): Promise<void> {
  const { data, error } = await supabase
    .from('reconciliation_cases')
    .select('status, provider_state, deferred_at, hold_expires_at')
    .in('status', ['pending', 'mismatch', 'failed', 'escalated']);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: 'Unable to fetch provider health.' } });
    return;
  }

  const rows = data ?? [];
  const now = Date.now();

  let deferredCount = 0;
  let expiredHoldCount = 0;
  let activeHoldCount = 0;
  let unavailableCount = 0;

  for (const row of rows) {
    if (row.deferred_at) deferredCount += 1;
    if (row.provider_state === 'unavailable') unavailableCount += 1;
    if (row.hold_expires_at) {
      if (new Date(row.hold_expires_at).getTime() <= now) expiredHoldCount += 1;
      else activeHoldCount += 1;
    }
  }

  // Derive an overall provider state from the recorded case states.
  const providerState: ProviderState =
    unavailableCount > 0 ? 'unavailable' : deferredCount > 0 ? 'degraded' : 'available';

  res.json({
    data: {
      providerState,
      providerUnavailable: providerState === 'unavailable',
      openCases: rows.length,
      deferredOperations: deferredCount,
      activeHolds: activeHoldCount,
      expiredHolds: expiredHoldCount,
      holdExpiryPolicyMinutes: DEFAULT_HOLD_EXPIRY_MINUTES,
      checkedAt: new Date().toISOString(),
    },
  });
}

/**
 * GET /api/v1/admin/reconciliation/:id/status
 *
 * Return the user-facing status summary for a booking's reconciliation case,
 * including provider availability, deferred operation state, and hold expiry.
 *
 * Scopes required: admin:reconciliation:read
 */
export async function getReconciliationStatus(req: AdminRequest, res: Response): Promise<void> {
  const { id } = req.params;

  const { data, error } = await supabase
    .from('reconciliation_cases')
    .select(
      'id, booking_id, payment_id, tenant_id, property_id, status, ' +
      'reconciliation_state, provider_state, deferred_at, deferred_operation_id, ' +
      'hold_expires_at, reconcile_attempts, escrow_hash, on_chain_id, last_reconcile_at, ' +
      'last_reconcile_error, escalated_reason, escalated_to, escalated_at, ' +
      'correlation_id, operation_id, created_at, updated_at',
    )
    .eq('id', id)
    .single();

  if (error || !data) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Reconciliation case not found.' } });
    return;
  }

  res.json({ data: toUserReconciliationStatus(data) });
}

/**
 * POST /api/v1/admin/reconciliation/:id/retry
 *
 * Trigger a safe retry of the reconciliation job for this case.
 *
 * - Idempotent: if the case is already resolved, returns 409.
 * - Requires reason (audited).
 * - Increments reconcile_attempts; marks status back to 'pending'.
 *
 * Scopes required: admin:reconciliation:write
 */
export async function retryReconciliationCase(req: AdminRequest, res: Response): Promise<void> {
  const { id } = req.params;

  const parsed = retrySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const { reason } = parsed.data;
  const { correlationId, operationId } = correlationContext(req);

  // Fetch current state
  const { data: existing, error: fetchErr } = await supabase
    .from('reconciliation_cases')
    .select('id, status, reconcile_attempts, booking_id, correlation_id, operation_id')
    .eq('id', id)
    .single();

  if (fetchErr || !existing) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Reconciliation case not found.' } });
    return;
  }

  if (existing.status === 'resolved') {
    res.status(409).json({
      error: { code: 'ALREADY_RESOLVED', message: 'This case is already resolved. No retry needed.' },
    });
    return;
  }

  if (existing.status === 'escalated') {
    res.status(409).json({
      error: { code: 'CASE_ESCALATED', message: 'This case has been escalated. Retry is not allowed until de-escalated.' },
    });
    return;
  }

  const { data: updated, error: updateErr } = await supabase
    .from('reconciliation_cases')
    .update({
      status: 'pending',
      reconcile_attempts: (existing.reconcile_attempts ?? 0) + 1,
      last_reconcile_at: new Date().toISOString(),
      last_reconcile_error: null,
      // Persist correlation context so the deferred retry (worker) can
      // restore it and remain traceable to the originating request (#993).
      correlation_id: correlationId ?? existing.correlation_id ?? null,
      operation_id: operationId ?? existing.operation_id ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .select()
    .single();

  if (updateErr || !updated) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: 'Failed to queue retry.' } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.settings_change',
    resourceType: 'booking',
    resourceId: existing.booking_id,
    success: true,
    meta: {
      operation: 'reconciliation_retry',
      caseId: id,
      bookingId: existing.booking_id,
      correlationId,
      operationId,
      reason,
      previousStatus: existing.status,
      reconcileAttempts: existing.reconcile_attempts,
    },
  });

  res.json({ data: toReconciliationDTO(updated), message: 'Reconciliation retry queued.' });
}

/**
 * POST /api/v1/admin/reconciliation/:id/escalate
 *
 * Escalate a stuck reconciliation case to a named team or person.
 *
 * - Idempotent: re-escalating updates the reason/target and audit log.
 * - Requires reason + escalateTo (both audited).
 *
 * Scopes required: admin:reconciliation:write
 */
export async function escalateReconciliationCase(req: AdminRequest, res: Response): Promise<void> {
  const { id } = req.params;

  const parsed = escalateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const { reason, escalateTo } = parsed.data;
  const { correlationId, operationId } = correlationContext(req);

  const { data: existing, error: fetchErr } = await supabase
    .from('reconciliation_cases')
    .select('id, status, booking_id')
    .eq('id', id)
    .single();

  if (fetchErr || !existing) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Reconciliation case not found.' } });
    return;
  }

  if (existing.status === 'resolved') {
    res.status(409).json({
      error: { code: 'ALREADY_RESOLVED', message: 'Cannot escalate a resolved case.' },
    });
    return;
  }

  const { data: updated, error: updateErr } = await supabase
    .from('reconciliation_cases')
    .update({
      status: 'escalated',
      escalated_reason: reason,
      escalated_to: escalateTo,
      escalated_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .select()
    .single();

  if (updateErr || !updated) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: 'Failed to escalate case.' } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.settings_change',
    resourceType: 'booking',
    resourceId: existing.booking_id,
    success: true,
    meta: {
      operation: 'reconciliation_escalate',
      caseId: id,
      bookingId: existing.booking_id,
      correlationId,
      operationId,
      reason,
      escalateTo,
      previousStatus: existing.status,
    },
  });

  res.json({ data: toReconciliationDTO(updated), message: 'Case escalated.' });
}

/**
 * POST /api/v1/admin/reconciliation/:id/resolve
 *
 * Mark a reconciliation case as manually resolved.
 *
 * - Terminal: once resolved, retry and escalate are blocked.
 * - Requires reason (audited).
 *
 * Scopes required: admin:reconciliation:write
 */
export async function resolveReconciliationCase(req: AdminRequest, res: Response): Promise<void> {
  const { id } = req.params;

  const parsed = retrySchema.safeParse(req.body); // same shape: { reason }
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const { reason } = parsed.data;
  const { correlationId, operationId } = correlationContext(req);

  const { data: existing, error: fetchErr } = await supabase
    .from('reconciliation_cases')
    .select('id, status, booking_id')
    .eq('id', id)
    .single();

  if (fetchErr || !existing) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Reconciliation case not found.' } });
    return;
  }

  if (existing.status === 'resolved') {
    res.status(409).json({
      error: { code: 'ALREADY_RESOLVED', message: 'Case is already resolved.' },
    });
    return;
  }

  const { data: updated, error: updateErr } = await supabase
    .from('reconciliation_cases')
    .update({
      status: 'resolved',
      last_reconcile_error: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .select()
    .single();

  if (updateErr || !updated) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: 'Failed to resolve case.' } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.settings_change',
    resourceType: 'booking',
    resourceId: existing.booking_id,
    success: true,
    meta: {
      operation: 'reconciliation_resolve',
      caseId: id,
      bookingId: existing.booking_id,
      correlationId,
      operationId,
      reason,
      previousStatus: existing.status,
    },
  });

  res.json({ data: toReconciliationDTO(updated), message: 'Case resolved.' });
}

/**
 * GET /api/v1/admin/reconciliation/queue/metrics
 *
 * Operator review queue metrics: queue age, failure class distribution and
 * retry counts. Read-only and bounded (no raw payloads).
 *
 * Scopes required: admin:reconciliation:read
 */
export async function getReconciliationQueueMetrics(req: AdminRequest, res: Response): Promise<void> {
  const { data, error } = await supabase
    .from('reconciliation_cases')
    .select('status, failure_class, reconcile_attempts, created_at, needs_review')
    .in('status', ['pending', 'mismatch', 'failed', 'escalated']);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: 'Unable to compute queue metrics.' } });
    return;
  }

  const rows = data ?? [];
  const now = Date.now();
  const byFailureClass: Record<string, number> = {};
  let totalRetries = 0;
  let oldestAgeMinutes = 0;
  let totalAgeMinutes = 0;
  let needsReviewCount = 0;

  for (const row of rows) {
    const cls = row.failure_class ?? 'unknown';
    byFailureClass[cls] = (byFailureClass[cls] ?? 0) + 1;
    totalRetries += row.reconcile_attempts ?? 0;
    const ageMinutes = Math.max(0, Math.floor((now - new Date(row.created_at).getTime()) / 60_000));
    totalAgeMinutes += ageMinutes;
    if (ageMinutes > oldestAgeMinutes) oldestAgeMinutes = ageMinutes;
    if (row.needs_review) needsReviewCount += 1;
  }

  res.json({
    data: {
      queueDepth: rows.length,
      needsReview: needsReviewCount,
      oldestAgeMinutes,
      averageAgeMinutes: rows.length > 0 ? Math.round(totalAgeMinutes / rows.length) : 0,
      totalRetries,
      byFailureClass,
    },
  });
}

/**
 * POST /api/v1/admin/reconciliation/:id/review
 *
 * Record an operator review decision for an unmatched or inconsistent event.
 * Reviewing never settles a booking: it only classifies/acknowledges the case
 * so it stays visible in the review queue until explicitly resolved.
 *
 * Scopes required: admin:reconciliation:write
 */
export async function reviewReconciliationCase(req: AdminRequest, res: Response): Promise<void> {
  const { id } = req.params;

  const parsed = reviewSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const { reason, decision, failureClass } = parsed.data;
  const { correlationId, operationId } = correlationContext(req);

  const { data: existing, error: fetchErr } = await supabase
    .from('reconciliation_cases')
    .select('id, status, booking_id, failure_class')
    .eq('id', id)
    .single();

  if (fetchErr || !existing) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Reconciliation case not found.' } });
    return;
  }

  if (existing.status === 'resolved') {
    res.status(409).json({
      error: { code: 'ALREADY_RESOLVED', message: 'Cannot review a resolved case.' },
    });
    return;
  }

  const nextStatus = decision === 'escalate' ? 'escalated' : existing.status;

  const { data: updated, error: updateErr } = await supabase
    .from('reconciliation_cases')
    .update({
      status: nextStatus,
      failure_class: failureClass ?? existing.failure_class ?? 'unknown',
      needs_review: decision === 'acknowledge' ? false : true,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .select()
    .single();

  if (updateErr || !updated) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: 'Failed to record review.' } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.settings_change',
    resourceType: 'booking',
    resourceId: existing.booking_id,
    success: true,
    meta: {
      operation: 'reconciliation_review',
      caseId: id,
      bookingId: existing.booking_id,
      correlationId,
      operationId,
      reason,
      decision,
      failureClass: failureClass ?? existing.failure_class ?? 'unknown',
      previousStatus: existing.status,
    },
  });

  res.json({ data: toReconciliationDTO(updated), message: 'Review recorded.' });
}
