import type { Request, Response } from 'express';
import { rateLimitStore } from '@/services/rateLimitStore.service.js';
import { setFeatured, clearFeatured, FEATURED_CAP } from '@/services/property.service.js';
import { getTopQueries, getZeroResultQueries, getDailySearchVolume } from '@/services/searchAnalytics.service.js';
import { auditLogger } from '@/services/auditLogger.service.js';
import { listAuditLogs } from '@/services/auditLog.service.js';
import { BookingService } from '@/services/booking.service.js';
import { supabase } from '@/config/supabase.js';
import type { AdminRequest } from '@/middleware/admin.middleware.js';
import { changeUserRole } from '@/services/roleAssignment.service.js';
import { ASSIGNABLE_ROLES } from '@/config/roleTransitions.js';
import type { RequestWithId } from '@/middleware/logging.middleware.js';
import {
  getModerationQueue,
  bulkModerateProperties as bulkModerateListings,
  BULK_MODERATION_MAX_ITEMS,
  type ModerationAction,
} from '@/services/property.service.js';
import { z } from 'zod';
import { canPerform, type AdminOperation } from '@/config/adminPermissions.js';

function getRouteId(value: string | string[] | undefined): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value;
}

/**
 * Defense-in-depth permission gate applied inside controllers, after
 * authentication and before any sensitive data access or mutation.
 *
 * The route-level `requireScope`/admin middleware is the primary gate; this
 * re-check guarantees that even a misconfigured route cannot expose data or
 * mutate state for an actor whose role is not in the operation's policy.
 *
 * Returns `true` when the actor may proceed. When denied, a 403 response is
 * written and an audit entry is recorded with the request ID.
 */
async function enforceOperation(
  req: AdminRequest,
  res: Response,
  operation: AdminOperation,
): Promise<boolean> {
  const role = req.adminRole;
  if (canPerform(role, operation)) return true;

  const requestId = (req as RequestWithId).requestId;

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.permission_denied',
    resourceType: 'admin',
    resourceId: operation,
    ip: req.ip,
    meta: { operation, role: role ?? null, request_id: requestId ?? null },
  });

  res.status(403).json({
    error: {
      code: 'FORBIDDEN',
      message: `Role '${role ?? 'unknown'}' is not permitted to perform '${operation}'.`,
      request_id: requestId ?? null,
    },
  });
  return false;
}

/** Server-side reason validation shared by user moderation actions. */
const moderationReasonSchema = z
  .string()
  .trim()
  .min(10, 'reason must be at least 10 characters')
  .max(2000, 'reason must be at most 2000 characters');

const userModerationBodySchema = z
  .object({
    reason: moderationReasonSchema,
    /** Operator confirmed the documented consequences in the UI. */
    confirmed: z.literal(true, {
      message: 'confirmed must be true to apply a moderation action',
    }),
  })
  .strict();

// ─── Featured listings ────────────────────────────────────────────────────────

/** Zod schema for the set-featured request body. */
const setFeaturedSchema = z.object({
  /**
   * ISO 8601 datetime until which the property is featured.
   * Must be a future timestamp.
   */
  featured_until: z
    .string()
    .datetime({ message: 'featured_until must be a valid ISO 8601 datetime string' }),

  /**
   * Optional ordering tiebreaker (higher = shown first among featured listings).
   * Defaults to 0.  Capped at 100 to keep the range sensible.
   */
  weight: z
    .number()
    .int()
    .min(0)
    .max(100)
    .default(0),
});

/**
 * PUT /api/v1/admin/properties/:id/featured
 *
 * Mark a property as featured for a given time window.
 *
 * Body:
 *   featured_until  — ISO 8601 datetime (required, must be future)
 *   weight          — integer 0–100, ordering tiebreaker (optional, default 0)
 *
 * Response: the updated property row.
 */
export async function setFeaturedHandler(req: Request, res: Response): Promise<void> {
  const propertyId = getRouteId(req.params.id);
  if (!propertyId) {
    res.status(400).json({ error: 'Property ID is required' });
    return;
  }

  const parsed = setFeaturedSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid request body',
      details: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  const { featured_until, weight } = parsed.data;

  const result = await setFeatured(propertyId, featured_until, weight);
  if (!result.success) {
    // setFeatured returns a user-readable error for bad inputs (past date, not found)
    const status = result.error?.includes('required')
      ? 400
      : result.error?.includes('future')
        ? 422
        : 400;
    res.status(status).json({ error: result.error });
    return;
  }

  // Audit the promotion change so admin actions are traceable.
  const adminId = (req as AdminRequest).adminId;
  await auditLogger
    .log({
      actorId: adminId,
      action: 'admin.featured_set',
      resourceType: 'property',
      resourceId: propertyId,
      meta: {
        featured_until,
        weight,
        featured_cap: FEATURED_CAP,
      },
    })
    .catch((err) => console.error('[setFeaturedHandler] audit log failed:', err));

  res.json({
    data: result.data,
    meta: {
      featured_cap: FEATURED_CAP,
      message: `Property will be featured until ${featured_until}.`,
    },
  });
}

