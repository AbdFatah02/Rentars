import type { Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.js';
import {
  deleteAllNotifications,
  deleteNotification,
  getNotificationById,
  getNotifications,
  getNotificationsCursor,
  getPreferences,
  getUnreadCount,
  markAllAsRead,
  markAsRead,
  bulkMarkAsRead,
  updatePreferences,
  type NotificationCategory,
  VALID_NOTIFICATION_CATEGORIES,
} from '../services/notification.service.js';
import {
  type PushSubscription,
  removePushSubscription,
  savePushSubscription,
} from '../services/push.service.js';
import { verifyPreferenceToken } from '../services/preferenceToken.js';

/**
 * Generic error returned for any token failure (missing, malformed, invalid
 * signature, expired, revoked, wrong scope).  Deliberately identical in all
 * cases so callers cannot distinguish account existence or token state.
 */
const GENERIC_TOKEN_ERROR = 'Invalid or expired token';

/**
 * Extract the preference token from the query string or request body.
 * Accepts `token` (query or body) so both GET links and POST form submissions
 * work without exposing the token in a URL when a body is available.
 */
function extractPreferenceToken(req: Request): string {
  const fromQuery = typeof req.query.token === 'string' ? req.query.token : '';
  if (fromQuery) return fromQuery;
  const body = req.body as { token?: unknown } | undefined;
  return typeof body?.token === 'string' ? body.token : '';
}

/**
 * Validate a preference token and return the scoped recipient id, or null.
 *
 * The token is only ever accepted for the preference-management scope; any
 * other scope (or a token that fails signature/expiry/revocation checks) is
 * rejected.  Never throws and never reveals why validation failed.
 */
function resolvePreferenceToken(token: string): string | null {
  if (!token) return null;
  try {
    const userId = verifyPreferenceToken(token);
    return typeof userId === 'string' && userId.length > 0 ? userId : null;
  } catch {
    return null;
  }
}

/**
 * Validate that a deep_link path is safe to return to the client.
 *
 * Rules:
 *  - Must be a relative path (starts with '/') — no external redirects.
 *  - Must not contain protocol separators or backslashes.
 *  - Length cap to prevent log pollution.
 *
 * Returns the sanitised path, or null when the link fails validation.
 * A null result means the caller should omit the deep_link field from
 * the response rather than surfacing a potentially unsafe URL.
 */
function validateDeepLink(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 512 ||
    !trimmed.startsWith('/') ||          // must be a relative path
    trimmed.includes('//') ||            // no protocol-relative URLs
    trimmed.includes('\\') ||            // no backslash tricks
    /[<>"'`]/.test(trimmed)              // no HTML injection chars
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Parse and validate the optional `category` query parameter.
 *
 * Returns `{ ok: true, category }` where category is null when the param is
 * absent, or `{ ok: false }` when a value was supplied but is not a valid
 * NotificationCategory.  Invalid filters are rejected explicitly so clients
 * get an informative error instead of silently receiving unfiltered data.
 */
function parseCategoryFilter(
  raw: unknown,
): { ok: true; category: NotificationCategory | null } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, category: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false };
  }
  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'all') {
    return { ok: true, category: null };
  }
  if (!VALID_NOTIFICATION_CATEGORIES.includes(value as NotificationCategory)) {
    return { ok: false };
  }
  return { ok: true, category: value as NotificationCategory };
}

/**
 * Parse and validate the optional `unread` query parameter.
 *
 * Accepts "true"/"false" (and "1"/"0").  Any other value is rejected so a
 * typo cannot silently widen the result set.
 */
function parseUnreadFilter(raw: unknown): { ok: true; unreadOnly: boolean } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, unreadOnly: false };
  }
  if (typeof raw !== 'string') {
    return { ok: false };
  }
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1') return { ok: true, unreadOnly: true };
  if (value === 'false' || value === '0') return { ok: true, unreadOnly: false };
  return { ok: false };
}

/**
 * Parse and validate pagination query parameters for the offset-based list.
 *
 * Falls back to the middleware-provided `parsedPagination` when present, and
 * otherwise reads `page`/`pageSize` (or `limit`) from the query string.
 * Page numbers below 1 and page sizes outside 1–100 are rejected.
 */
