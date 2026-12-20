/**
 * Audit logging service.
 *
 * Writes structured JSON audit log entries to stdout for log aggregation
 * (Datadog, CloudWatch, etc.) and persists them to the audit_logs table in
 * Supabase for operational review.
 *
 * Every sensitive action — login, logout, registration, property changes,
 * bookings, admin operations — should call auditLogger.log().
 *
 * Prevents logging of sensitive data:
 * - Tokens, secrets, passwords, seeds
 * - Full payment card information
 * - SSN, driver's license numbers
 * - Only hashes or IDs are logged
 *
 * Entry shape:
 * {
 *   timestamp:       ISO 8601
 *   correlation_id:  request/operation ID for tracing
 *   actor_id:        user ID performing the action (undefined for unauthenticated)
 *   action:          verb describing what happened (e.g. "property.create")
 *   resource_type:   "user" | "property" | "booking" | "dispute" | "auth" | ...
 *   resource_id:     ID of the affected resource (if applicable)
 *   target_ids:      array of affected resource IDs (for bulk operations)
 *   ip:              client IP address
 *   success:         true if action succeeded
 *   error:           error message if action failed
 *   meta:            additional context (no secrets, no PII beyond IDs)
 * }
 */

import { supabase } from '@/config/supabase.js';
import { getJwtSecret } from '@/config/jwtSecret.js';
import crypto from 'crypto';

export type AuditAction =
  // Auth
  | 'auth.register'
  | 'auth.login'
  | 'auth.logout'
  | 'auth.logout_all_devices'
  | 'auth.token_refresh'
  | 'auth.password_reset_request'
  | 'auth.password_reset_confirm'
  | 'auth.email_verify'
  | 'auth.email_verify_resend'
  | 'auth.wallet_link'
  | 'auth.wallet_unlink'
  | 'auth.unauthorized_access'
  // Properties
  | 'property.create'
  | 'property.update'
  | 'property.delete'
  | 'property.suspend'
  | 'property.activate'
  | 'property.publish'
  | 'property.unpublish'
  | 'property.change_owner'
  | 'property.bulk_moderate'
  // Bookings
  | 'booking.create'
  | 'booking.cancel'
  | 'booking.confirm'
  | 'booking.delete'
  | 'booking.modify'
  | 'booking.complete'
  // Payments
  | 'payment.submit'
  | 'payment.confirmed'
  | 'payment.failed'
  | 'payment.retry'
  | 'payment.refund'
  // Disputes
  | 'dispute.open'
  | 'dispute.resolve'
  | 'dispute.modify'
  | 'dispute.decision_recorded'
  | 'dispute.settlement_completed'
  | 'dispute.reopened'
  | 'dispute.evidence_accessed'
  // Messages (abuse reporting / moderation)
  | 'message.report'
  | 'message.evidence_accessed'
  // Exports (reports / analytics)
  | 'export.generated'
  | 'export.downloaded'
  | 'export.denied'
  // Account
  | 'account.email_change'
  | 'account.role_change'
  | 'account.delete'
  | 'account.disable_2fa'
  | 'account.enable_2fa'
  | 'account.wallet_link'
  | 'account.wallet_unlink'
  // Privacy (data subject rights)
  | 'privacy.data_export_requested'
  | 'privacy.account_deletion_requested'
  | 'privacy.account_deletion_cancelled'
  | 'privacy.account_deletion_completed'
  // Admin
  | 'admin.user_suspend'
  | 'admin.user_activate'
  | 'admin.user_role_change'
  | 'admin.user_role_change_denied'
  | 'admin.user_delete'
  | 'admin.property_suspend'
  | 'admin.property_activate'
  | 'admin.property_bulk_moderate'
  | 'admin.featured_set'
  | 'admin.featured_clear'
  | 'admin.refund_approve'
  | 'admin.refund_reject'
  | 'admin.session_revoke'
  | 'admin.settings_change'
  | 'admin.role_grant'
  | 'admin.role_revoke'
  | 'admin.permission_denied'
  | 'admin.dual_approval'
  | 'admin.property_moderate';

export type ResourceType =
  | 'user'
  | 'property'
  | 'booking'
  | 'payment'
  | 'dispute'
  | 'auth'
  | 'admin'
  | 'account'
  | 'session'
  | 'export';

export interface AuditLogEntry {
  actorId?: string;
  actorRole?: string;
  action: AuditAction;
  resourceType: ResourceType;
  resourceId?: string;
  targetIds?: string[];
  ip?: string;
  correlationId?: string;
  requestId?: string;
  success?: boolean;
  error?: string;
  meta?: Record<string, unknown>;
}

/**
 * Keys whose values must never be persisted. Matches credentials, key material,
 * raw provider or message payloads, and free-text bodies.
 */
const SENSITIVE_META_KEYS =
  /token|secret|password|passwd|seed|mnemonic|key|pin|card|ssn|cvv|signature|private|cookie|authorization|payload|raw|body|content|header/i;

/**
 * Sanitize metadata to prevent logging of sensitive data.
 * Exported for tests; production code reaches it through AuditLogger.log.
 */