/**
 * DELETE /api/v1/admin/properties/:id/featured
 *
 * Remove the featured status from a property immediately.
 * Sets featured_until to NULL and featured_weight to 0.
 *
 * Response: the updated property row.
 */
export async function clearFeaturedHandler(req: Request, res: Response): Promise<void> {
  const propertyId = getRouteId(req.params.id);
  if (!propertyId) {
    res.status(400).json({ error: 'Property ID is required' });
    return;
  }

  const result = await clearFeatured(propertyId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  // Audit the removal so admin actions are traceable.
  const adminId = (req as AdminRequest).adminId;
  await auditLogger
    .log({
      actorId: adminId,
      action: 'admin.featured_clear',
      resourceType: 'property',
      resourceId: propertyId,
      meta: { reason: 'admin_clear' },
    })
    .catch((err) => console.error('[clearFeaturedHandler] audit log failed:', err));

  res.json({
    data: result.data,
    meta: { message: 'Featured status removed.' },
  });
}

// ─── Search analytics dashboard (privacy-safe, aggregate-only) ────────────────
//
// Privacy constraints (Issue #983 / Issue 088):
//   * Only aggregate responses are returned; no per-user or per-event rows.
//   * Cohorts smaller than MIN_AGGREGATION_COHORT are suppressed.
//   * Time windows are bounded to MAX_ANALYTICS_WINDOW_DAYS.
//   * Query parameters are validated against an allowlist; arbitrary filters
//     (e.g. user_id, ip, coordinates, full query strings) are rejected.
//   * Every analytics read is audited.
//
// Raw event data is NOT exposed here. It is only available through a
// documented elevated process (see docs/admin-runbooks.md — "Analytics Raw
// Data Access"), which requires a separate scope and dual approval.

/** Minimum cohort size before an aggregate bucket is reported. */
export const MIN_AGGREGATION_COHORT = 10;

/** Maximum span of an analytics time window, in days. */
export const MAX_ANALYTICS_WINDOW_DAYS = 90;

/** Allowlisted query parameter keys for analytics endpoints. */
const ANALYTICS_ALLOWED_KEYS = new Set(['start_date', 'end_date', 'limit']);

/**
 * Reject any query parameter that is not on the analytics allowlist.
 * This prevents arbitrary filtering (e.g. by user, IP, or exact query string).
 */
function findDisallowedAnalyticsKeys(query: Request['query']): string[] {
  return Object.keys(query).filter((key) => !ANALYTICS_ALLOWED_KEYS.has(key));
}

/**
 * Validate that the requested window is within the approved bounds and that
 * end_date is strictly after start_date.
 * Returns an error message string, or null when the window is valid.
 */
function validateAnalyticsWindow(startDate: string, endDate: string): string | null {
  const start = new Date(startDate).getTime();
  const end = new Date(endDate).getTime();

  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return 'start_date and end_date must be valid ISO 8601 datetimes';
  }
  if (end <= start) {
    return 'end_date must be after start_date';
  }

  const windowMs = end - start;
  const maxMs = MAX_ANALYTICS_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  if (windowMs > maxMs) {
    return `Time window exceeds the maximum of ${MAX_ANALYTICS_WINDOW_DAYS} days`;
  }

  return null;
}

/**
 * Emit an audit log entry for an analytics read. Failures to write the audit
 * entry are logged but do not break the response (auditing is best-effort at
 * the handler layer; the audit service itself handles retries).
 */
async function auditAnalyticsRead(
  req: AdminRequest,
  view: string,
  meta: Record<string, unknown>,
): Promise<void> {
  try {
    await auditLogger.log({
      actorId: req.adminId,
      action: 'admin.analytics_read',
      resourceType: 'admin',
      resourceId: view,
      ip: req.ip,
      meta: { view, ...meta },
    });
  } catch {
    // Swallow — analytics responses must not fail solely due to audit logging.
  }
}

