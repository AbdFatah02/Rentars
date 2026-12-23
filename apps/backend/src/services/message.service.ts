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
import { writeAuditLog } from './auditLog.service.js';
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
 * Maximum raw payload size accepted before sanitisation. Anything larger is
 * rejected outright so oversized payloads never reach the sanitiser.
 */
const MAX_RAW_BODY_LENGTH = 10_000;

/**
 * Maximum messages exchanged in a single (property, conversation) pair per day.
 * Hosts and tenants share this budget so each side effectively gets ~15 sends.
 */
const MESSAGE_DAILY_LIMIT = 30;

/**
 * Per-user burst guard: maximum messages a single user may send across all
 * conversations within a rolling hour. Calibrated well above normal
 * conversation rates (a typical booking thread is a handful of messages).
 */
const USER_HOURLY_LIMIT = 60;

/** Minimum interval (ms) between two consecutive messages from the same user. */
const USER_MIN_INTERVAL_MS = 1_000;

/** Allowed report reasons for message abuse reports. */
const REPORT_REASONS = new Set([
  'spam',
  'harassment',
  'unsafe_link',
  'external_payment',
  'prohibited_content',
  'other',
]);

/** Roles permitted to review reported message evidence. */
const REVIEWER_ROLES = new Set(['moderator', 'admin', 'support']);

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