export function sanitizeAuditMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  return sanitizeValue(meta) as Record<string, unknown>;
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > 255 ? `${value.slice(0, 255)}...[TRUNCATED]` : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (typeof value === 'object' && value !== null) {
    const sanitized: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      // Log that the field was present, but do not store its value
      sanitized[key] = SENSITIVE_META_KEYS.test(key) ? '[REDACTED]' : sanitizeValue(nested);
    }
    return sanitized;
  }
  return value;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Keyed hash of a client IP. Raw IPs are personal data and are never
 * persisted; the hash still lets operators correlate repeated abuse from one
 * address.
 */
export function hashAuditIp(ip: string | undefined): string | null {
  if (!ip) return null;
  try {
    const secret = process.env.AUDIT_IP_HASH_SECRET || getJwtSecret();
    return crypto.createHmac('sha256', secret).update(ip).digest('hex');
  } catch {
    // No key material available: store nothing rather than a weak hash.
    return null;
  }
}

/**
 * Build the row written to `audit_logs`, matching the table defined by
 * migrations 00030 / 00059 / 00065. Only uuid-shaped ids are stored in uuid
 * columns; anything else is kept in metadata so the insert cannot fail.
 */
export function buildAuditRow(entry: AuditLogEntry, correlationId: string) {
  const meta: Record<string, unknown> = { ...(sanitizeAuditMeta(entry.meta) ?? {}) };
  if (entry.resourceId && !UUID_PATTERN.test(entry.resourceId)) {
    meta.resource_ref = entry.resourceId;
  }
  const targetIds = (entry.targetIds ?? []).filter((id) => UUID_PATTERN.test(id));

  return {
    actor_id: entry.actorId,
    action: entry.action,
    target_type: entry.resourceType,
    target_id: entry.resourceId && UUID_PATTERN.test(entry.resourceId) ? entry.resourceId : null,
    target_ids: targetIds,
    metadata: meta,
    correlation_id: UUID_PATTERN.test(correlationId) ? correlationId : crypto.randomUUID(),
    request_id: entry.requestId ?? correlationId,
    actor_role: entry.actorRole ?? null,
    ip_hash: hashAuditIp(entry.ip),
    success: entry.success ?? true,
    error: entry.error ?? null,
    outcome: entry.success === false ? 'denied_or_failed' : 'ok',
  };
}

class AuditLogger {
  /**
   * Log an audit event with optional correlation ID for request tracing.
   * Never throws: a logging failure must not change the outcome of the action
   * it describes.
   */
  async log(entry: AuditLogEntry): Promise<void> {
    const correlationId = entry.correlationId || crypto.randomUUID();
    const row = buildAuditRow(entry, correlationId);

    // Always emit to stdout as structured JSON for log aggregation.
    // The stdout line carries the same redacted fields; no raw IP.
    console.log(JSON.stringify({ audit: true, timestamp: new Date().toISOString(), ...row }));

    // audit_logs.actor_id is NOT NULL. Events with no actor are still emitted
    // to stdout above but cannot be persisted, so say so explicitly.
    if (!row.actor_id) {
      console.warn(`[AuditLogger] "${entry.action}" has no actor; not persisted to audit_logs`);
      return;
    }

    // Persist to Supabase (best-effort — never throws)
    try {
      const { error } = await supabase.from('audit_logs').insert(row);
      if (error) {
        console.error('[AuditLogger] Failed to persist audit log entry:', error.message);
      }
    } catch (err) {
      console.error('[AuditLogger] Failed to persist audit log entry:', err);
    }
  }

  /**
   * Query audit logs with pagination and filtering.
   * Restricted to authenticated admins only.
   *
   * @param filters - Filter options
   * @param limit - Results per page (max 100)
   * @param offset - Pagination offset
   */
  async query(
    filters: {
      actorId?: string;
      resourceType?: ResourceType;
      resourceId?: string;
      action?: AuditAction;
      since?: Date;
      until?: Date;
    },
    limit: number = 50,
    offset: number = 0,
  ): Promise<{ entries: any[]; total: number }> {
    let query = supabase
      .from('audit_logs')
      .select('*', { count: 'exact' });

    if (filters.actorId) {
      query = query.eq('actor_id', filters.actorId);
    }

    if (filters.resourceType) {
      query = query.eq('target_type', filters.resourceType);
    }

    if (filters.resourceId) {
      query = query.eq('target_id', filters.resourceId);
    }

    if (filters.action) {
      query = query.eq('action', filters.action);
    }

    if (filters.since) {
      query = query.gte('created_at', filters.since.toISOString());
    }

    if (filters.until) {
      query = query.lte('created_at', filters.until.toISOString());
    }

    // Apply pagination
    const cappedLimit = Math.min(Math.max(limit, 1), 100);
    query = query
      .order('created_at', { ascending: false })
      .range(offset, offset + cappedLimit - 1);

    const { data, error, count } = await query;

    if (error) {
      throw new Error(`Audit log query failed: ${error.message}`);
    }

    return {
      entries: data ?? [],
      total: count ?? 0,
    };
  }

  /**
   * Get logs for a specific resource and trace changes over time.
   */
  async getResourceHistory(
    resourceType: ResourceType,
    resourceId: string,
    limit: number = 50,
  ): Promise<any[]> {
    const { entries } = await this.query(
      { resourceType, resourceId },
      limit,
    );

    return entries;
  }

  /**
   * Get all actions performed by an actor (user).
   */
  async getActorHistory(
    actorId: string,
    limit: number = 50,
  ): Promise<any[]> {
    const { entries } = await this.query(
      { actorId },
      limit,
    );

    return entries;
  }
}

export const auditLogger = new AuditLogger();