const analyticsQuerySchema = z
  .object({
    start_date: z.string().datetime({ message: 'start_date must be a valid ISO 8601 datetime' }),
    end_date: z.string().datetime({ message: 'end_date must be a valid ISO 8601 datetime' }),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

const analyticsVolumeQuerySchema = z
  .object({
    start_date: z.string().datetime({ message: 'start_date must be a valid ISO 8601 datetime' }),
    end_date: z.string().datetime({ message: 'end_date must be a valid ISO 8601 datetime' }),
  })
  .strict();

/**
 * GET /api/v1/admin/analytics/search/top-queries
 *
 * Returns the most frequently searched terms within a date range.
 * Aggregate-only; cohorts below MIN_AGGREGATION_COHORT are suppressed.
 *
 * Query params: start_date (ISO datetime), end_date (ISO datetime), limit (default 20, max 100)
 * Scope required: admin:analytics:read
 */
export async function getTopQueriesHandler(req: AdminRequest, res: Response): Promise<void> {
  const disallowed = findDisallowedAnalyticsKeys(req.query);
  if (disallowed.length > 0) {
    res.status(400).json({
      error: {
        code: 'DISALLOWED_FILTER',
        message: `Unsupported query parameters: ${disallowed.join(', ')}`,
      },
    });
    return;
  }

  const parsed = analyticsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid parameters', details: parsed.error.flatten().fieldErrors });
    return;
  }

  const { start_date, end_date, limit } = parsed.data;

  const windowError = validateAnalyticsWindow(start_date, end_date);
  if (windowError) {
    res.status(400).json({ error: { code: 'INVALID_WINDOW', message: windowError } });
    return;
  }

  const result = await getTopQueries(start_date, end_date, limit);
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }

  await auditAnalyticsRead(req, 'search.top_queries', { start_date, end_date, limit });

  res.json({
    data: result.data,
    meta: {
      start_date,
      end_date,
      limit,
      aggregation: {
        min_cohort: MIN_AGGREGATION_COHORT,
        suppressed_below_threshold: true,
      },
    },
  });
}

/**
 * GET /api/v1/admin/analytics/search/zero-results
 *
 * Returns the most frequently searched terms that yielded zero results.
 * Aggregate-only; cohorts below MIN_AGGREGATION_COHORT are suppressed.
 *
 * Query params: start_date (ISO datetime), end_date (ISO datetime), limit (default 20, max 100)
 * Scope required: admin:analytics:read
 */
export async function getZeroResultQueriesHandler(req: AdminRequest, res: Response): Promise<void> {
  const disallowed = findDisallowedAnalyticsKeys(req.query);
  if (disallowed.length > 0) {
    res.status(400).json({
      error: {
        code: 'DISALLOWED_FILTER',
        message: `Unsupported query parameters: ${disallowed.join(', ')}`,
      },
    });
    return;
  }

  const parsed = analyticsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid parameters', details: parsed.error.flatten().fieldErrors });
    return;
  }

  const { start_date, end_date, limit } = parsed.data;

  const windowError = validateAnalyticsWindow(start_date, end_date);
  if (windowError) {
    res.status(400).json({ error: { code: 'INVALID_WINDOW', message: windowError } });
    return;
  }

  const result = await getZeroResultQueries(start_date, end_date, limit);
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }

  await auditAnalyticsRead(req, 'search.zero_results', { start_date, end_date, limit });

  res.json({
    data: result.data,
    meta: {
      start_date,
      end_date,
      limit,
      aggregation: {
        min_cohort: MIN_AGGREGATION_COHORT,
        suppressed_below_threshold: true,
      },
    },
  });
}

/**
 * GET /api/v1/admin/analytics/search/volume
 *
 * Returns daily search volume within a date range.
 * Aggregate-only; days with volume below MIN_AGGREGATION_COHORT are suppressed.
 *
 * Query params: start_date (ISO datetime), end_date (ISO datetime)
 * Scope required: admin:analytics:read
 */
export async function getSearchVolumeHandler(req: AdminRequest, res: Response): Promise<void> {
  const disallowed = findDisallowedAnalyticsKeys(req.query);
  if (disallowed.length > 0) {
    res.status(400).json({
      error: {
        code: 'DISALLOWED_FILTER',
        message: `Unsupported query parameters: ${disallowed.join(', ')}`,
      },
    });
    return;
  }

  const parsed = analyticsVolumeQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid parameters', details: parsed.error.flatten().fieldErrors });
    return;
  }

  const { start_date, end_date } = parsed.data;

  const windowError = validateAnalyticsWindow(start_date, end_date);
  if (windowError) {
    res.status(400).json({ error: { code: 'INVALID_WINDOW', message: windowError } });
    return;
  }

  const result = await getDailySearchVolume(start_date, end_date);
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }

  await auditAnalyticsRead(req, 'search.volume', { start_date, end_date });

  res.json({
    data: result.data,
    meta: {
      start_date,
      end_date,
      aggregation: {
        min_cohort: MIN_AGGREGATION_COHORT,
        suppressed_below_threshold: true,
      },
    },
  });
}

// ─── Rate-limit summary ───────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/rate-limits
 *
 * Returns a summary of rate-limit rejections over a requested time window.
 * Requires admin authentication (handled by the route middleware).
 *
 * Query params:
 *   window  - time window in seconds (default 3600 = 1 hour; max 604800 = 7 days)
 *
 * Response shape:
 * {
 *   windowSeconds: number,
 *   since: ISO string,
 *   total: number,
 *   byRoute: [{ route, method, scope, count }]  // sorted by count desc
 * }
 */