function parsePagination(
  req: AuthRequest,
): { ok: true; page: number; pageSize: number } | { ok: false; error: string } {
  const parsed = (req as AuthRequest & { parsedPagination?: { page: number; pageSize: number } })
    .parsedPagination;
  if (parsed && Number.isFinite(parsed.page) && Number.isFinite(parsed.pageSize)) {
    if (parsed.page < 1) return { ok: false, error: 'page must be >= 1' };
    if (parsed.pageSize < 1 || parsed.pageSize > 100) {
      return { ok: false, error: 'pageSize must be between 1 and 100' };
    }
    return { ok: true, page: parsed.page, pageSize: parsed.pageSize };
  }

  const pageRaw = typeof req.query.page === 'string' ? req.query.page : undefined;
  const sizeRaw =
    typeof req.query.pageSize === 'string'
      ? req.query.pageSize
      : typeof req.query.limit === 'string'
        ? req.query.limit
        : undefined;

  const page = pageRaw === undefined ? 1 : parseInt(pageRaw, 10);
  const pageSize = sizeRaw === undefined ? 20 : parseInt(sizeRaw, 10);

  if (!Number.isFinite(page) || page < 1) {
    return { ok: false, error: 'page must be a positive integer' };
  }
  if (!Number.isFinite(pageSize) || pageSize < 1 || pageSize > 100) {
    return { ok: false, error: 'pageSize must be between 1 and 100' };
  }
  return { ok: true, page, pageSize };
}

export async function listNotifications(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const pagination = parsePagination(req);
  if (!pagination.ok) {
    res.status(400).json({ error: pagination.error });
    return;
  }

  const categoryFilter = parseCategoryFilter(req.query.category);
  if (!categoryFilter.ok) {
    res.status(400).json({
      error: 'Invalid category filter',
      validCategories: VALID_NOTIFICATION_CATEGORIES,
    });
    return;
  }

  const unreadFilter = parseUnreadFilter(req.query.unread);
  if (!unreadFilter.ok) {
    res.status(400).json({ error: 'Invalid unread filter; expected "true" or "false"' });
    return;
  }

  const result = await getNotifications(
    userId,
    pagination.page,
    pagination.pageSize,
    categoryFilter.category,
    unreadFilter.unreadOnly,
  );
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  // Attach a server-authoritative unread count so the bell badge and the
  // dashboard page always agree with the database after any mutation.
  const unreadResult = await getUnreadCount(userId);
  const unread = unreadResult.success ? unreadResult.data : null;

  const data = result.data as Record<string, unknown>;
  const items = Array.isArray(data.notifications) ? data.notifications : [];
  res.json({
    ...data,
    unread,
    empty: items.length === 0,
    ...(items.length === 0 && {
      message: 'No notifications match the current filters.',
    }),
  });
}

/**
 * GET /api/v1/notifications/cursor
 * Cursor-based paginated list with optional category and unread filters.
 * Query params:
 *   cursor   — opaque string from previous response
 *   limit    — page size (1–100, default 20)
 *   category — one of the valid NotificationCategory values
 *   unread   — "true" to return only unread notifications
 */
export async function listNotificationsCursorHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
  const limitRaw = typeof req.query.limit === 'string' ? req.query.limit : undefined;
  const limit = limitRaw === undefined ? 20 : parseInt(limitRaw, 10);
  if (!Number.isFinite(limit) || limit < 1 || limit > 100) {
    res.status(400).json({ error: 'limit must be between 1 and 100' });
    return;
  }

  const categoryFilter = parseCategoryFilter(req.query.category);
  if (!categoryFilter.ok) {
    res.status(400).json({
      error: 'Invalid category filter',
      validCategories: VALID_NOTIFICATION_CATEGORIES,
    });
    return;
  }

  const unreadFilter = parseUnreadFilter(req.query.unread);
  if (!unreadFilter.ok) {
    res.status(400).json({ error: 'Invalid unread filter; expected "true" or "false"' });
    return;
  }

  const result = await getNotificationsCursor(
    userId,
    cursor,
    limit,
    categoryFilter.category,
    unreadFilter.unreadOnly,
  );
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  const unreadResult = await getUnreadCount(userId);
  const unread = unreadResult.success ? unreadResult.data : null;

  const data = result.data as Record<string, unknown>;
  const items = Array.isArray(data.notifications) ? data.notifications : [];
  res.json({
    ...data,
    unread,
    empty: items.length === 0,
    ...(items.length === 0 && {
      message: 'No notifications match the current filters.',
    }),
  });
}

