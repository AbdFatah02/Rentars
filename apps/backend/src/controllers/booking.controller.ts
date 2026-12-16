import type { Request, Response } from 'express';
import { BookingService } from '@/services/booking.service.js';
import { getPropertyById } from '@/services/property.service.js';
import { generateIcs, generateIcsFeed } from '@/utils/ics.js';
import type { IcsEventInput } from '@/utils/ics.js';
import { supabase } from '@/config/supabase.js';
import type { AuthRequest } from '@/middleware/auth.middleware.js';
import type { BookingModification } from '@/services/booking.service.js';
import { BookingErrorCode } from '@/services/booking.service.js';
import type { BookingActor } from '@/services/bookingAuthorization.service.js';
import { lookup, store, lockKey, completeKey, releaseKey, hashRequestBody } from '@/services/idempotency.service.js';
import { fetchReceiptData, generateReceiptPdf } from '@/services/receipt.service.js';
import {
  getOrCreateToken,
  rotateToken as rotateCalendarToken,
  validateToken as validateCalendarToken,
  revokeToken as revokeCalendarToken,
} from '@/services/calendarToken.service.js';

/**
 * The authenticated caller, from the JWT populated by `authenticate`. Returns
 * undefined when there is no caller, so handlers can answer 401.
 */
function bookingActor(req: Request): BookingActor | undefined {
  const user = (req as Request & { user?: { id: string; role?: string } }).user;
  return user?.id ? { id: user.id, role: user.role } : undefined;
}

const bookingService = new BookingService();

/**
 * Stable, non-disclosing message returned whenever a booking request loses the
 * race for an overlapping date range. It intentionally reveals nothing about
 * the competing reservation (no tenant, booking id, or exact dates).
 */
export const BOOKING_CONFLICT_MESSAGE =
  'The selected dates are no longer available. Please choose different dates.';

/**
 * Maps a failed booking-service result onto an HTTP status code.
 *
 * A `BOOKING_CONFLICT` error code (or the legacy `conflict` flag) always maps
 * to 409 so that concurrent overlapping requests receive a consistent,
 * non-disclosing conflict response.
 */
function bookingErrorStatus(
  result: { error?: string; code?: string; conflict?: boolean; statusCode?: number },
  fallback = 400,
): number {
  if (result.code === BookingErrorCode.BOOKING_CONFLICT || result.conflict) {
    return 409;
  }
  return result.statusCode ?? fallback;
}

/**
 * Builds the JSON body for a failed booking-service result. Conflict responses
 * use the stable message so no competing-tenant information leaks.
 */
function bookingErrorBody(result: {
  error?: string;
  code?: string;
  conflict?: boolean;
  details?: unknown;
}): Record<string, unknown> {
  if (result.code === BookingErrorCode.BOOKING_CONFLICT || result.conflict) {
    return { error: BOOKING_CONFLICT_MESSAGE, code: BookingErrorCode.BOOKING_CONFLICT };
  }
  return { error: result.error, code: result.code, details: result.details };
}