export async function getRateLimitSummary(req: Request, res: Response): Promise<void> {
  const MAX_WINDOW = 60 * 60 * 24 * 7; // 7 days

  const rawWindow = req.query.window;
  let windowSeconds = 3600;

  if (rawWindow !== undefined) {
    const parsed = Number(rawWindow);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      res.status(400).json({ error: 'Query parameter "window" must be a positive integer (seconds).' });
      return;
    }
    windowSeconds = Math.min(parsed, MAX_WINDOW);
  }

  const summary = await rateLimitStore.getSummary(windowSeconds);

  res.json({
    ...summary,
    // Alerting hint: expose a threshold flag operators can wire to external alerting
    alert: summary.total > Number(process.env.RATE_LIMIT_ALERT_THRESHOLD || '100'),
  });
}

// ─── User management ──────────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/users
 * List all users with role, status, join date. Supports pagination.
 */
export async function listUsers(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:read'))) return;

  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = (page - 1) * limit;

  const { data, error, count } = await supabase
    .from('users')
    .select('id, email, role, status, created_at, email_verified', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  res.json({ data, meta: { page, limit, total: count ?? 0 } });
}

/**
 * GET /api/v1/admin/users/:id
 * User detail with booking history.
 */
export async function getUserDetail(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:read'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'User ID is required' } });
    return;
  }

  const [userResult, bookingsResult] = await Promise.all([
    supabase
      .from('users')
      .select('id, email, role, status, created_at, email_verified')
      .eq('id', id)
      .single(),
    supabase
      .from('bookings')
      .select('id, property_id, status, check_in, check_out, total_price, created_at')
      .eq('user_id', id)
      .order('created_at', { ascending: false })
      .limit(20),
  ]);

  if (userResult.error || !userResult.data) {
    res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
    return;
  }

  res.json({ data: { user: userResult.data, bookings: bookingsResult.data ?? [] } });
}

/**
 * POST /api/v1/admin/users/:id/suspend
 *
 * Suspends a user account. Effects (documented in docs/admin-runbooks.md):
 *   - login is blocked (status !== 'active')
 *   - new bookings and messages are rejected
 *   - existing bookings and payments are NOT cancelled or refunded
 *
 * Requires: users:suspend capability, a server-validated reason (>= 10 chars),
 * and explicit confirmation. Self-action is rejected.
 */
export async function suspendUser(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:suspend'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'User ID is required' } });
    return;
  }

  if (req.adminId && req.adminId === id) {
    res.status(403).json({
      error: { code: 'SELF_ACTION_FORBIDDEN', message: 'Operators cannot suspend their own account.' },
    });
    return;
  }

  const parsed = userModerationBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({
      error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors },
    });
    return;
  }

  const { reason } = parsed.data;
  const requestId = (req as RequestWithId).requestId;

  const { data: target, error: fetchError } = await supabase
    .from('users')
    .select('id, role, status')
    .eq('id', id)
    .maybeSingle();

  if (fetchError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: fetchError.message } });
    return;
  }
  if (!target) {
    res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
    return;
  }

  const targetRole = (target as { role: string }).role;
  if (targetRole === 'admin' && req.adminRole !== 'administrator') {
    res.status(403).json({
      error: { code: 'ROLE_FORBIDDEN', message: 'Only administrators may suspend admin accounts.' },
    });
    return;
  }

  const previousStatus = (target as { status: string }).status;
  if (previousStatus === 'suspended') {
    res.status(409).json({
      error: { code: 'ALREADY_SUSPENDED', message: 'User is already suspended.' },
    });
    return;
  }

  const { error } = await supabase
    .from('users')
    .update({ status: 'suspended' })
    .eq('id', id)
    .eq('status', previousStatus);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.user_suspend',
    resourceType: 'user',
    resourceId: id,
    ip: req.ip,
    meta: {
      reason,
      request_id: requestId ?? null,
      previous_status: previousStatus,
      new_status: 'suspended',
      reversible: true,
    },
  });

  res.json({
    message: 'User suspended.',
    previous_status: previousStatus,
    status: 'suspended',
    reversible: true,
  });
}

/**
 * POST /api/v1/admin/users/:id/activate
 *
 * Restores a suspended user to active status. Restoration follows policy:
 *   - only the account status is restored
 *   - bookings, messages, and payments are NOT retroactively changed
 *   - funds held in escrow are not released by this action
 *
 * Requires: users:restore capability, a server-validated reason, and
 * explicit confirmation. Self-action is rejected.
 */