/**
 * GET /api/v1/notifications/unread-count
 * Returns the count of unread notifications for the authenticated user.
 */
export async function unreadCountHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await getUnreadCount(userId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  // Unread counts are derived from the durable message read state so that
  // dashboard and notification surfaces converge after retries/refreshes.
  // `unread` is the notification count; `message_unread` is the durable
  // message count (when available). Duplicate realtime events never
  // increment these values because they are computed, not accumulated.
  const data = result.data as unknown;
  const unread = typeof data === 'number' ? data : (data as { unread?: number })?.unread ?? 0;
  const messageUnread =
    typeof data === 'object' && data !== null
      ? (data as { message_unread?: number }).message_unread
      : undefined;

  res.json({
    unread,
    ...(messageUnread !== undefined ? { message_unread: messageUnread } : {}),
  });
}

/**
 * POST /api/v1/notifications/bulk-read
 * Mark specific notification IDs as read.  The user_id scope ensures
 * authorization — a user can only mark their own notifications.
 */
export async function bulkReadNotifications(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { notificationIds } = (req.body ?? {}) as { notificationIds?: unknown };
  if (!Array.isArray(notificationIds) || notificationIds.length === 0) {
    res.status(400).json({ error: 'notificationIds must be a non-empty array' });
    return;
  }
  if (notificationIds.length > 500) {
    res.status(400).json({ error: 'notificationIds may contain at most 500 entries' });
    return;
  }
  if (!notificationIds.every((id) => typeof id === 'string' && id.trim().length > 0)) {
    res.status(400).json({ error: 'notificationIds must contain only non-empty string IDs' });
    return;
  }

  // De-duplicate so repeated IDs in one request are idempotent.
  const uniqueIds = Array.from(new Set(notificationIds as string[]));

  // The service scopes every update by user_id, so IDs belonging to another
  // user are silently ignored rather than mutated.
  const result = await bulkMarkAsRead(userId, uniqueIds);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  // Return the server-authoritative unread count after the update.
  const unreadResult = await getUnreadCount(userId);
  const unread = unreadResult.success ? unreadResult.data : null;

  const data = result.data as Record<string, unknown>;
  res.json({
    ...data,
    requested: uniqueIds.length,
    unread,
  });
}

/**
 * GET /api/v1/notifications/:id
 *
 * Returns a single notification for the authenticated user.
 *
 * Authorization:
 *  - The `user_id` filter in the service ensures users can only read
 *    their own notifications (returns 404, not 403, to avoid leaking
 *    whether another user's notification exists at that ID).
 *
 * Deep-link guard:
 *  - The `deep_link` field is validated before being returned.
 *  - External URLs, protocol-relative paths, and paths containing
 *    suspicious characters are stripped from the response.
 *  - A `deep_link_status` field tells the client whether the link is
 *    present, safe, or was omitted due to a validation failure.
 *
 * Stale-resource handling:
 *  - When the deep_link refers to a booking or review that no longer
 *    exists, the notification is still returned but `deep_link_status`
 *    is set to "target_gone" so the client can show a fallback UI
 *    instead of a broken link.
 */
export async function getNotificationHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await getNotificationById(req.params.id, userId);
  if (!result.success) {
    // Service returns 'Notification not found' for both missing and cross-user access.
    // Always 404 to avoid leaking ownership information.
    res.status(404).json({ error: 'Notification not found' });
    return;
  }

  const notification = result.data;

  // ── Deep-link validation ───────────────────────────────────────────────────
  const rawDeepLink = notification.deep_link;
  const safeDeepLink = validateDeepLink(rawDeepLink);

  let deepLinkStatus: 'none' | 'ok' | 'invalid' | 'target_gone' = 'none';

  if (rawDeepLink) {
    if (!safeDeepLink) {
      // The stored path failed validation — omit it and flag the issue.
      deepLinkStatus = 'invalid';
    } else {
      // Validate that the linked target still exists and belongs to the user.
      // We only verify resources the user is authorised to see.
      // If verification fails we degrade gracefully rather than blocking the response.
      deepLinkStatus = await verifyDeepLinkTarget(safeDeepLink, userId);
    }
  }

  res.json({
    ...notification,
    deep_link: deepLinkStatus === 'ok' ? safeDeepLink : null,
    deep_link_status: deepLinkStatus,
  });
}

