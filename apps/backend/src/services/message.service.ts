/**
 * Message service — rate-limited, property-scoped inquiries between a
 * prospective tenant and a host. No private contact info is ever exposed;
 * participants only see each other's user id.
 *
 * Abuse prevention (added alongside core messaging):
 *  - Block check: neither party can message if a block exists in either direction.
 *  - Per-conversation daily limit (MESSAGE_DAILY_LIMIT): throttles bursts
 *    without affecting legitimate booking communication.
 *  - Link safety: messages containing unsafe protocol links are rejected;
 *    shortener links are flagged and auto-submitted as abuse reports for review.
 *  - Content length: body is capped at 2 000 chars after sanitisation.
 */

import { supabase } from '../config/supabase.js';
import { sanitizeResponse } from '../utils/sanitize.js';
import { checkAndSanitizeLinks } from '../utils/linkSafety.js';
import { createNotification, shouldSendInApp } from './notification.service.js';
import { isBlocked } from './blockList.service.js';
import { createAbuseReport } from './blockList.service.js';
import { isUserSuspended } from './userModeration.service.js';
import type { ServiceResponse } from './index.js';

// ─── Access control ────────────────────────────────────────────────────────────

/**
 * Non-enumerating error returned whenever a caller is not an eligible
 * participant of the booking/thread. It deliberately does not distinguish
 * between "thread does not exist", "booking not found", and "not a
 * participant", so callers cannot probe for the existence of threads.
 */
const ACCESS_DENIED_ERROR = 'Conversation not found';

/**
 * A booking is considered "active" for messaging while it is not cancelled
 * or rejected. Completed bookings remain readable (for dispute/history
 * purposes) but are closed to new messages. Deleted accounts are never
 * eligible participants.
 */
const CLOSED_BOOKING_STATUSES = new Set(['cancelled', 'canceled', 'rejected', 'declined']);

interface BookingParticipantRow {
  id: string;
  property_id: string;
  tenant_id: string | null;
  host_id: string | null;
  status: string | null;
}

interface ResolvedBooking {
  booking: BookingParticipantRow;
  /** The other eligible participant (never the caller). */
  counterpartId: string;
  /** True when the booking is closed to new messages. */
  isClosed: boolean;
}

/**
 * Resolve a booking from trusted storage and verify that `userId` is an
 * eligible participant. Never trusts caller-supplied participant ids.
 *
 * Returns `null` for any failure (missing booking, non-participant, deleted
 * account) so callers can respond with a single non-enumerating error.
 */
async function resolveBookingForParticipant(
  bookingId: string,
  userId: string,
): Promise<ResolvedBooking | null> {
  if (!bookingId || !userId) return null;

  const { data, error } = await supabase
    .from('bookings')
    .select('id, property_id, tenant_id, host_id, status')
    .eq('id', bookingId)
    .maybeSingle();

  if (error || !data) return null;

  const booking = data as BookingParticipantRow;

  const isTenant = booking.tenant_id === userId;
  const isHost = booking.host_id === userId;
  if (!isTenant && !isHost) return null;

  const counterpartId = isTenant ? booking.host_id : booking.tenant_id;
  if (!counterpartId || counterpartId === userId) return null;

  // Deleted accounts are not eligible participants. Check both sides so a
  // deleted counterpart cannot be messaged and a deleted caller cannot read.
  const { data: users, error: usersError } = await supabase
    .from('users')
    .select('id, deleted_at')
    .in('id', [userId, counterpartId]);

  if (usersError) return null;

  const rows = (users ?? []) as Array<{ id: string; deleted_at: string | null }>;
  const caller = rows.find((u) => u.id === userId);
  const counterpart = rows.find((u) => u.id === counterpartId);

  if (!caller || caller.deleted_at) return null;
  if (!counterpart || counterpart.deleted_at) return null;

  const status = (booking.status ?? '').toLowerCase();
  const isClosed = CLOSED_BOOKING_STATUSES.has(status);

  return { booking, counterpartId, isClosed };
}

// ─── Constants ─────────────────────────────────────────────────────────────────

/** Maximum message body length (characters, after sanitisation). */
const MAX_BODY_LENGTH = 2_000;

/**
 * Maximum messages exchanged in a single (property, conversation) pair per day.
 * Hosts and tenants share this budget so each side effectively gets ~15 sends.
 */
const MESSAGE_DAILY_LIMIT = 30;

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface Message {
  id: string;
  property_id: string;
  sender_id: string;
  recipient_id: string;
  body: string;
  read_at: string | null;
  created_at: string;
}

// ─── Daily limit helpers ──────────────────────────────────────────────────────

/**
 * Returns canonical (participant_a, participant_b) where participant_a < participant_b.
 * Ensures the message_daily_counts PK is always the same regardless of send direction.
 */
function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/**
 * Check whether the daily message limit for this conversation has been reached.
 * Returns true if the sender may proceed.
 */