export async function activateUser(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:restore'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'User ID is required' } });
    return;
  }

  if (req.adminId && req.adminId === id) {
    res.status(403).json({
      error: { code: 'SELF_ACTION_FORBIDDEN', message: 'Operators cannot restore their own account.' },
    });
    return;
  }

  const parsed = userModerationBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({
      error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors },
    });
    return;
  }

  const { reason } = parsed.data;
  const requestId = (req as RequestWithId).requestId;

  const { data: target, error: fetchError } = await supabase
    .from('users')
    .select('id, role, status')
    .eq('id', id)
    .maybeSingle();

  if (fetchError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: fetchError.message } });
    return;
  }
  if (!target) {
    res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
    return;
  }

  const targetRole = (target as { role: string }).role;
  if (targetRole === 'admin' && req.adminRole !== 'administrator') {
    res.status(403).json({
      error: { code: 'ROLE_FORBIDDEN', message: 'Only administrators may restore admin accounts.' },
    });
    return;
  }

  const previousStatus = (target as { status: string }).status;
  if (previousStatus === 'active') {
    res.status(409).json({
      error: { code: 'ALREADY_ACTIVE', message: 'User is already active.' },
    });
    return;
  }

  const { error } = await supabase
    .from('users')
    .update({ status: 'active' })
    .eq('id', id)
    .eq('status', previousStatus);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.user_activate',
    resourceType: 'user',
    resourceId: id,
    ip: req.ip,
    meta: {
      reason,
      request_id: requestId ?? null,
      previous_status: previousStatus,
      new_status: 'active',
      funds_restored: false,
    },
  });

  res.json({
    message: 'User activated.',
    previous_status: previousStatus,
    status: 'active',
    funds_restored: false,
  });
}

// ─── Property management ──────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/properties
 * List all properties with status filter support.
 */
export async function listAdminProperties(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'properties:read'))) return;

  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = (page - 1) * limit;
  const statusFilter = req.query.status as string | undefined;

  let query = supabase
    .from('properties')
    .select('id, title, status, owner_id, price_per_night, created_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (statusFilter) {
    query = query.eq('status', statusFilter);
  }

  const { data, error, count } = await query;

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  res.json({ data, meta: { page, limit, total: count ?? 0 } });
}

/**
 * POST /api/v1/admin/properties/:id/suspend
 */
export async function suspendProperty(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'properties:suspend'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Property ID is required' } });
    return;
  }

  const { error } = await supabase
    .from('properties')
    .update({ status: 'suspended' })
    .eq('id', id);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.property_suspend',
    resourceType: 'property',
    resourceId: id,
    ip: req.ip,
  });

  res.json({ message: 'Property suspended.' });
}

/**
 * POST /api/v1/admin/properties/:id/activate
 */
export async function activateProperty(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'properties:activate'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Property ID is required' } });
    return;
  }

  const { error } = await supabase
    .from('properties')
    .update({ status: 'active' })
    .eq('id', id);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.property_activate',
    resourceType: 'property',
    resourceId: id,
    ip: req.ip,
  });

  res.json({ message: 'Property activated.' });
}

// ─── Bookings (admin view) ────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/bookings
 * List all bookings with status filter support.
 */
export async function listAdminBookings(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'bookings:read'))) return;

  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = (page - 1) * limit;
  const statusFilter = req.query.status as string | undefined;

  let query = supabase
    .from('bookings')
    .select('id, property_id, user_id, status, check_in, check_out, total_price, created_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (statusFilter) {
    query = query.eq('status', statusFilter);
  }

  const { data, error, count } = await query;

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  res.json({ data, meta: { page, limit, total: count ?? 0 } });
}

/**
 * GET /api/v1/admin/bookings/:id/escrow-reconciliation
 *
 * Read-only reconciliation history for authorized operations staff.
 */
export async function getEscrowReconciliationHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'bookings:escrow_read'))) return;

  const parsedId = z.string().uuid().safeParse(req.params.id);
  if (!parsedId.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Booking ID must be a UUID' } });
    return;
  }

  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id, status, reconcile_attempts, last_reconcile_at, next_reconcile_at, last_reconcile_error')
    .eq('id', parsedId.data)
    .maybeSingle();
  if (bookingError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: bookingError.message } });
    return;
  }
  if (!booking) {
    res.status(404).json({ error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    return;
  }

  const { data: attempts, error: attemptsError } = await supabase
    .from('escrow_reconciliation_attempts')
    .select('id, attempt_number, provider_event_id, status, error_category, error_message, next_retry_at, created_at')
    .eq('booking_id', parsedId.data)
    .order('attempt_number', { ascending: false });
  if (attemptsError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: attemptsError.message } });
    return;
  }

  res.json({ booking, attempts: attempts ?? [] });
}

// ─── Dispute management ───────────────────────────────────────────────────────

const resolveDisputeSchema = z.object({
  resolution_note: z.string().min(1, 'resolution_note is required').max(2000),
  outcome: z.enum(['refund_tenant', 'release_to_host', 'split']).optional(),
});

/**
 * GET /api/v1/admin/disputes
 * List open disputes.
 */
export async function listDisputes(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:read'))) return;

  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = (page - 1) * limit;

  const { data, error, count } = await supabase
    .from('bookings')
    .select('id, property_id, user_id, status, check_in, check_out, total_price, created_at', { count: 'exact' })
    .eq('status', 'disputed')
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  res.json({ data, meta: { page, limit, total: count ?? 0 } });
}