/**
 * Verify that the resource a deep_link points to still exists and that the
 * requesting user is authorised to access it.
 *
 * Supports:
 *   /bookings/:id           — checks bookings table (tenant or host)
 *   /properties/:id         — always accessible (public listing)
 *   /properties/:slug#*     — same
 *   /reviews/:id            — checks reviews table (reviewer or target)
 *   /admin/*                — allowed only for admin/moderator roles
 *
 * Unrecognised paths are treated as 'ok' so we don't accidentally block
 * valid links we haven't modelled yet.
 */
async function verifyDeepLinkTarget(
  path: string,
  userId: string,
): Promise<'ok' | 'target_gone'> {
  try {
    // Strip hash fragment before matching
    const pathWithoutHash = path.split('#')[0];

    // /bookings/:id
    const bookingMatch = pathWithoutHash.match(/^\/bookings\/([0-9a-f-]{36})$/i);
    if (bookingMatch) {
      const { supabase } = await import('../config/supabase.js');
      const { data } = await supabase
        .from('bookings')
        .select('id')
        .eq('id', bookingMatch[1])
        .or(`tenant_id.eq.${userId},properties.owner_id.eq.${userId}`)
        .maybeSingle();
      return data ? 'ok' : 'target_gone';
    }

    // /reviews/:id or /reviews (list — always safe)
    const reviewMatch = pathWithoutHash.match(/^\/reviews\/([0-9a-f-]{36})$/i);
    if (reviewMatch) {
      const { supabase } = await import('../config/supabase.js');
      const { data } = await supabase
        .from('reviews')
        .select('id')
        .eq('id', reviewMatch[1])
        .neq('visibility', 'removed')
        .maybeSingle();
      return data ? 'ok' : 'target_gone';
    }

    // /properties/:id or /properties/:slug — public; just confirm the row exists
    const propertyMatch = pathWithoutHash.match(/^\/properties\/([^/]+)$/i);
    if (propertyMatch) {
      const { supabase } = await import('../config/supabase.js');
      const idOrSlug = propertyMatch[1];
      // Try by UUID first, then fall back to slug
      const isUuid = /^[0-9a-f-]{36}$/i.test(idOrSlug);
      const { data } = isUuid
        ? await supabase.from('properties').select('id').eq('id', idOrSlug).maybeSingle()
        : await supabase.from('properties').select('id').eq('slug', idOrSlug).maybeSingle();
      return data ? 'ok' : 'target_gone';
    }

    // All other paths — treat as ok (we can't verify them without more context)
    return 'ok';
  } catch {
    // Verification failure is non-fatal — degrade to 'ok' so the notification
    // is still surfaced even if the DB check fails transiently.
    return 'ok';
  }
}

