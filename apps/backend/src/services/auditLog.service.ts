/**
 * Audit log service — immutable trail of sensitive admin/moderator actions.
 *
 * Entries are append-only: this module exposes no update/delete function,
 * and no route ever calls one.
 */

import { supabase } from '../config/supabase.js';
import type { ServiceResponse } from './index.js';
import { redactAuditMetadata } from './auditRedaction.js';

export interface AuditLogEntry {
  id: string;
  actor_id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface AuditLogFilters {
  actorId?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  /** ISO timestamp — only entries created at or after this instant. */
  since?: string;
  /** ISO timestamp — only entries created at or before this instant. */
  until?: string;
  limit?: number;
  /** Opaque cursor (created_at of the last row of the previous page). */
  cursor?: string;
}

export interface AuditLogPage {
  entries: AuditLogEntry[];
  /** Cursor to pass as `cursor` for the next page, or null when exhausted. */
  nextCursor: string | null;
}

/** Hard cap on rows returned per page — prevents unbounded table scans. */
export const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;

/**
 * Strip secrets and personal data from audit metadata before it is persisted.
 * Exported for testing; `record` always applies it.
 */
export function redactMetadata(
  metadata: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  return redactAuditMetadata(metadata) ?? {};
}

/**
 * Record an audit entry for a sensitive admin/moderator action.
 * Metadata is redacted at write time so secrets are never persisted.
 * Never throws — a logging failure must not block the action it describes.
 */
export async function record(
  actorId: string,
  action: string,
  targetType: string,
  targetId?: string | null,
  metadata?: Record<string, unknown>,
): Promise<ServiceResponse<AuditLogEntry>> {
  const { data, error } = await supabase
    .from('audit_logs')
    .insert({
      actor_id: actorId,
      action,
      target_type: targetType,
      target_id: targetId ?? null,
      metadata: redactMetadata(metadata),
    })
    .select()
    .single();

  if (error) {
    console.error(`[auditLog] Failed to record "${action}" on ${targetType}:`, error.message);
    return { success: false, error: error.message };
  }

  return { success: true, data: data as AuditLogEntry };
}

function isValidTimestamp(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

/** Clamp a requested page size into 1..MAX_PAGE_SIZE, defaulting when absent or invalid. */
export function clampPageSize(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_PAGE_SIZE;
  return Math.min(Math.max(Math.floor(requested), 1), MAX_PAGE_SIZE);
}

/**
 * List/filter audit log entries, newest first, with cursor pagination.
 *
 * Every request is bounded: at most MAX_PAGE_SIZE rows per page, so the table
 * is never returned whole. Filters (actor, action, target, time range) map to
 * the indexes created by migrations 00030 and 00059. Admin-only; the route
 * enforces the `admin:audit:read` scope.
 *
 * Invalid input returns statusCode 400; database failures return 500.
 */
export async function listAuditLogs(
  filters?: AuditLogFilters,
): Promise<ServiceResponse<AuditLogPage>> {
  const invalid = (error: string) => ({ success: false, error, statusCode: 400 });

  if (filters?.since !== undefined && !isValidTimestamp(filters.since)) {
    return invalid('Invalid "since" timestamp');
  }
  if (filters?.until !== undefined && !isValidTimestamp(filters.until)) {
    return invalid('Invalid "until" timestamp');
  }
  if (filters?.since && filters?.until && Date.parse(filters.since) > Date.parse(filters.until)) {
    return invalid('"since" must not be after "until"');
  }
  if (filters?.cursor !== undefined && !isValidTimestamp(filters.cursor)) {
    return invalid('Invalid cursor');
  }

  const limit = clampPageSize(filters?.limit);

  let query = supabase.from('audit_logs').select('*');

  if (filters?.actorId) query = query.eq('actor_id', filters.actorId);
  if (filters?.action) query = query.eq('action', filters.action);
  if (filters?.targetType) query = query.eq('target_type', filters.targetType);
  if (filters?.targetId) query = query.eq('target_id', filters.targetId);
  if (filters?.since) query = query.gte('created_at', filters.since);
  if (filters?.until) query = query.lte('created_at', filters.until);
  if (filters?.cursor) query = query.lt('created_at', filters.cursor);

  // Fetch one extra row to determine whether another page exists.
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(limit + 1);

  if (error) return { success: false, error: error.message, statusCode: 500 };

  const rows = (data ?? []) as AuditLogEntry[];
  const hasMore = rows.length > limit;
  const entries = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore && entries.length > 0 ? entries[entries.length - 1].created_at : null;

  return { success: true, data: { entries, nextCursor } };
}

/**
 * Fetch a single audit entry by id. Metadata is re-redacted on read so that
 * legacy rows written before write-time redaction never leak secrets.
 */
export async function getAuditLogById(
  id: string,
): Promise<ServiceResponse<AuditLogEntry>> {
  const { data, error } = await supabase
    .from('audit_logs')
    .select('*')
    .eq('id', id)
    .single();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: false, error: 'Audit log entry not found' };

  const entry = data as AuditLogEntry;
  return {
    success: true,
    data: { ...entry, metadata: redactMetadata(entry.metadata) },
  };
}

/** Audit action names for moderation evidence lifecycle events. */
export const EVIDENCE_AUDIT_ACTIONS = {
  ACCESSED: 'moderation_evidence.accessed',
  DENIED: 'moderation_evidence.access_denied',
  RETENTION_CLEANUP: 'moderation_evidence.retention_cleanup',
  LEGAL_HOLD_APPLIED: 'moderation_evidence.legal_hold_applied',
  LEGAL_HOLD_RELEASED: 'moderation_evidence.legal_hold_released',
  DELETION_BLOCKED_BY_HOLD: 'moderation_evidence.deletion_blocked_by_hold',
} as const;

export type EvidenceAuditAction =
  (typeof EVIDENCE_AUDIT_ACTIONS)[keyof typeof EVIDENCE_AUDIT_ACTIONS];

export interface EvidenceAuditContext {
  /** Id of the retained evidence record (never the content itself). */
  evidenceId: string;
  /** Report the evidence belongs to, when applicable. */
  reportId?: string | null;
  /** Moderator whose access was attempted/granted. */
  moderatorId?: string;
  /** Whether the moderator was authorized for this evidence. */
  authorized?: boolean;
  /** Reason for denial or cleanup, e.g. 'expired', 'not_assigned'. */
  reason?: string;
  /** Retention policy window in days, when relevant. */
  retentionDays?: number;
  /** Legal hold reference, when relevant. */
  legalHoldId?: string | null;
}

/**
 * Record a moderation evidence access attempt. Only scoped references (ids)
 * and access outcome are persisted — never the evidence content itself.
 * Never throws.
 */
export async function recordEvidenceAccess(
  actorId: string,
  context: EvidenceAuditContext,
): Promise<ServiceResponse<AuditLogEntry>> {
  const authorized = context.authorized !== false;
  const action = authorized
    ? EVIDENCE_AUDIT_ACTIONS.ACCESSED
    : EVIDENCE_AUDIT_ACTIONS.DENIED;

  return record(actorId, action, 'moderation_evidence', context.evidenceId, {
    report_id: context.reportId ?? null,
    moderator_id: context.moderatorId ?? actorId,
    authorized,
    reason: context.reason ?? null,
    retention_days: context.retentionDays ?? null,
    legal_hold_id: context.legalHoldId ?? null,
  });
}

/**
 * Record the outcome of a retention cleanup run for moderation evidence.
 * `outcomes` should contain counts/ids only — content is redacted on write.
 * Never throws.
 */
export async function recordEvidenceRetentionCleanup(
  actorId: string,
  outcomes: {
    scanned: number;
    expired: number;
    deleted: number;
    retainedByHold: number;
    failed?: number;
    evidenceIds?: string[];
    reason?: string;
  },
): Promise<ServiceResponse<AuditLogEntry>> {
  return record(
    actorId,
    EVIDENCE_AUDIT_ACTIONS.RETENTION_CLEANUP,
    'moderation_evidence',
    null,
    {
      scanned: outcomes.scanned,
      expired: outcomes.expired,
      deleted: outcomes.deleted,
      retained_by_hold: outcomes.retainedByHold,
      failed: outcomes.failed ?? 0,
      evidence_ids: outcomes.evidenceIds ?? [],
      reason: outcomes.reason ?? null,
    },
  );
}

/**
 * Record a legal hold transition (applied/released) or a deletion blocked by
 * an active hold. Never throws.
 */
export async function recordEvidenceLegalHoldEvent(
  actorId: string,
  event: 'applied' | 'released' | 'deletion_blocked',
  context: EvidenceAuditContext,
): Promise<ServiceResponse<AuditLogEntry>> {
  const action =
    event === 'applied'
      ? EVIDENCE_AUDIT_ACTIONS.LEGAL_HOLD_APPLIED
      : event === 'released'
        ? EVIDENCE_AUDIT_ACTIONS.LEGAL_HOLD_RELEASED
        : EVIDENCE_AUDIT_ACTIONS.DELETION_BLOCKED_BY_HOLD;

  return record(actorId, action, 'moderation_evidence', context.evidenceId, {
    report_id: context.reportId ?? null,
    legal_hold_id: context.legalHoldId ?? null,
    reason: context.reason ?? null,
  });
}

// ─── Retention ────────────────────────────────────────────────────────────────

/** Used when no retention policy row applies (matches the default row in migration 00059). */
export const FALLBACK_RETENTION_DAYS = 365;

export interface AuditRetentionPolicy {
  /** Resource type the policy covers, or null for any. */
  resource_type: string | null;
  /** Action the policy covers, or null for any. */
  action: string | null;
  retention_days: number;
  is_default: boolean;
}

/**
 * Resolve how many days an entry must be kept. The most specific matching
 * policy wins: resource and action (3), then action (2), then resource (1).
 * Otherwise the default policy applies, then FALLBACK_RETENTION_DAYS.
 *
 * Pure function: callers pass the policy rows they loaded.
 */
export function resolveRetentionDays(
  policies: AuditRetentionPolicy[],
  entry: { targetType: string; action: string },
): number {
  let best: { score: number; days: number } | null = null;
  let defaultDays: number | null = null;

  for (const policy of policies) {
    if (!Number.isInteger(policy.retention_days) || policy.retention_days < 1) continue;

    if (policy.is_default) {
      defaultDays = policy.retention_days;
      continue;
    }

    const resourceMatches = policy.resource_type === null || policy.resource_type === entry.targetType;
    const actionMatches = policy.action === null || policy.action === entry.action;
    if (!resourceMatches || !actionMatches) continue;

    const score = (policy.resource_type !== null ? 1 : 0) + (policy.action !== null ? 2 : 0);
    if (score > 0 && (!best || score > best.score)) {
      best = { score, days: policy.retention_days };
    }
  }

  return best?.days ?? defaultDays ?? FALLBACK_RETENTION_DAYS;
}

/** True when an entry has outlived its retention window at `now`. */
export function isAuditEntryExpired(
  entry: { created_at: string; target_type: string; action: string },
  policies: AuditRetentionPolicy[],
  now: Date = new Date(),
): boolean {
  const createdAt = Date.parse(entry.created_at);
  if (Number.isNaN(createdAt)) return false;
  const days = resolveRetentionDays(policies, { targetType: entry.target_type, action: entry.action });
  return createdAt + days * 24 * 60 * 60 * 1000 < now.getTime();
}

/** Load the retention policy rows. Read-only; purging is handled separately. */
export async function getRetentionPolicies(): Promise<ServiceResponse<AuditRetentionPolicy[]>> {
  const { data, error } = await supabase
    .from('audit_log_retention_policies')
    .select('resource_type, action, retention_days, is_default');

  if (error) return { success: false, error: error.message, statusCode: 500 };
  return { success: true, data: (data ?? []) as AuditRetentionPolicy[] };
}

/** Object-style entry used by message moderation and other callers. */
export interface WriteAuditLogInput {
  actor_id: string;
  action: string;
  target_type: string;
  target_id?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Append an audit entry from an object-shaped input. Thin wrapper over `record`,
 * so it shares its redaction and never throws.
 */
export async function writeAuditLog(input: WriteAuditLogInput): Promise<ServiceResponse<AuditLogEntry>> {
  return record(input.actor_id, input.action, input.target_type, input.target_id ?? null, input.metadata);
}