/**
 * POST /api/v1/admin/disputes/:id/resolve
 * Resolve a dispute with a resolution note.
 */
export async function resolveDispute(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:resolve'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Dispute ID is required' } });
    return;
  }

  const parsed = resolveDisputeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const { resolution_note, outcome } = parsed.data;

  const { data: booking, error: loadError } = await supabase
    .from('bookings')
    .select('status')
    .eq('id', id)
    .maybeSingle();
  if (loadError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: loadError.message } });
    return;
  }
  if (!booking) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Booking not found' } });
    return;
  }

  const currentStatus = String((booking as { status?: string }).status ?? '');
  const fromStatus = currentStatus.toLowerCase() === 'disputed' ? 'Disputed' : currentStatus;
  const toStatus = outcome === 'release_to_host' ? 'Completed' : 'Cancelled';

  // Route through the state machine: the status change and its history entry
  // are committed together, and invalid transitions write no history.
  const transition = await new BookingService().transitionStatus(
    id,
    fromStatus,
    toStatus,
    req.adminId ?? '',
    resolution_note,
    { dispute_status: 'resolved' },
  );
  if (!transition.success) {
    res.status(transition.statusCode ?? 409).json({
      error: { code: 'INVALID_TRANSITION', message: transition.error },
    });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'dispute.resolve',
    resourceType: 'dispute',
    resourceId: id,
    ip: req.ip,
    meta: { resolution_note, outcome },
  });

  res.json({ message: 'Dispute resolved.', resolution_note, outcome });
}

// ─── Dashboard ────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/dashboard
 * Aggregate stats + recent security events.
 */
export async function getDashboard(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'dashboard:read'))) return;

  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const [usersResult, propertiesResult, bookingsThisWeekResult, disputesResult, recentAuditResult] =
    await Promise.all([
      supabase.from('users').select('id', { count: 'exact', head: true }),
      supabase.from('properties').select('id', { count: 'exact', head: true }).eq('status', 'active'),
      supabase
        .from('bookings')
        .select('id', { count: 'exact', head: true })
        .gte('created_at', weekAgo),
      supabase
        .from('bookings')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'disputed'),
      supabase
        .from('audit_logs')
        .select('id, created_at, actor_id, action, target_type, target_id, outcome')
        .order('created_at', { ascending: false })
        .limit(10),
    ]);

  res.json({
    data: {
      totalUsers: usersResult.count ?? 0,
      activeListings: propertiesResult.count ?? 0,
      bookingsThisWeek: bookingsThisWeekResult.count ?? 0,
      openDisputes: disputesResult.count ?? 0,
      recentSecurityEvents: recentAuditResult.data ?? [],
    },
  });
}

// ─── Audit log handler (#1172) ────────────────────────────────────────────────

const MAX_AUDIT_PAGE_SIZE = 100;

const auditQuerySchema = z.object({
  actorId: z.string().uuid('actorId must be a valid UUID').optional(),
  action: z.string().min(1).max(100).optional(),
  targetType: z.string().min(1).max(50).optional(),
  targetId: z.string().uuid('targetId must be a valid UUID').optional(),
  since: z.string().min(1).optional(),
  until: z.string().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

/**
 * GET /api/v1/admin/audit-logs
 *
 * Newest-first, paginated audit entries. Filters: actorId, action, targetType,
 * targetId, since, until (ISO timestamps), limit (1–100, default 50) and cursor
 * (the `next_cursor` from the previous page). Every request is bounded.
 *
 * Scope required: admin:audit:read (admin only)
 */
export async function getAuditLogsHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'audit:read'))) return;

  const parsed = auditQuerySchema.safeParse({
    actorId: req.query.actorId,
    action: req.query.action,
    targetType: req.query.targetType,
    targetId: req.query.targetId,
    since: req.query.since,
    until: req.query.until,
    cursor: req.query.cursor,
  });
  if (!parsed.success) {
    res.status(400).json({
      error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors },
    });
    return;
  }

  const requestedLimit = Number(req.query.limit);
  const limit = Math.min(
    MAX_AUDIT_PAGE_SIZE,
    Number.isFinite(requestedLimit) ? Math.max(1, Math.floor(requestedLimit)) : 50,
  );

  const result = await listAuditLogs({ ...parsed.data, limit });
  if (!result.success || !result.data) {
    const status = result.statusCode === 400 ? 400 : 500;
    res.status(status).json({
      error: {
        code: status === 400 ? 'VALIDATION_ERROR' : 'DB_ERROR',
        message: result.error ?? 'Audit log query failed.',
      },
    });
    return;
  }

  res.json({
    data: result.data.entries,
    meta: { limit, next_cursor: result.data.nextCursor },
  });
}