export interface MessageReportEvidence {
  id: string;
  report_id: string;
  message_id: string;
  property_id: string;
  sender_id: string;
  recipient_id: string;
  body: string;
  message_created_at: string;
  captured_at: string;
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

// ─── Per-user rate limit helpers ──────────────────────────────────────────────

/**
 * Per-user rate guard: enforces a minimum interval between sends and a rolling
 * hourly cap across all conversations. Returns true if the sender may proceed.
 */
async function checkUserRateLimit(
  senderId: string,
): Promise<{ allowed: boolean; reason?: string }> {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  const { data: recent, error } = await supabase
    .from('messages')
    .select('created_at')
    .eq('sender_id', senderId)
    .gte('created_at', since)
    .order('created_at', { ascending: false });

  if (error) {
    // Fail open on infrastructure errors so legitimate users are not blocked.
    console.error('[checkUserRateLimit] Query failed:', error.message);
    return { allowed: true };
  }

  const rows = (recent ?? []) as { created_at: string }[];

  if (rows.length >= USER_HOURLY_LIMIT) {
    return {
      allowed: false,
      reason: 'You are sending messages too quickly. Please try again later.',
    };
  }

  if (rows.length > 0) {
    const lastSent = new Date(rows[0].created_at).getTime();
    if (Date.now() - lastSent < USER_MIN_INTERVAL_MS) {
      return {
        allowed: false,
        reason: 'Please wait a moment before sending another message.',
      };
    }
  }

  return { allowed: true };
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

  // ── 2. Payload size guard ─────────────────────────────────────────────────────
  if (typeof body !== 'string' || body.trim().length === 0) {
    return { success: false, error: 'Message body is required' };
  }
  if (body.length > MAX_RAW_BODY_LENGTH) {
    return {
      success: false,
      error: `Message is too long. Maximum length is ${MAX_BODY_LENGTH} characters.`,
    };
  }

  // ── 2b. Per-user rate limit ───────────────────────────────────────────────────
  const userRate = await checkUserRateLimit(senderId);
  if (!userRate.allowed) {
    return { success: false, error: userRate.reason ?? 'Rate limit exceeded' };
  }

  // ── 2c. Daily limit ───────────────────────────────────────────────────────────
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
  if (cleanBody.length > MAX_BODY_LENGTH) {
    return {
      success: false,
      error: `Message is too long. Maximum length is ${MAX_BODY_LENGTH} characters.`,
    };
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
 * Report a message for abuse. Only a participant in the message (sender or
 * recipient) may report it. The message body is snapshotted into
 * `message_report_evidence` so reviewers can inspect it even if the original
 * message is later deleted or the reporter's account is removed.
 *
 * Deleted users are handled gracefully: if the message no longer exists (or
 * the reporter is not a participant), a generic not-found error is returned so
 * existence is never leaked.
 */
export async function reportMessage(
  reporterId: string,
  messageId: string,
  reason: string,
  details?: string,
): Promise<ServiceResponse<{ reportId: string }>> {
  if (!REPORT_REASONS.has(reason)) {
    return { success: false, error: 'Invalid report reason' };
  }

  const { data: message, error: messageError } = await supabase
    .from('messages')
    .select('id, property_id, sender_id, recipient_id, body, created_at')
    .eq('id', messageId)
    .maybeSingle();

  if (messageError) return { success: false, error: messageError.message };

  const msg = message as
    | {
        id: string;
        property_id: string;
        sender_id: string;
        recipient_id: string;
        body: string;
        created_at: string;
      }
    | null;

  // Non-participants and missing messages get the same response.
  if (!msg || (msg.sender_id !== reporterId && msg.recipient_id !== reporterId)) {
    return { success: false, error: 'Message not found' };
  }

  const cleanDetails = details
    ? sanitizeResponse(details, 1_000)
    : null;

  // Create the abuse report row (target_type = 'message').
  const { data: report, error: reportError } = await supabase
    .from('abuse_reports')
    .insert({
      reporter_id: reporterId,
      target_type: 'message',
      target_id: messageId,
      reason,
      details: cleanDetails,
      status: 'open',
    })
    .select('id')
    .single();

  if (reportError || !report) {
    return { success: false, error: reportError?.message ?? 'Failed to create report' };
  }

  const reportId = (report as { id: string }).id;

  // Snapshot the message into evidence storage, separate from normal access.
  const { error: evidenceError } = await supabase
    .from('message_report_evidence')
    .insert({
      report_id: reportId,
      message_id: msg.id,
      property_id: msg.property_id,
      sender_id: msg.sender_id,
      recipient_id: msg.recipient_id,
      body: msg.body,
      message_created_at: msg.created_at,
      captured_at: new Date().toISOString(),
    });

  if (evidenceError) {
    console.error('[reportMessage] Failed to store evidence:', evidenceError.message);
  }

  // Audit the report action.
  await writeAuditLog({
    actor_id: reporterId,
    action: 'message.report.create',
    target_type: 'message',
    target_id: messageId,
    metadata: { report_id: reportId, reason },
  }).catch((err) => console.error('[reportMessage] Audit log failed:', err));

  // Notify moderators (best-effort; failures must not block the report).
  try {
    const { data: moderators } = await supabase
      .from('users')
      .select('id')
      .in('role', Array.from(REVIEWER_ROLES));

    for (const mod of (moderators ?? []) as { id: string }[]) {
      await createNotification(mod.id, 'abuse_report_created', {
        reportId,
        targetType: 'message',
        targetId: messageId,
        reason,
      });
    }
  } catch (err) {
    console.error('[reportMessage] Failed to notify moderators:', err);
  }

  return { success: true, data: { reportId } };
}

/**
 * Retrieve the snapshotted evidence for a reported message. Only authorized
 * reviewers (moderator/admin/support) may access it, and every access is
 * recorded in the audit log. Non-reviewers receive a generic not-found error.
 */
export async function getReportedMessageEvidence(
  reportId: string,
  reviewerId: string,
): Promise<ServiceResponse<MessageReportEvidence>> {
  const { data: reviewer, error: reviewerError } = await supabase
    .from('users')
    .select('id, role')
    .eq('id', reviewerId)
    .maybeSingle();

  if (reviewerError) return { success: false, error: reviewerError.message };

  const role = (reviewer as { role?: string } | null)?.role;
  if (!reviewer || !role || !REVIEWER_ROLES.has(role)) {
    return { success: false, error: 'Report not found' };
  }

  const { data: evidence, error: evidenceError } = await supabase
    .from('message_report_evidence')
    .select('*')
    .eq('report_id', reportId)
    .maybeSingle();

  if (evidenceError) return { success: false, error: evidenceError.message };
  if (!evidence) return { success: false, error: 'Report not found' };

  // Audit every reviewer access to reported evidence.
  await writeAuditLog({
    actor_id: reviewerId,
    action: 'message.report.evidence.view',
    target_type: 'message_report',
    target_id: reportId,
    metadata: { message_id: (evidence as MessageReportEvidence).message_id },
  }).catch((err) => console.error('[getReportedMessageEvidence] Audit log failed:', err));

  return { success: true, data: evidence as MessageReportEvidence };
}