async function checkDailyLimit(
  propertyId: string,
  senderId: string,
  recipientId: string,
): Promise<{ allowed: boolean; current: number }> {
  const [pa, pb] = canonicalPair(senderId, recipientId);
  const today = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"

  const { data } = await supabase
    .from('message_daily_counts')
    .select('message_count')
    .eq('property_id', propertyId)
    .eq('participant_a', pa)
    .eq('participant_b', pb)
    .eq('day', today)
    .maybeSingle();

  const current = (data as { message_count: number } | null)?.message_count ?? 0;
  return { allowed: current < MESSAGE_DAILY_LIMIT, current };
}

/**
 * Atomically increment the daily counter for this conversation.
 * Uses upsert so the first message of the day creates the row.
 */
async function incrementDailyCount(
  propertyId: string,
  senderId: string,
  recipientId: string,
): Promise<void> {
  const [pa, pb] = canonicalPair(senderId, recipientId);
  const today = new Date().toISOString().slice(0, 10);

  // Read-then-write is acceptable here: the daily limit is a soft guard,
  // not a financial boundary, so a rare race condition that lets one extra
  // message through is acceptable.
  const { data: existing } = await supabase
    .from('message_daily_counts')
    .select('message_count')
    .eq('property_id', propertyId)
    .eq('participant_a', pa)
    .eq('participant_b', pb)
    .eq('day', today)
    .maybeSingle();

  const current = (existing as { message_count: number } | null)?.message_count ?? 0;

  await supabase.from('message_daily_counts').upsert(
    {
      property_id: propertyId,
      participant_a: pa,
      participant_b: pb,
      day: today,
      message_count: current + 1,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'property_id,participant_a,participant_b,day' },
  );
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Send a message about a booking. The booking is resolved from trusted
 * storage and the authenticated `senderId` must be one of its eligible
 * participants; any caller-supplied `recipientId` is ignored so request-body
 * identities can never override the authenticated actor.
 *
 * Abuse prevention flow:
 *  1. Participant check against the booking.
 *  2. Block check (bidirectional).
 *  3. Daily per-conversation limit.
 *  4. Link safety: reject unsafe protocol links; flag shortener links.
 *  5. Sanitise body (HTML-strip + length cap).
 */
export async function sendMessage(
  senderId: string,
  bookingId: string,
  body: string,
  _recipientId?: string,
): Promise<ServiceResponse<Message>> {
  // ── Resolve booking & verify participant ─────────────────────────────────────
  const resolved = await resolveBookingForParticipant(bookingId, senderId);
  if (!resolved) {
    return { success: false, error: ACCESS_DENIED_ERROR };
  }

  if (resolved.isClosed) {
    return { success: false, error: 'This booking is closed to new messages' };
  }

  const propertyId = resolved.booking.property_id;
  const resolvedRecipientId = resolved.counterpartId;

  // ── 0. Suspension check ───────────────────────────────────────────────────────
  // Suspended accounts cannot initiate or reply to messages. Read access is
  // intentionally preserved (see getConversation) so disputes can still be
  // reviewed by moderators and the affected parties. Restoration re-enables
  // sending only after the moderation service clears the suspension.
  const senderSuspended = await isUserSuspended(senderId);
  if (senderSuspended) {
    return {
      success: false,
      error: 'Your account is suspended and cannot send messages. Contact support for review.',
    };
  }

  // ── 1. Block check ────────────────────────────────────────────────────────────
  const blocked = await isBlocked(senderId, resolvedRecipientId);
  if (blocked) {
    return {
      success: false,
      error: 'You cannot send messages to this user',
    };
  }

  // ── 2. Daily limit ────────────────────────────────────────────────────────────
  const { allowed, current } = await checkDailyLimit(propertyId, senderId, resolvedRecipientId);
  if (!allowed) {
    return {
      success: false,
      error: `Daily message limit of ${MESSAGE_DAILY_LIMIT} reached for this conversation. Please try again tomorrow.`,
    };
  }

  // ── 3. Link safety ────────────────────────────────────────────────────────────
  const linkCheck = checkAndSanitizeLinks(body);

  if (linkCheck.hasUnsafe) {
    return {
      success: false,
      error: 'Your message contains unsafe links and cannot be sent.',
    };
  }

  // ── 4. Sanitise body ──────────────────────────────────────────────────────────
  const cleanBody = sanitizeResponse(linkCheck.sanitizedText, MAX_BODY_LENGTH);
  if (!cleanBody) {
    return { success: false, error: 'Message body is required' };
  }

  // ── 5. Persist ────────────────────────────────────────────────────────────────
  const { data, error } = await supabase
    .from('messages')
    .insert({
      property_id: propertyId,
      sender_id: senderId,
      recipient_id: resolvedRecipientId,
      body: cleanBody,
    })
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  const message = data as Message;

  // ── 6. Increment daily counter ────────────────────────────────────────────────
  await incrementDailyCount(propertyId, senderId, resolvedRecipientId).catch((err) =>
    console.error('[sendMessage] Failed to increment daily count:', err),
  );

  // ── 7. Auto-flag shortener links for moderation review ────────────────────────
  if (linkCheck.hasShortener) {
    createAbuseReport(
      senderId,
      'message',
      message.id,
      'unsafe_link',
      `Message contains URL shortener links: ${linkCheck.classifications
        .filter((c) => c.verdict === 'shortener')
        .map((c) => c.url)
        .join(', ')
        .slice(0, 500)}`,
    ).catch((err) =>
      console.error('[sendMessage] Failed to auto-flag shortener link:', err),
    );
  }

  // ── 8. Notify recipient ───────────────────────────────────────────────────────
  try {
    const send = await shouldSendInApp(resolvedRecipientId, 'message_received');
    if (send) {
      await createNotification(resolvedRecipientId, 'message_received', {
        messageId: message.id,
        propertyId,
        senderId,
      });
    }
  } catch (err) {
    console.error(`[sendMessage] Failed to notify recipient ${resolvedRecipientId}:`, err);
  }

  return { success: true, data: message };
}

/**
 * List the conversation for a booking. The booking is resolved from trusted
 * storage and the caller must be an eligible participant; any caller-supplied
 * counterpart identifier is ignored. Completed bookings remain readable for
 * history/dispute purposes; cancelled/rejected bookings and deleted accounts
 * are denied with a non-enumerating error.
 *
 * Read access is deliberately NOT gated on suspension status: suspended users
 * (and moderators reviewing a dispute) must still be able to read existing
 * threads. Only sending is blocked while suspended.
 */
export async function getConversation(
  userId: string,
  bookingId: string,
  _otherUserId?: string,
): Promise<ServiceResponse<Message[]>> {
  const resolved = await resolveBookingForParticipant(bookingId, userId);
  if (!resolved) {
    return { success: false, error: ACCESS_DENIED_ERROR };
  }

  const { booking, counterpartId } = resolved;

  const { data, error } = await supabase
    .from('messages')
    .select('*')
    .eq('property_id', booking.property_id)
    .or(
      `and(sender_id.eq.${userId},recipient_id.eq.${counterpartId}),and(sender_id.eq.${counterpartId},recipient_id.eq.${userId})`,
    )
    .order('created_at', { ascending: true });

  if (error) return { success: false, error: ACCESS_DENIED_ERROR };
  return { success: true, data: (data ?? []) as Message[] };
}

/**
 * Mark a message read. The message's booking is resolved from trusted storage
 * and only an eligible participant who is the message recipient may mark it
 * read. Non-participants and non-recipients receive the same non-enumerating
 * error so message existence is never disclosed.
 */
export async function markMessageRead(
  messageId: string,
  userId: string,
): Promise<ServiceResponse<Message>> {
  const { data: existing, error: fetchError } = await supabase
    .from('messages')
    .select('id, property_id, sender_id, recipient_id, booking_id')
    .eq('id', messageId)
    .maybeSingle();

  if (fetchError || !existing) {
    return { success: false, error: ACCESS_DENIED_ERROR };
  }

  const messageRow = existing as {
    id: string;
    property_id: string;
    sender_id: string;
    recipient_id: string;
    booking_id?: string | null;
  };

  if (messageRow.recipient_id !== userId) {
    return { success: false, error: ACCESS_DENIED_ERROR };
  }

  // Verify the caller is still an eligible participant of the booking.
  if (messageRow.booking_id) {
    const resolved = await resolveBookingForParticipant(messageRow.booking_id, userId);
    if (!resolved) {
      return { success: false, error: ACCESS_DENIED_ERROR };
    }
  }

  const { data, error } = await supabase
    .from('messages')
    .update({ read_at: new Date().toISOString() })
    .eq('id', messageId)
    .eq('recipient_id', userId)
    .select()
    .maybeSingle();

  if (error || !data) return { success: false, error: ACCESS_DENIED_ERROR };

  return { success: true, data: data as Message };
}

/**
 * List attachments for a booking thread. Access is gated on the same
 * participant check as message listing; non-participants receive a
 * non-enumerating error and never see attachment metadata.
 */
export async function listAttachments(
  userId: string,
  bookingId: string,
): Promise<ServiceResponse<Array<{ id: string; message_id: string; url: string }>>> {
  const resolved = await resolveBookingForParticipant(bookingId, userId);
  if (!resolved) {
    return { success: false, error: ACCESS_DENIED_ERROR };
  }

  const { booking, counterpartId } = resolved;

  const { data, error } = await supabase
    .from('message_attachments')
    .select('id, message_id, url, messages!inner(property_id, sender_id, recipient_id)')
    .eq('messages.property_id', booking.property_id)
    .or(
      `messages.sender_id.eq.${userId},messages.recipient_id.eq.${userId}`,
    );

  if (error) return { success: false, error: ACCESS_DENIED_ERROR };

  const rows = (data ?? []) as Array<{
    id: string;
    message_id: string;
    url: string;
    messages?: { sender_id: string; recipient_id: string };
  }>;

  // Defensive filter: only attachments belonging to this booking's thread.
  const filtered = rows
    .filter((row) => {
      const m = row.messages;
      if (!m) return false;
      return (
        (m.sender_id === userId && m.recipient_id === counterpartId) ||
        (m.sender_id === counterpartId && m.recipient_id === userId)
      );
    })
    .map(({ id, message_id, url }) => ({ id, message_id, url }));

  return { success: true, data: filtered };
}