// ─── Refund approval ─────────────────────────────────────────────────────────

const approveRefundSchema = z.object({
  booking_id: z.string().uuid('booking_id must be a valid UUID'),
  refund_amount: z.number().positive('refund_amount must be positive'),
  reason: z.string().min(10, 'reason must be at least 10 characters').max(2000),
});

/**
 * POST /api/v1/admin/refunds/approve
 *
 * Approves a manual refund for a booking.  This is a HIGH-RISK financial
 * action: the X-Approval-Actor header (dual approval) is enforced by the
 * requireScope middleware before this handler is reached.
 *
 * Scope required: admin:refunds:approve (admin, finance)
 * Dual approval:  X-Approval-Actor header required
 *
 * See: docs/admin-runbooks.md — "Manual Refund Approval" runbook
 */
export async function approveRefundHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'refunds:approve'))) return;

  const parsed = approveRefundSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const { booking_id, refund_amount, reason } = parsed.data;
  const approvalActorId = (req as AdminRequest & { approvalActorId?: string }).approvalActorId;

  // Verify booking exists and is in a refundable state
  const { data: booking, error: fetchError } = await supabase
    .from('bookings')
    .select('id, status, total_price, tenant_id, escrow_id')
    .eq('id', booking_id)
    .single();

  if (fetchError || !booking) {
    res.status(404).json({ error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found.' } });
    return;
  }

  const allowedStatuses = ['Confirmed', 'Completed', 'Disputed', 'dispute_resolved'];
  if (!allowedStatuses.includes((booking as { status: string }).status)) {
    res.status(422).json({
      error: {
        code: 'INVALID_STATUS',
        message: `Cannot approve refund for booking in '${(booking as { status: string }).status}' status.`,
      },
    });
    return;
  }

  const totalPrice = (booking as { total_price: number }).total_price;
  if (refund_amount > totalPrice) {
    res.status(422).json({
      error: {
        code: 'REFUND_EXCEEDS_TOTAL',
        message: `Refund amount (${refund_amount}) exceeds booking total (${totalPrice}).`,
      },
    });
    return;
  }

  // Record refund approval in audit log with both actors
  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.refund_approve',
    resourceType: 'payment',
    resourceId: booking_id,
    ip: req.ip,
    meta: {
      booking_id,
      refund_amount,
      reason,
      approval_actor: approvalActorId,
      dual_approval: true,
      action: 'manual_refund_approved',
    },
  });

  // Update the booking with refund metadata
  const { error: updateError } = await supabase
    .from('bookings')
    .update({
      refund_amount,
      refund_tier: 'admin_approved',
      refund_policy_pct: refund_amount / totalPrice,
    })
    .eq('id', booking_id);

  if (updateError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: updateError.message } });
    return;
  }

  res.json({
    message: 'Refund approved.',
    booking_id,
    refund_amount,
    approved_by: req.adminId,
    co_approved_by: approvalActorId,
  });
}

// ─── Property moderation queue and bulk review (#1174) ────────────────────────

const MODERATION_ACTION_VALUES = ['approve', 'reject', 'hide', 'restore'] as const;
const MODERATION_STATE_VALUES = ['visible', 'hidden'] as const;

const bulkModerationBodySchema = z
  .object({
    items: z
      .array(
        z
          .object({
            id: z.string().uuid('each item id must be a UUID'),
            /** Version (number) or updated_at (string) the admin reviewed. Required. */
            expectedVersion: z.union([
              z.number().int().nonnegative(),
              z.string().min(1),
            ]),
            action: z.enum(MODERATION_ACTION_VALUES),
            reason: moderationReasonSchema,
          })
          .strict(),
      )
      .min(1, 'select at least one listing')
      .max(BULK_MODERATION_MAX_ITEMS, `at most ${BULK_MODERATION_MAX_ITEMS} listings per request`),
  })
  .strict();

/**
 * GET /api/v1/admin/properties/moderation-queue
 * Filters: status, moderation_state (visible|hidden), search, page, pageSize.
 */
export async function listPropertyModerationQueue(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'properties:read'))) return;

  const moderationState = req.query.moderation_state;
  if (
    moderationState !== undefined &&
    !(MODERATION_STATE_VALUES as readonly unknown[]).includes(moderationState)
  ) {
    res.status(400).json({
      error: { code: 'VALIDATION_ERROR', details: { moderation_state: ['must be visible or hidden'] } },
    });
    return;
  }

  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize ?? 20) || 20));

  const result = await getModerationQueue({
    status: typeof req.query.status === 'string' ? req.query.status : undefined,
    moderation_state: moderationState as (typeof MODERATION_STATE_VALUES)[number] | undefined,
    search: typeof req.query.search === 'string' ? req.query.search.slice(0, 200) : undefined,
    page,
    pageSize,
  });

  if (!result.success || !result.data) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: result.error ?? 'Query failed' } });
    return;
  }

  res.json({ data: result.data.data, meta: result.data.pagination });
}