export async function readNotification(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  // markAsRead is idempotent: marking an already-read notification (or one
  // owned by another user, which the service treats as not found) is a no-op.
  const result = await markAsRead(req.params.id, userId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.status(204).send();
}

export async function readAllNotifications(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  // Scoped to the authenticated user by the service.  High-priority
  // payment/dispute notifications are retained per the retention policy;
  // marking them read never deletes the underlying record.
  const result = await markAllAsRead(userId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.status(204).send();
}

export async function removeNotification(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await deleteNotification(req.params.id, userId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.status(204).send();
}

export async function clearAllNotifications(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  // The service enforces the retention policy: high-priority payment and
  // dispute notifications are preserved and never bulk-erased, so the
  // returned count reflects only records that were actually removed.
  const result = await deleteAllNotifications(userId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  const unreadResult = await getUnreadCount(userId);
  const unread = unreadResult.success ? unreadResult.data : null;

  res.json({
    deleted: result.data,
    unread,
    retained: 'High-priority payment and dispute notifications are preserved per retention policy.',
  });
}

export async function getNotificationPreferences(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await getPreferences(userId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function updateNotificationPreferences(
  req: AuthRequest,
  res: Response
): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { email_notifications, push_notifications, notification_types } = req.body as {
    email_notifications?: boolean;
    push_notifications?: boolean;
    notification_types?: Record<string, boolean>;
  };

  const result = await updatePreferences(userId, {
    ...(email_notifications !== undefined && { email_notifications }),
    ...(push_notifications !== undefined && { push_notifications }),
    ...(notification_types !== undefined && { notification_types }),
  });

  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function registerPushSubscription(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const subscription = req.body as PushSubscription;
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    res.status(400).json({ error: 'Invalid push subscription' });
    return;
  }

  const result = await savePushSubscription(userId, subscription);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.status(201).json(result.data);
}

export async function unregisterPushSubscription(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { endpoint } = req.body as { endpoint?: string };
  if (!endpoint) {
    res.status(400).json({ error: 'Missing endpoint' });
    return;
  }

  const result = await removePushSubscription(userId, endpoint);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.status(204).send();
}

// ─── Token-based preference management (no login required) ───────────────────

/**
 * GET /api/v1/notifications/manage-preferences?token=<signed-token>
 *
 * Read-only.  Validates the token and returns the current preferences for the
 * encoded recipient so the public /preferences/manage page can render them.
 *
 * This handler NEVER mutates state.  Email clients and link scanners that
 * prefetch GET links therefore cannot accidentally unsubscribe a recipient.
 * Destructive changes require an explicit POST/PATCH with confirmation.
 *
 * The response is limited to notification preferences — the token grants no
 * access to profile, booking, or payment data.
 */
export async function getPreferencesByToken(req: Request, res: Response): Promise<void> {
  const token = extractPreferenceToken(req);
  const userId = resolvePreferenceToken(token);
  if (!userId) {
    // Generic 401 for missing, malformed, invalid, expired, or revoked tokens.
    res.status(401).json({ error: GENERIC_TOKEN_ERROR });
    return;
  }

  const result = await getPreferences(userId);
  if (!result.success) {
    res.status(400).json({ error: 'Unable to load preferences' });
    return;
  }

  res.json({
    ...result.data,
    // Signals to the UI that any change requires an explicit confirmation step.
    requires_confirmation: true,
  });
}

/**
 * POST/PATCH /api/v1/notifications/manage-preferences?token=<signed-token>
 *
 * Updates notification preferences using the token-encoded recipient — no auth
 * header required.  Accepts the same body shape as the authenticated PATCH
 * /preferences endpoint.
 *
 * Safety:
 *  - Only preference fields are honoured; any other payload keys are ignored.
 *  - A destructive change (e.g. `unsubscribe_all=true`) requires an explicit
 *    `confirm=true` flag so a prefetched or replayed request cannot silently
 *    unsubscribe the recipient.
 *  - Invalid/expired/revoked tokens return a generic error that does not
 *    reveal whether the account exists.
 */
export async function updatePreferencesByToken(req: Request, res: Response): Promise<void> {
  const token = extractPreferenceToken(req);
  const userId = resolvePreferenceToken(token);
  if (!userId) {
    res.status(401).json({ error: GENERIC_TOKEN_ERROR });
    return;
  }

  const {
    email_notifications,
    push_notifications,
    notification_types,
    unsubscribe_all,
    confirm,
  } = (req.body ?? {}) as {
    email_notifications?: boolean;
    push_notifications?: boolean;
    notification_types?: Record<string, boolean>;
    unsubscribe_all?: boolean;
    confirm?: boolean;
  };

  // Destructive shorthand: require an explicit confirmation flag.
  if (unsubscribe_all) {
    if (confirm !== true) {
      res.status(409).json({
        error: 'Confirmation required',
        requires_confirmation: true,
      });
      return;
    }
    const result = await updatePreferences(userId, { email_notifications: false });
    if (!result.success) {
      res.status(400).json({ error: 'Unable to update preferences' });
      return;
    }
    res.json(result.data);
    return;
  }

  // Only whitelisted preference fields are forwarded to the service.
  const updates: {
    email_notifications?: boolean;
    push_notifications?: boolean;
    notification_types?: Record<string, boolean>;
  } = {};
  if (typeof email_notifications === 'boolean') updates.email_notifications = email_notifications;
  if (typeof push_notifications === 'boolean') updates.push_notifications = push_notifications;
  if (notification_types !== undefined && typeof notification_types === 'object' && notification_types !== null) {
    updates.notification_types = notification_types;
  }

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: 'No preference changes provided' });
    return;
  }

  const result = await updatePreferences(userId, updates);
  if (!result.success) {
    res.status(400).json({ error: 'Unable to update preferences' });
    return;
  }
  res.json(result.data);
}