export async function listUserBookings(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const pagination = (req as AuthRequest & { parsedPagination?: { page: number; pageSize: number } }).parsedPagination;
  const page = pagination?.page ?? Number(req.query.page ?? 1);
  const pageSize = pagination?.pageSize ?? Number(req.query.pageSize ?? req.query.limit ?? 20);

  const status = typeof req.query.status === 'string' ? req.query.status : null;

  const sortRaw = typeof req.query.sort === 'string' ? req.query.sort : 'created';
  const sort = ['date', 'price', 'created'].includes(sortRaw) ? (sortRaw as 'date' | 'price' | 'created') : 'created';

  const orderRaw = typeof req.query.order === 'string' ? req.query.order : 'desc';
  const order = orderRaw === 'asc' ? 'asc' : 'desc';

  const result = await bookingService.getUserBookings(userId, page, pageSize, status, sort, order);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * POST /api/v1/bookings/:id/modifications
 *
 * Request a date change for a booking.
 * Only the booking tenant may request a modification.
 * Body: { requested_start: string, requested_end: string, reason?: string }
 */
export async function requestModification(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { requested_start, requested_end, reason, guest_count } = req.body as {
    requested_start: string;
    requested_end: string;
    reason?: string;
    guest_count?: number;
  };

  const result = await bookingService.requestModification(
    req.params.id,
    authUser.id,
    requested_start,
    requested_end,
    reason,
    guest_count,
  );

  if (!result.success) {
    const statusCode =
      result.error?.startsWith('Forbidden') ? 403
      : result.error === 'Booking not found'  ? 404
      : bookingErrorStatus(result);
    res.status(statusCode).json(bookingErrorBody(result));
    return;
  }

  res.status(201).json(result.data);
}

/**
 * POST /api/v1/bookings/:id/modifications/:modId/accept
 *
 * Accept a pending date-change request.
 * Only the host (property owner) may accept.
 */
export async function acceptModification(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.acceptModification(req.params.id, authUser.id, req.params.modId);

  if (!result.success) {
    const statusCode =
      result.error?.startsWith('Forbidden') ? 403
      : result.error === 'Booking not found' || result.error === 'Modification request not found' ? 404
      : bookingErrorStatus(result);
    res.status(statusCode).json(bookingErrorBody(result));
    return;
  }

  res.json(result.data);
}

/**
 * POST /api/v1/bookings/:id/modifications/:modId/decline
 *
 * Decline a pending date-change request.
 * Only the host (property owner) may decline.
 */
export async function declineModification(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.declineModification(req.params.id, authUser.id, req.params.modId);

  if (!result.success) {
    const statusCode =
      result.error?.startsWith('Forbidden') ? 403
      : result.error === 'Booking not found' || result.error === 'Modification request not found' ? 404
      : 400;
    res.status(statusCode).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * GET /api/v1/bookings/:id
 *
 * Returns the booking to its tenant, its host, or a role that may read any booking.
 * Anyone else receives 404.
 */
export async function getBooking(req: Request, res: Response): Promise<void> {
  const actor = bookingActor(req);
  if (!actor) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.getBookingForActor(req.params.id, actor);

  if (!result.success) {
    res.status(result.statusCode ?? 404).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * GET /api/v1/bookings/:id/status-history
 *
 * Same access rule as getBooking.
 */
export async function getBookingStatusHistory(req: Request, res: Response): Promise<void> {
  const actor = bookingActor(req);
  if (!actor) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.getBookingStatusHistoryForActor(req.params.id, actor);

  if (!result.success) {
    res.status(result.statusCode ?? 404).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function createBooking(req: Request, res: Response): Promise<void> {
  const authReq = req as AuthRequest;
  const userId = authReq.user?.id ?? authReq.userId;
  const idempotencyKey = req.headers['idempotency-key'];

  // ── Idempotency check ───────────────────────────────────────────────────────
  if (idempotencyKey) {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
      res.status(400).json({ error: 'Idempotency-Key header must be a non-empty string' });
      return;
    }

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const trimmedKey = idempotencyKey.trim();
    const requestHash = hashRequestBody(req.body);

    // Atomic claim: win the INSERT race or receive the existing record.
    const lockResult = await lockKey(userId, trimmedKey, requestHash);

    if (!lockResult.success) {
      // Financial operations must fail closed: without a durable claim we cannot
      // guarantee that a retry will not create a second pending booking.
      console.error('[idempotency] lock error:', lockResult.error);
      res.status(503).json({
        error: 'Booking could not be safely started. Please retry with the same Idempotency-Key.',
      });
      return;
    } else if (lockResult.data) {
      const lockData = lockResult.data;

      if (!lockData.claimed) {
        const record = (lockData as { claimed: false; existing: import('@/services/idempotency.service.js').IdempotencyRecord }).existing;

        if (record.request_hash !== requestHash) {
          // Same key, different payload → reject to prevent silent mutation.
          res.status(422).json({
            error:
              'Idempotency-Key has already been used with a different request payload. ' +
              'Use a new key for a different booking request.',
          });
          return;
        }

        if (record.status === 'processing') {
          // Another request is still in flight with the same key.
          res.status(409).json({
            error:
              'A request with this Idempotency-Key is already being processed. ' +
              'Retry after a short delay.',
          });
          return;
        }

        // Completed record with matching hash → replay.
        res
          .status(record.status_code)
          .set('Idempotent-Replayed', 'true')
          .json(record.response_body);
        return;
      }

      // We claimed the key — proceed and complete or release on failure.
      const claimedId = (lockData as { claimed: true; id: string }).id;

      const bookingInput = { ...req.body, tenant_id: req.body.tenant_id ?? userId };
      const result = await bookingService.createBooking(bookingInput);

      if (!result.success) {
        // Release the processing lock so the caller can retry.
        await releaseKey(claimedId);
        const status = bookingErrorStatus(result);
        res.status(status).json(bookingErrorBody(result));
        return;
      }

      const responseBody = result.data as unknown as Record<string, unknown>;
      const statusCode = 201;

      const completeResult = await completeKey(claimedId, responseBody, statusCode);
      if (!completeResult.success) {
        console.error('[idempotency] complete error:', completeResult.error);
      }

      res.status(statusCode).json(responseBody);
      return;
    }
  }

  // ── Fallback: no idempotency key provided ───────────────────────────────────
  const bookingInput = { ...req.body, tenant_id: req.body.tenant_id ?? userId };
  const result = await bookingService.createBooking(bookingInput);

  if (!result.success) {
    const status = bookingErrorStatus(result);
    res.status(status).json(bookingErrorBody(result));
    return;
  }

  res.status(201).json(result.data);
}

/**
 * POST /api/v1/bookings/:id/cancel
 *
 * Cancels a booking as the tenant. The refund amount is computed from the
 * configured refund policy, the escrow is settled accordingly, and both the
 * tenant and host are notified. Only the tenant may cancel.
 */
export async function cancelBooking(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string; role?: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.cancelBooking(req.params.id, authUser.id, new Date(), authUser.role);

  if (!result.success) {
    const statusCode =
      result.statusCode ??
      (result.error === 'Booking not found'
        ? 404
        : result.error?.startsWith('Forbidden')
          ? 403
          : result.error === 'Booking is already cancelled' ||
              result.error === 'Cannot cancel a completed booking' ||
              result.error === 'Cannot cancel a disputed booking. Resolve the dispute first.'
            ? 409
            : bookingErrorStatus(result));

    res.status(statusCode).json(bookingErrorBody(result));
    return;
  }

  res.json({
    ...result.data,
    ...(result.warning ? { warning: result.warning } : {}),
  });
}

export async function confirmBooking(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string; role?: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.confirmBooking(req.params.id, authUser.id, authUser.role);

  if (!result.success) {
    const statusCode = result.statusCode ?? (result.error?.startsWith('Forbidden') ? 403 : bookingErrorStatus(result));
    res.status(statusCode).json(bookingErrorBody(result));
    return;
  }

  res.json(result.data);
}

/**
 * POST /api/v1/bookings/:id/complete
 *
 * Marks a Confirmed booking as Completed.
 * Only the booking tenant may call this endpoint.
 */
export async function completeBooking(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string; role?: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.completeBooking(req.params.id, authUser.id, authUser.role);

  if (!result.success) {
    const statusCode = result.statusCode ??
      (result.error?.startsWith('Forbidden') ? 403
      : result.error === 'Booking not found'  ? 404
      : 400);
    res.status(statusCode).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * POST /api/v1/bookings/:id/dispute
 *
 * Opens a dispute on a Confirmed booking.
 * Only the booking tenant may call this endpoint.
 * Optional body: { reason: string }
 */
export async function disputeBooking(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
  const result = await bookingService.disputeBooking(req.params.id, authUser.id, reason);

  if (!result.success) {
    const statusCode =
      result.error?.startsWith('Forbidden') ? 403
      : result.error === 'Booking not found'  ? 404
      : 400;
    res.status(statusCode).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * PATCH /api/v1/bookings/:id
 *
 * Admin only. Denied attempts are audited by the service.
 */
export async function updateBooking(req: Request, res: Response): Promise<void> {
  const actor = bookingActor(req);
  if (!actor) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.updateBooking(req.params.id, req.body, actor);

  if (!result.success) {
    res.status(bookingErrorStatus(result)).json(bookingErrorBody(result));
    return;
  }

  res.json(result.data);
}

/**
 * DELETE /api/v1/bookings/:id
 *
 * Admin only. Denied attempts are audited by the service.
 */
export async function deleteBooking(req: Request, res: Response): Promise<void> {
  const actor = bookingActor(req);
  if (!actor) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.deleteBooking(req.params.id, actor);

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.status(204).send();
}

/**
 * GET /api/v1/bookings/:id/calendar.ics
 *
 * Returns a downloadable .ics file for the booking.
 * Only the booking's tenant is allowed to fetch it.
 */
export async function getBookingCalendar(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;

  const bookingResult = await bookingService.getBookingById(req.params.id);
  if (!bookingResult.success || !bookingResult.data) {
    res.status(404).json({ error: 'Booking not found' });
    return;
  }

  const booking = bookingResult.data;

  if (!booking.check_in || !booking.check_out) {
    res.status(422).json({ error: 'Booking is missing date information' });
    return;
  }

  // Fetch property for location, title, timezone, and host ID check
  let propertyTitle = 'Rental Stay';
  let propertyLocation = '';
  let propertyTimezone: string | undefined;
  let hostOwnerId: string | undefined;
  if (booking.property_id) {
    const propResult = await getPropertyById(booking.property_id);
    if (propResult.success && propResult.data) {
      const p = propResult.data as typeof propResult.data & { timezone?: string };
      propertyTitle = p.title ?? propertyTitle;
      const parts = [p.address, p.city, p.country].filter(Boolean);
      propertyLocation = parts.join(', ');
      hostOwnerId = p.owner_id;
      // Use the property's stored timezone (added in migration 00069).
      // Fall back to UTC when not set so existing rows are safe.
      propertyTimezone = p.timezone && p.timezone !== 'UTC' ? p.timezone : undefined;
    }
  }

  // Authorization: tenant or host may download
  const isTenant = authUser?.id === booking.tenant_id;
  const isHost = !!hostOwnerId && authUser?.id === hostOwnerId;
  if (!isTenant && !isHost) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  const isCancelled = booking.status === 'Cancelled' || booking.status === 'Expired';
  const description = [
    `Booking ID: ${booking.id}`,
    `Guests: ${booking.guest_count ?? 1}`,
    `Total: ${booking.total_price ?? ''} USDC`,
    `Status: ${booking.status ?? ''}`,
  ]
    .filter(Boolean)
    .join('\\n');

  const ics = generateIcs({
    uid: `booking-${booking.id}@rentars.app`,
    summary: `Stay at ${propertyTitle}`,
    description,
    location: propertyLocation,
    dtStart: booking.check_in,
    dtEnd: booking.check_out,
    created: booking.created_at,
    status: isCancelled ? 'CANCELLED' : 'CONFIRMED',
    sequence: isCancelled ? 1 : 0,
    timezone: propertyTimezone,
  });

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="booking-${booking.id}.ics"`);
  res.send(ics);
}

/**
 * GET /api/v1/bookings/calendar-feed-token
 *
 * Returns a persistent, rotatable token and a ready-to-subscribe calendar
 * feed URL for the authenticated user. The token is stored in the DB so it
 * can be individually revoked via the rotate or revoke endpoints.
 */
export async function getCalendarFeedToken(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await getOrCreateToken(authUser.id);
  if (!result.success) {
    res.status(500).json({ error: 'Failed to generate calendar feed token' });
    return;
  }

  const baseUrl = (req.headers['x-forwarded-proto'] ?? req.protocol) + '://' + req.headers.host;
  const feedUrl = `${baseUrl}/api/v1/calendar/feed/${result.data.token}.ics`;

  res.json({ token: result.data.token, feed_url: feedUrl });
}

/**
 * POST /api/v1/bookings/calendar-feed-token/rotate
 *
 * Revokes the existing token and issues a fresh one. Calendar apps that
 * cached the old subscription URL will receive 403 and must re-subscribe.
 * Use this when a token is believed to have been compromised.
 */
export async function rotateCalendarFeedToken(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await rotateCalendarToken(authUser.id);
  if (!result.success) {
    res.status(500).json({ error: 'Failed to rotate calendar feed token' });
    return;
  }

  const baseUrl = (req.headers['x-forwarded-proto'] ?? req.protocol) + '://' + req.headers.host;
  const feedUrl = `${baseUrl}/api/v1/calendar/feed/${result.data.token}.ics`;

  res.json({ token: result.data.token, feed_url: feedUrl });
}

/**
 * DELETE /api/v1/bookings/calendar-feed-token
 *
 * Revokes the current token entirely. The user's calendar feed will return
 * 403 until they create a new token via GET /calendar-feed-token.
 * Body: { token: string }
 */
export async function revokeCalendarFeedToken(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;
  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { token } = req.body as { token?: string };
  if (!token || typeof token !== 'string') {
    res.status(400).json({ error: 'token is required' });
    return;
  }

  const result = await revokeCalendarToken(token, authUser.id);
  if (!result.success) {
    res.status(500).json({ error: 'Failed to revoke calendar feed token' });
    return;
  }

  res.status(204).send();
}

/**
 * GET /api/v1/calendar/feed/:token.ics  (public — no auth middleware)
 *
 * Validates the persistent DB token, then returns a full iCalendar feed
 * containing all bookings (tenant and host) for the token's owner.
 * Cancelled and expired bookings are included with STATUS:CANCELLED so
 * calendar clients remove them cleanly.
 *
 * Property timezone is embedded in every event so dates survive DST changes.
 */
export async function getCalendarFeed(req: Request, res: Response): Promise<void> {
  const { token } = req.params as { token: string };

  // Strip .ics suffix if present (Express won't strip it automatically)
  const cleanToken = token.replace(/\.ics$/, '');

  const validation = await validateCalendarToken(cleanToken);
  if (!validation.success || !validation.data) {
    res.status(403).json({ error: 'Invalid or revoked calendar feed token' });
    return;
  }

  const userId = validation.data.user_id;

  // Fetch all bookings where the user is tenant — include property timezone
  const { data: tenantBookings } = await supabase
    .from('bookings')
    .select('*, properties(title, address, city, country, timezone)')
    .eq('tenant_id', userId)
    .order('check_in', { ascending: true });

  // Fetch all bookings for properties the user owns
  const { data: hostBookings } = await supabase
    .from('bookings')
    .select('*, properties!inner(title, address, city, country, timezone, owner_id)')
    .eq('properties.owner_id', userId)
    .neq('tenant_id', userId)
    .order('check_in', { ascending: true });

  const allBookings = [
    ...(tenantBookings ?? []),
    ...(hostBookings ?? []),
  ];

  const events: IcsEventInput[] = allBookings
    .filter((b) => b.check_in && b.check_out)
    .map((b) => {
      const prop = b.properties as {
        title?: string;
        address?: string;
        city?: string;
        country?: string;
        timezone?: string;
      } | null;
      const title = prop?.title ?? 'Rental Stay';
      const location = [prop?.address, prop?.city, prop?.country].filter(Boolean).join(', ');
      const isCancelled = b.status === 'Cancelled' || b.status === 'Expired';
      // Only set timezone when it is a meaningful non-UTC value so that
      // properties with no timezone set still produce valid UTC events.
      const timezone = prop?.timezone && prop.timezone !== 'UTC' ? prop.timezone : undefined;
      return {
        uid: `booking-${b.id}@rentars.app`,
        summary: `Stay at ${title}`,
        description: [
          `Booking ID: ${b.id}`,
          `Guests: ${b.guest_count ?? 1}`,
          `Total: ${b.total_price ?? ''} USDC`,
          `Status: ${b.status ?? ''}`,
        ].join('\\n'),
        location,
        dtStart: b.check_in as string,
        dtEnd: b.check_out as string,
        created: b.created_at as string | undefined,
        status: isCancelled ? 'CANCELLED' : ('CONFIRMED' as const),
        sequence: isCancelled ? 1 : 0,
        timezone,
      };
    });

  const ics = generateIcsFeed(events);

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="rentars-calendar.ics"`);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.send(ics);
}

/**
 * GET /api/v1/bookings/:id/receipt.pdf
 *
 * Generates and streams a PDF receipt for the booking.
 * Only the booking's tenant or the property's host may download it.
 */
export async function getBookingReceipt(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string } }).user;

  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const bookingResult = await bookingService.getBookingById(req.params.id);
  if (!bookingResult.success || !bookingResult.data) {
    res.status(404).json({ error: 'Booking not found' });
    return;
  }

  const booking = bookingResult.data;

  // Fetch property to check host ownership
  let hostOwnerId: string | undefined;
  if (booking.property_id) {
    const propResult = await getPropertyById(booking.property_id);
    if (propResult.success && propResult.data) {
      hostOwnerId = propResult.data.owner_id;
    }
  }

  // Authorisation: tenant or host only
  const isTenant = authUser.id === booking.tenant_id;
  const isHost = !!hostOwnerId && authUser.id === hostOwnerId;

  if (!isTenant && !isHost) {
    res.status(403).json({ error: 'Forbidden: only the tenant or host may download this receipt' });
    return;
  }

  // Only allow receipts for completed/confirmed bookings
  const receiptableStatuses = ['Confirmed', 'Completed', 'confirmed', 'completed'];
  if (!booking.status || !receiptableStatuses.includes(booking.status)) {
    res.status(422).json({ error: 'Receipt is only available for confirmed or completed bookings' });
    return;
  }

  const receiptResult = await fetchReceiptData(req.params.id);
  if (!receiptResult.success || !receiptResult.data) {
    res.status(500).json({ error: receiptResult.error ?? 'Failed to fetch receipt data' });
    return;
  }

  let pdfBuffer: Buffer | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      pdfBuffer = generateReceiptPdf(receiptResult.data);
      break;
    } catch {
      if (attempt === 2) {
        res.status(500).json({ error: 'Failed to generate PDF receipt' });
        return;
      }
    }
  }

  // pdfBuffer is always set here — the loop returns early on the second failure
  const buf = pdfBuffer!;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="receipt-${booking.id}.pdf"`);
  res.setHeader('Content-Length', buf.length);
  res.send(buf);
}

/**
 * POST /api/v1/bookings/:id/dispute
 *
 * Raise a dispute on a booking. Only the tenant or host may raise a dispute.
 */
export async function raiseDispute(req: Request, res: Response): Promise<void> {
  const userId = (req as Request & { user?: { id: string } }).user?.id;

  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { reason, details } = req.body as { reason: string; details?: string };

  const result = await bookingService.raiseDispute(req.params.id, userId, reason, details);

  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * POST /api/v1/bookings/:id/dispute/resolve
 *
 * Resolve a dispute on a booking. Only admins/moderators may resolve disputes.
 */
export async function resolveDispute(req: Request, res: Response): Promise<void> {
  const authUser = (req as Request & { user?: { id: string; role?: string } }).user;

  if (!authUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { resolution, admin_notes } = req.body as {
    resolution: 'refund_tenant' | 'release_to_host';
    admin_notes?: string;
  };

  const result = await bookingService.resolveDispute(
    req.params.id,
    authUser.id,
    resolution,
    admin_notes,
    authUser.role
  );

  if (!result.success) {
    const statusCode = result.statusCode ?? (result.error?.startsWith('Forbidden') ? 403 : 400);
    res.status(statusCode).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * GET /api/v1/bookings/:id/dispute/timeline
 *
 * Participant-safe dispute timeline. Distinguishes the recorded decision from
 * the (possibly still pending or failed) financial settlement action, without
 * exposing internal evidence or reviewer notes. (#943)
 *
 * Access: the booking tenant, the property host, or an admin/moderator.
 */
export async function getDisputeTimeline(req: Request, res: Response): Promise<void> {
  const actor = bookingActor(req);
  if (!actor) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await bookingService.getDisputeTimelineForActor(req.params.id, actor);

  if (!result.success) {
    res.status(result.statusCode ?? 404).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * GET /api/v1/bookings/:id/refund-preview
 *
 * Shows the refund calculation from the booking-time policy snapshot *before*
 * the tenant confirms cancellation.  Does not modify any state. (#769)
 *
 * Returns: { tier, refundPct, refundAmount, totalPrice, hoursUntilCheckIn, policy }
 */
export async function getRefundPreviewHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  // Load the booking to get check_in
  const bookingResult = await bookingService.getBookingById(req.params.id);
  if (!bookingResult.success || !bookingResult.data) {
    res.status(404).json({ error: 'Booking not found' });
    return;
  }

  const booking = bookingResult.data;

  // Only the tenant or admin can preview a refund
  if (booking.tenant_id !== userId && req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  if (!booking.check_in) {
    res.status(422).json({ error: 'Booking is missing check-in date' });
    return;
  }

  const result = await getRefundPreview(req.params.id, booking.check_in, new Date());
  if (!result.success || !result.data) {
    res.status(400).json({ error: result.error ?? 'Failed to compute refund preview' });
    return;
  }

  res.json({
    tier: result.data.tier,
    refundPct: result.data.refundPct,
    refundAmount: result.data.refundAmount,
    totalPrice: result.data.totalPrice,
    hoursUntilCheckIn: result.data.hoursUntilCheckIn,
    policy: result.data.policy,
    snapshotId: result.data.snapshotId,
  });
}

/**
 * GET /api/v1/bookings/:id/refund
 *
 * Returns the current refund request status for a booking. (#769)
 * Settlement states: requested, submitted, confirmed, failed, manual_review.
 */
export async function getRefundStatusHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await getRefundRequestByBooking(req.params.id);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  if (!result.data) {
    res.status(404).json({ error: 'No refund request found for this booking' });
    return;
  }

  const refund = result.data;

  // Only the tenant, host, or admin can view the refund status
  if (refund.tenant_id !== userId && refund.host_id !== userId && req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  res.json({
    id: refund.id,
    bookingId: refund.booking_id,
    status: refund.status,
    refundAmount: refund.refund_amount,
    refundTier: refund.refund_tier,
    refundPolicyPct: refund.refund_policy_pct,
    currency: refund.currency,
    txHash: refund.tx_hash,
    errorMessage: refund.error_message,
    attemptCount: refund.attempt_count,
    createdAt: refund.created_at,
    updatedAt: refund.updated_at,
  });
}

/**
 * GET /api/v1/bookings/idempotency-status
 *
 * Reconnect-safe status lookup for booking submissions that may have crossed a
 * connectivity boundary.  The frontend sends its pending idempotency key after
 * reconnect; this endpoint reports whether the server already committed the
 * booking so the client never blindly re-submits.
 *
 * Response shapes:
 *   { status: 'completed', booking: { ... } }   — booking was committed; client should surface it
 *   { status: 'processing' }                     — still in flight; client should retry later
 *   { status: 'not_found' }                      — key unknown or expired; client may resubmit
 *
 * Security:
 *   - Requires a valid session (authenticate middleware).
 *   - Only the owner of the idempotency record may query it; the lookup is
 *     scoped to the authenticated user so one user cannot probe another's keys.
 *   - The Idempotency-Key header value is the same UUID the client generated
 *     at form-open time (crypto.randomUUID in useBookingSubmit).
 */
export async function getIdempotencyStatus(req: Request, res: Response): Promise<void> {
  const authReq = req as AuthRequest;
  const userId = authReq.user?.id ?? authReq.userId;

  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const rawKey = req.headers['idempotency-key'];

  if (!rawKey || typeof rawKey !== 'string' || rawKey.trim() === '') {
    res.status(400).json({ error: 'Idempotency-Key header is required' });
    return;
  }

  const key = rawKey.trim();

  const result = await lookup(userId, key);

  if (!result.success) {
    res.status(503).json({ error: 'Status lookup temporarily unavailable' });
    return;
  }

  if (!result.data) {
    // Key has never been seen or has been purged — client may safely resubmit.
    res.status(404).json({ status: 'not_found' });
    return;
  }

  const record = result.data;

  if (record.status === 'processing') {
    res.json({ status: 'processing' });
    return;
  }

  // status === 'completed': return the original response body as `booking`.
  res.json({ status: 'completed', booking: record.response_body });
}