/**
 * POST /api/v1/admin/properties/bulk-moderate
 * Body: { items: [{ id, expectedVersion, action, reason }] }
 *
 * Each item is applied only if the listing is still at `expectedVersion`.
 * The response reports every item individually (applied or rejected); a stale
 * or failed item never causes the rest of the batch to be silently changed.
 */
export async function bulkModerateProperties(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'properties:bulk_moderate'))) return;

  const parsed = bulkModerationBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({
      error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors },
    });
    return;
  }

  if (!req.adminId) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing actor.' } });
    return;
  }

  const result = await bulkModerateListings(
    parsed.data.items.map((item) => ({
      id: item.id,
      expectedVersion: item.expectedVersion,
      action: item.action as ModerationAction,
      reason: item.reason,
    })),
    req.adminId,
  );

  if (!result.success || !result.data) {
    res.status(result.statusCode ?? 400).json({
      error: { code: 'BULK_REJECTED', message: result.error ?? 'Bulk moderation rejected.' },
    });
    return;
  }

  const requestId = (req as RequestWithId).requestId ?? null;
  const reasonById = new Map(parsed.data.items.map((item) => [item.id, item.reason]));

  for (const outcome of result.data) {
    if (!outcome.success) continue;
    await auditLogger
      .log({
        actorId: req.adminId,
        actorRole: req.adminRole,
        action: 'admin.property_moderate',
        resourceType: 'property',
        resourceId: outcome.id,
        ip: req.ip,
        requestId: requestId ?? undefined,
        meta: {
          moderation_action: outcome.action,
          moderation_state: outcome.moderation_state,
          version: outcome.version ?? null,
          reason: reasonById.get(outcome.id) ?? null,
        },
      })
      .catch((err) => console.error('[bulkModerateProperties] audit log failed:', err));
  }

  const succeeded = result.data.filter((r) => r.success).length;
  res.json({
    data: result.data,
    meta: { requested: result.data.length, succeeded, failed: result.data.length - succeeded, request_id: requestId },
  });
}

// ─── Endpoints whose backing feature is not in this codebase ─────────────────
//
// These routes are declared with the correct scope, but their data sources
// (dispute evidence store, dispute timeline, raw analytics store) are not
// present. They enforce the permission first and then answer 501 so that no
// data is exposed and the admin router still loads.

function respondNotImplemented(res: Response, feature: string): void {
  res.status(501).json({
    error: { code: 'NOT_IMPLEMENTED', message: `${feature} is not available in this deployment.` },
  });
}

/** GET /api/v1/admin/disputes/:id/evidence — not yet backed by an evidence store. */
export async function getDisputeEvidence(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:read'))) return;
  respondNotImplemented(res, 'Dispute evidence review');
}

/** GET /api/v1/admin/disputes/:id/timeline — not yet backed by a dispute timeline. */
export async function getDisputeTimeline(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:read'))) return;
  respondNotImplemented(res, 'Dispute timeline');
}

/** GET /api/v1/admin/analytics/raw — elevated; the route enforces admin-only scope. */
export async function getRawAnalyticsHandler(req: AdminRequest, res: Response): Promise<void> {
  respondNotImplemented(res, 'Raw analytics export');
}

// ─── Role assignment (#916) ───────────────────────────────────────────────────

const changeRoleBodySchema = z
  .object({
    role: z.enum(ASSIGNABLE_ROLES),
    /** Operator justification; validated and length-checked by the service. */
    reason: z.string(),
  })
  .strict();

/**
 * PATCH /api/v1/admin/users/:id/role
 * Body: { role, reason } only. Any other field is rejected (strict), so a forged
 * `admin` flag or `actorRole` in the body cannot influence authority. The
 * transition matrix and self/last-admin rules live in roleTransitions.ts and
 * are enforced by changeUserRole against the database role of the actor.
 */
export async function changeUserRoleHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:change_role'))) return;

  const id = getRouteId(req.params.id);
  if (!id || !req.adminId) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'User ID is required' } });
    return;
  }

  if (req.adminId === id) {
    res.status(403).json({
      error: { code: 'SELF_ACTION_FORBIDDEN', message: 'Operators cannot change their own role.' },
    });
    return;
  }

  const parsed = changeRoleBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({
      error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors },
    });
    return;
  }

  const requestId = (req as RequestWithId).requestId ?? null;
  const result = await changeUserRole({
    actorId: req.adminId,
    targetId: id,
    toRole: parsed.data.role,
    reason: parsed.data.reason,
    requestId: requestId ?? undefined,
    ip: req.ip,
  });

  if (!result.ok) {
    res.status(result.status).json({
      error: { code: result.code, message: result.message, request_id: requestId },
    });
    return;
  }

  res.json({
    data: { user_id: result.userId, old_role: result.oldRole, new_role: result.newRole },
  });
}
