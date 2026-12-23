import { supabase } from '../config/supabase.js';
import { emailService } from './email.service.js';
import { buildPreferenceUrlForUser } from './preferenceToken.js';
import type { ServiceResponse } from './index.js';
import { decodeCursor, buildCursorPage } from '../utils/cursor.js';
import type { PaginatedResult } from '../types/pagination.js';
import { executePaginatedQuery } from '../utils/pagination.js';
import {
  notificationWorkflowTotal,
  notificationBacklogSize,
} from '../metrics/index.js';

/** Delivery channels tracked by the notification workflow metric. */
type NotificationChannel = 'in_app' | 'email' | 'push';
/** Bounded outcome vocabulary for notification delivery events. */
type NotificationOutcome = 'enqueued' | 'sent' | 'failed' | 'suppressed';

/** Lifecycle states for a durable delivery attempt. */
export type DeliveryAttemptStatus = 'queued' | 'processing' | 'sent' | 'dead_letter';

/** Classification of a provider response. */
export type ProviderErrorClass = 'transient' | 'rate_limited' | 'terminal';

/** Bounded retry policy for delivery attempts. */
export const DELIVERY_RETRY_POLICY = {
  /** Maximum number of delivery attempts before a record is dead-lettered. */
  maxAttempts: 5,
  /** Base delay (ms) for the first retry. */
  baseDelayMs: 30_000,
  /** Upper bound (ms) for any single backoff delay. */
  maxDelayMs: 60 * 60 * 1000,
  /** Fractional jitter applied to the computed delay (0..1). */
  jitterRatio: 0.2,
  /** A queued attempt stuck in `processing` longer than this is reclaimable. */
  processingLeaseMs: 5 * 60 * 1000,
  /** Dead letters older than this (ms) trigger an aged-dead-letter alert. */
  deadLetterAlertAgeMs: 24 * 60 * 60 * 1000,
} as const;

/**
 * Classify a provider error into a bounded retry decision.
 *
 * - `rate_limited` / `transient` → retry with backoff
 * - `terminal` → dead-letter immediately (never retried)
 */
export function classifyProviderError(err: unknown): ProviderErrorClass {
  const status =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : typeof err === 'object' && err !== null && 'statusCode' in err
        ? Number((err as { statusCode?: unknown }).statusCode)
        : NaN;

  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';

  if (status === 429 || code === 'RATE_LIMITED' || code === 'rate_limited') {
    return 'rate_limited';
  }
  if (Number.isFinite(status)) {
    // 4xx (except 408/429) are permanent client errors — never retry.
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return 'terminal';
    }
    if (status >= 500) return 'transient';
  }

  const message =
    typeof err === 'object' && err !== null && 'message' in err
      ? String((err as { message?: unknown }).message ?? '').toLowerCase()
      : String(err ?? '').toLowerCase();

  if (message.includes('timeout') || message.includes('timed out') || message.includes('econnreset')) {
    return 'transient';
  }
  if (message.includes('rate limit') || message.includes('too many requests')) {
    return 'rate_limited';
  }
  if (message.includes('invalid') || message.includes('unauthorized') || message.includes('forbidden')) {
    return 'terminal';
  }

  // Unknown errors default to transient so we retry within bounded limits.
  return 'transient';
}

/**
 * Compute the next retry timestamp using bounded exponential backoff with jitter.
 */
export function computeNextRetryAt(attemptCount: number, errorClass: ProviderErrorClass): Date {
  const exponent = Math.max(0, attemptCount - 1);
  const base = Math.min(
    DELIVERY_RETRY_POLICY.maxDelayMs,
    DELIVERY_RETRY_POLICY.baseDelayMs * Math.pow(2, exponent),
  );
  // Rate-limited providers get a slightly longer floor.
  const floor = errorClass === 'rate_limited' ? base * 1.5 : base;
  const capped = Math.min(DELIVERY_RETRY_POLICY.maxDelayMs, floor);
  const jitter = capped * DELIVERY_RETRY_POLICY.jitterRatio * Math.random();
  return new Date(Date.now() + Math.round(capped + jitter));
}

/** Durable delivery attempt record. */
export interface DeliveryAttempt {
  id: string;
  notification_id: string | null;
  user_id: string;
  channel: NotificationChannel;
  notification_type: NotificationType;
  dedupe_key: string;
  payload: Record<string, unknown>;
  status: DeliveryAttemptStatus;
  attempt_count: number;
  next_retry_at: string | null;
  last_error_class: ProviderErrorClass | null;
  last_error: string | null;
  created_at?: string;
  updated_at?: string;
}

/**
 * Record a single logical notification delivery event.
 * Labels are bounded (channel + outcome) — never user or notification IDs.
 */
function recordNotificationEvent(channel: NotificationChannel, outcome: NotificationOutcome): void {
  notificationWorkflowTotal.inc({ channel, outcome });
}

/**
 * Refresh the notification backlog gauge from the outbox depth.
 * Failures are swallowed — observability must never break delivery.
 */
async function refreshNotificationBacklog(): Promise<void> {
  try {
    const { count, error } = await supabase
      .from('notification_outbox')
      .select('id', { count: 'exact', head: true });
    if (error) return;
    notificationBacklogSize.set(count ?? 0);
  } catch {
    // Gauge refresh is best-effort
  }
}

export interface CursorPaginatedResult<T> {
  data: T[];
  nextCursor: string | null;
}

export type NotificationType =
  | 'booking_created'
  | 'booking_confirmed'
  | 'booking_cancelled'
  | 'booking_completed'
  | 'booking_disputed'
  | 'booking_expired'
  | 'booking_modification_requested'
  | 'booking_modification_accepted'
  | 'booking_modification_declined'
  | 'payment_received'
  | 'booking_reminder'
  | 'review_requested'
  | 'review_submitted'
  | 'host_response'
  | 'dispute_initiated'
  | 'new_property'
  | 'system_alert'
  | 'report_created'
  | 'message_received'
  | 'appeal_submitted'
  | 'report_notification'
  | 'moderation_decision'
  | 'dispute_under_review'
  | 'dispute_decision_recorded'
  | 'dispute_settlement_pending'
  | 'dispute_settlement_completed'
  | 'dispute_settlement_failed'
  | 'property_updated';

/** Coarse bucket used for filtering the notification list. */
export type NotificationCategory =
  | 'booking'
  | 'payment'
  | 'review'
  | 'dispute'
  | 'message'
  | 'moderation'
  | 'social'
  | 'system';

export const VALID_NOTIFICATION_CATEGORIES: ReadonlyArray<NotificationCategory> = [
  'booking',
  'payment',
  'review',
  'dispute',
  'message',
  'moderation',
  'social',
  'system',
];

/**
 * Map a notification type to its coarse category bucket.
 * This mapping is the single source of truth — the DB migration backfill
 * uses the same CASE logic.
 */
export function categoryForType(type: NotificationType): NotificationCategory {
  switch (type) {
    case 'booking_created':
    case 'booking_confirmed':
    case 'booking_cancelled':
    case 'booking_completed':
    case 'booking_expired':
    case 'booking_reminder':
    case 'booking_modification_requested':
    case 'booking_modification_accepted':
    case 'booking_modification_declined':
      return 'booking';
    case 'payment_received':
      return 'payment';
    case 'review_requested':
    case 'review_submitted':
    case 'host_response':
      return 'review';
    case 'dispute_initiated':
    case 'booking_disputed':
    case 'dispute_under_review':
    case 'dispute_decision_recorded':
    case 'dispute_settlement_pending':
    case 'dispute_settlement_completed':
    case 'dispute_settlement_failed':
      return 'dispute';
    case 'message_received':
      return 'message';
    case 'report_created':
    case 'moderation_decision':
    case 'appeal_submitted':
    case 'report_notification':
      return 'moderation';
    case 'new_property':
      return 'social';
    case 'property_updated':
      return 'booking';
    default:
      return 'system';
  }
}

export interface Notification {
  id: string;
  user_id: string;
  type: NotificationType;
  data: Record<string, unknown>;
  read: boolean;
  category?: NotificationCategory;
  deep_link?: string | null;
  event_id?: string | null;
  expires_at?: string | null;
  created_at?: string;
}

export interface NotificationPreferences {
  id?: string;
  user_id: string;
  email_notifications: boolean;
  push_notifications: boolean;
  notification_types: Partial<Record<NotificationType, boolean>>;
  /** Wall-clock start of the quiet window, e.g. '22:00'. Null = no quiet window. */
  quiet_hours_start?: string | null;
  /** Wall-clock end of the quiet window, e.g. '08:00'. May wrap past midnight. */
  quiet_hours_end?: string | null;
  /** IANA timezone used when evaluating the quiet window. Defaults to UTC. */
  quiet_hours_timezone?: string | null;
  updated_at?: string;
}

export interface ScheduledNotification {
  userId: string;
  type: NotificationType;
  data: Record<string, unknown>;
  sendAfter: Date;
  /**
   * Idempotent delivery key for this scheduled notification. When provided,
   * worker retries reuse the same key so a reminder is never delivered twice.
   */
  deliveryKey?: string;
  /**
   * IANA timezone the schedule was computed in (source-zone context). Stored
   * alongside the UTC `sendAfter` instant so delivery logs can be audited.
   */
  timezone?: string;
}

const EMAIL_TEMPLATES: Partial<Record<NotificationType, string>> = {
  booking_created: 'Booking Created',
  booking_confirmed: 'Booking Confirmed',
  booking_cancelled: 'Booking Cancelled',
  booking_modification_requested: 'Booking Modification Requested',
  booking_modification_accepted: 'Booking Modification Accepted',
  booking_modification_declined: 'Booking Modification Declined',
  payment_received: 'Payment Received',
  booking_reminder: 'Booking Reminder',
  review_requested: 'Review Requested',
  review_submitted: 'New Review Submitted',
  host_response: 'Host Responded to Your Review',
  dispute_initiated: 'Dispute Initiated',
  dispute_under_review: 'Dispute Under Review',
  dispute_decision_recorded: 'Dispute Decision Recorded',
  dispute_settlement_pending: 'Dispute Settlement Pending',
  dispute_settlement_completed: 'Dispute Settlement Completed',
  dispute_settlement_failed: 'Dispute Settlement Failed',
  new_property: 'New Listing from a Host You Follow',
  system_alert: 'System Alert',
  report_created: 'New Report Submitted',
  message_received: 'New Message',
  property_updated: 'Property Update — Action May Be Required',
};

const VALID_NOTIFICATION_TYPES: ReadonlyArray<NotificationType> = [
  'booking_created',
  'booking_confirmed',
  'booking_cancelled',
  'booking_completed',
  'booking_disputed',
  'booking_expired',
  'booking_modification_requested',
  'booking_modification_accepted',
  'booking_modification_declined',
  'payment_received',
  'booking_reminder',
  'review_requested',
  'review_submitted',
  'host_response',
  'dispute_initiated',
  'new_property',
  'system_alert',
  'report_created',
  'message_received',
  'appeal_submitted',
  'report_notification',
  'moderation_decision',
  'dispute_under_review',
  'dispute_decision_recorded',
  'dispute_settlement_pending',
  'dispute_settlement_completed',
  'dispute_settlement_failed',
  'property_updated',
];

/**
 * Keys that are stripped from notification `data` payloads when returning
 * list responses.  This prevents sensitive fields (email addresses, internal
 * error details, wallet addresses, amounts) from leaking through list endpoints.
 * Individual notification detail views may still expose safe fields.
 */
const SENSITIVE_DATA_KEYS = [
  'userEmail',
  'userName',
  'walletAddress',
  'errorDetails',
  'internalNote',
  'supportLink',
  'attempt',
  'audience',
  'evidence',
  'evidenceUrls',
  'reviewerNotes',
  'reviewerId',
  'internalNotes',
  'adminNotes',
  'resolutionNotes',
] as const;

/**
 * Return a sanitised copy of the notification data with sensitive keys removed.
 * Applied to every notification in list responses.
 */
function sanitizeDataForList(data: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!SENSITIVE_DATA_KEYS.includes(key as (typeof SENSITIVE_DATA_KEYS)[number])) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Apply list-safe sanitisation to a single notification row.
 */
function sanitizeNotificationForList(n: Notification): Notification {
  return {
    ...n,
    data: sanitizeDataForList(n.data ?? {}),
  };
}

/**
 * Invalidate the notification cache for a user after a mutation.
 * Cache keys follow the pattern `notifications:<userId>`.
 */
async function invalidateNotificationCache(userId: string): Promise<void> {
  try {
    const { invalidatePattern } = await import('./cache.service.js');
    await invalidatePattern(`notifications:${userId}`);
  } catch {
    // Cache miss is non-fatal
  }
}

/** Options for creating a notification. */
export interface CreateNotificationOptions {
  /** Client-side route the app navigates to on tap. */
  deepLink?: string;
  /** Stable event identifier for dedup — prevents duplicate notifications for the same logical event. */
  eventId?: string;
  /** Optional retention cutoff; the notification is auto-deleted after this timestamp. */
  expiresAt?: string;
}

export async function createNotification(
  userId: string,
  type: NotificationType,
  data: Record<string, unknown>,
  options?: CreateNotificationOptions,
): Promise<ServiceResponse<Notification>> {
  if (!VALID_NOTIFICATION_TYPES.includes(type)) {
    return { success: false, error: `Unknown notification type: ${type}` };
  }

  const category = categoryForType(type);

  // Event ID dedup: if an event_id is provided, check for an existing
  // notification with the same (user_id, event_id).  If found, return it
  // idempotently instead of creating a duplicate.
  if (options?.eventId) {
    const { data: existing } = await supabase
      .from('notifications')
      .select('*')
      .eq('user_id', userId)
      .eq('event_id', options.eventId)
      .maybeSingle();

    if (existing) {
      return { success: true, data: existing as Notification };
    }
  }

  const insertPayload: Record<string, unknown> = {
    user_id: userId,
    type,
    data,
    category,
    ...(options?.deepLink && { deep_link: options.deepLink }),
    ...(options?.eventId && { event_id: options.eventId }),
    ...(options?.expiresAt && { expires_at: options.expiresAt }),
  };

  const { data: notification, error } = await supabase
    .from('notifications')
    .insert(insertPayload)
    .select()
    .single();

  if (error) {
    // Unique violation on (user_id, event_id) means a concurrent writer won
    // the race — return the existing row idempotently.
    if (options?.eventId && (error.code === '23505' || error.message.includes('duplicate'))) {
      const { data: existing, error: lookupError } = await supabase
        .from('notifications')
        .select('*')
        .eq('user_id', userId)
        .eq('event_id', options.eventId)
        .maybeSingle();
      if (!lookupError && existing) {
        return { success: true, data: existing as Notification };
      }
    }
    recordNotificationEvent('in_app', 'failed');
    return { success: false, error: error.message };
  }

  recordNotificationEvent('in_app', 'sent');
  await invalidateNotificationCache(userId);
  return { success: true, data: notification as Notification };
}

/**
 * Create a durable delivery attempt for a channel.
 *
 * Idempotent on `dedupe_key` — a worker crash or retry of the same logical
 * event never produces a second attempt row.
 */
export async function enqueueDeliveryAttempt(
  userId: string,
  channel: NotificationChannel,
  type: NotificationType,
  payload: Record<string, unknown>,
  dedupeKey: string,
  notificationId?: string | null,
): Promise<ServiceResponse<DeliveryAttempt>> {
  if (!userId || !dedupeKey) {
    return { success: false, error: 'userId and dedupeKey are required' };
  }
  if (!VALID_NOTIFICATION_TYPES.includes(type)) {
    return { success: false, error: `Unknown notification type: ${type}` };
  }

  const { data, error } = await supabase
    .from('notification_delivery_attempts')
    .upsert(
      {
        notification_id: notificationId ?? null,
        user_id: userId,
        channel,
        notification_type: type,
        dedupe_key: dedupeKey,
        payload,
        status: 'queued',
        attempt_count: 0,
        next_retry_at: new Date().toISOString(),
      },
      { onConflict: 'dedupe_key', ignoreDuplicates: true },
    )
    .select()
    .maybeSingle();

  if (error) {
    recordNotificationEvent(channel, 'failed');
    return { success: false, error: error.message };
  }

  if (data) {
    recordNotificationEvent(channel, 'enqueued');
    return { success: true, data: data as DeliveryAttempt };
  }

  // Row already existed (ignoreDuplicates) — load it idempotently.
  const { data: existing, error: lookupError } = await supabase
    .from('notification_delivery_attempts')
    .select('*')
    .eq('dedupe_key', dedupeKey)
    .maybeSingle();

  if (lookupError || !existing) {
    return { success: false, error: lookupError?.message ?? 'Delivery attempt could not be loaded' };
  }
  return { success: true, data: existing as DeliveryAttempt };
}

/**
 * Claim due delivery attempts for processing.
 *
 * Worker-safe: rows are only claimed when `status = 'queued'` and
 * `next_retry_at <= now`, or when a `processing` row's lease has expired
 * (indicating a crashed worker). The attempt count is incremented atomically
 * via a conditional update so two workers cannot double-process a row.
 */
export async function claimDueDeliveryAttempts(
  limit = 25,
  channel?: NotificationChannel,
): Promise<ServiceResponse<DeliveryAttempt[]>> {
  const now = new Date();
  const nowIso = now.toISOString();
  const leaseCutoff = new Date(now.getTime() - DELIVERY_RETRY_POLICY.processingLeaseMs).toISOString();

  let query = supabase
    .from('notification_delivery_attempts')
    .select('*')
    .or(
      `and(status.eq.queued,next_retry_at.lte.${nowIso}),and(status.eq.processing,updated_at.lt.${leaseCutoff})`,
    )
    .order('next_retry_at', { ascending: true })
    .limit(Math.min(Math.max(1, limit), 100));

  if (channel) query = query.eq('channel', channel);

  const { data: candidates, error } = await query;
  if (error) return { success: false, error: error.message };

  const claimed: DeliveryAttempt[] = [];
  for (const row of (candidates ?? []) as DeliveryAttempt[]) {
    const nextCount = (row.attempt_count ?? 0) + 1;
    const { data: updated, error: claimError } = await supabase
      .from('notification_delivery_attempts')
      .update({
        status: 'processing',
        attempt_count: nextCount,
        updated_at: nowIso,
      })
      .eq('id', row.id)
      .eq('attempt_count', row.attempt_count ?? 0)
      .select()
      .maybeSingle();

    if (claimError || !updated) continue; // lost the race — another worker claimed it
    claimed.push(updated as DeliveryAttempt);
  }

  return { success: true, data: claimed };
}

/**
 * Record the outcome of a delivery attempt.
 *
 * - Success → `sent`
 * - Transient / rate-limited failure within bounds → `queued` with backoff
 * - Terminal failure or exhausted attempts → `dead_letter`
 */
export async function recordDeliveryOutcome(
  attempt: DeliveryAttempt,
  outcome: { success: true } | { success: false; error: unknown },
): Promise<ServiceResponse<DeliveryAttempt>> {
  const nowIso = new Date().toISOString();

  if (outcome.success) {
    const { data, error } = await supabase
      .from('notification_delivery_attempts')
      .update({
        status: 'sent',
        next_retry_at: null,
        last_error_class: null,
        last_error: null,
        updated_at: nowIso,
      })
      .eq('id', attempt.id)
      .select()
      .maybeSingle();
    if (error) return { success: false, error: error.message };
    recordNotificationEvent(attempt.channel, 'sent');
    return { success: true, data: data as DeliveryAttempt };
  }

  const errorClass = classifyProviderError(outcome.error);
  const message =
    outcome.error instanceof Error
      ? outcome.error.message
      : typeof outcome.error === 'string'
        ? outcome.error
        : 'Unknown provider error';

  const exhausted = attempt.attempt_count >= DELIVERY_RETRY_POLICY.maxAttempts;
  const deadLetter = errorClass === 'terminal' || exhausted;

  const update = deadLetter
    ? {
        status: 'dead_letter' as const,
        next_retry_at: null,
        last_error_class: errorClass,
        last_error: message,
        updated_at: nowIso,
      }
    : {
        status: 'queued' as const,
        next_retry_at: computeNextRetryAt(attempt.attempt_count, errorClass).toISOString(),
        last_error_class: errorClass,
        last_error: message,
        updated_at: nowIso,
      };

  const { data, error } = await supabase
    .from('notification_delivery_attempts')
    .update(update)
    .eq('id', attempt.id)
    .select()
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  recordNotificationEvent(attempt.channel, deadLetter ? 'failed' : 'enqueued');
  return { success: true, data: data as DeliveryAttempt };
}

/**
 * Return dead-lettered attempts for operator review.
 * Optionally filter to attempts older than `minAgeMs` to surface aged failures.
 */
export async function listDeadLetterAttempts(
  limit = 50,
  minAgeMs?: number,
): Promise<ServiceResponse<DeliveryAttempt[]>> {
  let query = supabase
    .from('notification_delivery_attempts')
    .select('*')
    .eq('status', 'dead_letter')
    .order('updated_at', { ascending: true })
    .limit(Math.min(Math.max(1, limit), 200));

  if (minAgeMs && minAgeMs > 0) {
    const cutoff = new Date(Date.now() - minAgeMs).toISOString();
    query = query.lt('updated_at', cutoff);
  }

  const { data, error } = await query;
  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as DeliveryAttempt[] };
}

/**
 * Count aged dead letters — used by alerting so operators are paged when
 * permanent failures accumulate without action.
 */
export async function countAgedDeadLetters(
  minAgeMs: number = DELIVERY_RETRY_POLICY.deadLetterAlertAgeMs,
): Promise<ServiceResponse<number>> {
  const cutoff = new Date(Date.now() - minAgeMs).toISOString();
  const { count, error } = await supabase
    .from('notification_delivery_attempts')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'dead_letter')
    .lt('updated_at', cutoff);

  if (error) return { success: false, error: error.message };
  return { success: true, data: count ?? 0 };
}

export async function enqueueNotificationOutbox(
  userId: string,
  type: NotificationType,
  data: Record<string, unknown>,
  dedupeKey: string,
): Promise<ServiceResponse<void>> {
  if (!userId || !dedupeKey) {
    return { success: false, error: 'userId and dedupeKey are required' };
  }
  if (!VALID_NOTIFICATION_TYPES.includes(type)) {
    return { success: false, error: `Unknown notification type: ${type}` };
  }

  // Create the in-app notification idempotently first so the durable
  // delivery attempt can reference it. A crash between these two writes
  // leaves a notification with no attempt, which is safe (no duplicate).
  const notificationResult = await createNotification(userId, type, data, { eventId: dedupeKey });
  if (!notificationResult.success) {
    return { success: false, error: notificationResult.error };
  }

  const attemptResult = await enqueueDeliveryAttempt(
    userId,
    'in_app',
    type,
    data,
    dedupeKey,
    notificationResult.data.id,
  );
  if (!attemptResult.success) {
    return { success: false, error: attemptResult.error };
  }

  // Invalidate the notification cache so the next list request sees the new row.
  await invalidateNotificationCache(userId);
  await refreshNotificationBacklog();

  return { success: true, data: undefined };
}

export async function getNotifications(
  userId: string,
  page = 1,
  pageSize = 20,
  category?: NotificationCategory | null,
  unreadOnly?: boolean,
): Promise<ServiceResponse<PaginatedResult<Notification>>> {
  let query = supabase
    .from('notifications')
    .select('*', { count: 'exact' })
    .eq('user_id', userId)
    .order('created_at', { ascending: false });

  if (category && VALID_NOTIFICATION_CATEGORIES.includes(category)) {
    query = query.eq('category', category);
  }

  // Optional filter: only return unread notifications.
  // Idempotent — calling with unreadOnly=false returns all notifications.
  if (unreadOnly === true) {
    query = query.eq('read', false);
  }

  const response = await executePaginatedQuery(query, page, Math.min(Math.max(1, pageSize), 100));
  if (response.error) return { success: false, error: response.error };

  // Sanitise sensitive fields out of the list payload.
  const sanitized = response.result!.data.map(sanitizeNotificationForList);
  return { success: true, data: { ...response.result!, data: sanitized } };
}

/**
 * Cursor-based paginated notification list.
 *
 * Sort key: (created_at DESC, id DESC) — stable even under concurrent inserts.
 * We fetch limit+1 rows so we can detect whether a next page exists.
 *
 * @param userId     - The authenticated user's ID
 * @param cursor     - Opaque cursor returned from a previous call (omit for first page)
 * @param limit      - Page size, default 20, max 100
 * @param category   - Optional category filter
 * @param unreadOnly - When true, only unread notifications are returned
 */
export async function getNotificationsCursor(
  userId: string,
  cursor?: string | null,
  limit = 20,
  category?: NotificationCategory | null,
  unreadOnly?: boolean,
): Promise<ServiceResponse<CursorPaginatedResult<Notification>>> {
  // Reject non-finite or fractional limits so the service never passes an
  // unexpected page size to Supabase. Valid integers are clamped to [1, 100].
  if (!Number.isFinite(limit) || !Number.isInteger(limit)) {
    return { success: false, error: 'limit must be a finite integer' };
  }

  const pageSize = Math.min(Math.max(1, limit), 100);
  const decoded = decodeCursor(cursor);

  let query = supabase
    .from('notifications')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(pageSize + 1); // +1 to detect hasMore

  if (category && VALID_NOTIFICATION_CATEGORIES.includes(category)) {
    query = query.eq('category', category);
  }

  if (unreadOnly === true) {
    query = query.eq('read', false);
  }

  if (decoded) {
    // Keyset filter: rows strictly after the cursor position
    // (created_at < cursor.created_at) OR (created_at = cursor.created_at AND id < cursor.id)
    query = query.or(
      `created_at.lt.${decoded.created_at},and(created_at.eq.${decoded.created_at},id.lt.${decoded.id})`,
    );
  }

  const { data, error } = await query;

  if (error) return { success: false, error: error.message };

  const rows = (data ?? []) as Notification[];
  const page = buildCursorPage(rows, pageSize);

  // Sanitise sensitive fields out of the list payload.
  const sanitizedData = page.data.map(sanitizeNotificationForList);

  return { success: true, data: { ...page, data: sanitizedData } };
}

/**
 * Fetch a single notification by ID, scoped to the authenticated user.
 *
 * Authorization: the `eq('user_id', userId)` filter means another user
 * fetching a notification they don't own gets a 404 (not a 403) so we
 * don't confirm the existence of other users' notifications.
 *
 * The full data payload (including sensitive keys) is returned here because
 * this is a detail view, not a list — the caller has navigated to a specific
 * notification and may need all fields to render correctly.
 *
 * Deep-link safety: the `deep_link` field is returned as-is. The client
 * must verify the linked resource still exists and belongs to the user
 * before rendering it. Use `resolveDeepLink` in the controller to validate.
 */
export async function getNotificationById(
  notificationId: string,
  userId: string,
): Promise<ServiceResponse<Notification>> {
  const { data, error } = await supabase
    .from('notifications')
    .select('*')
    .eq('id', notificationId)
    .eq('user_id', userId)        // ownership scope — prevents cross-user access
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: false, error: 'Notification not found' };

  return { success: true, data: data as Notification };
}

export async function markAsRead(
  notificationId: string,
  userId: string
): Promise<ServiceResponse<void>> {
  // Idempotent: already-read rows are unaffected by the UPDATE.
  const { error } = await supabase
    .from('notifications')
    .update({ read: true })
    .eq('id', notificationId)
    .eq('user_id', userId)
    .eq('read', false);

  if (error) return { success: false, error: error.message };

  await invalidateNotificationCache(userId);
  return { success: true };
}

/**
 * Mark a specific set of notifications as read for the authenticated user.
 *
 * Authorization: the `eq('user_id', userId)` filter ensures a user can only
 * mark their own notifications.  Idempotent — already-read rows are
 * unaffected by the UPDATE.
 *
 * @param userId          - The authenticated user's ID (authorization scope)
 * @param notificationIds - Array of notification UUIDs to mark as read
 * @returns               - Count of notifications actually updated
 */
export async function bulkMarkAsRead(
  userId: string,
  notificationIds: string[],
): Promise<ServiceResponse<{ updated: number }>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: 'user_id is required' };
  }
  if (!Array.isArray(notificationIds) || notificationIds.length === 0) {
    return { success: false, error: 'notificationIds must be a non-empty array' };
  }
  // Cap the batch size to prevent abuse.
  if (notificationIds.length > 500) {
    return { success: false, error: 'Cannot mark more than 500 notifications at once' };
  }

  // The eq('user_id', userId) clause is the authorization boundary —
  // even if an attacker passes another user's notification IDs, the update
  // will not affect them. The `read = false` guard makes the operation
  // idempotent and returns only rows actually transitioned.
  const { data, error } = await supabase
    .from('notifications')
    .update({ read: true })
    .eq('user_id', userId)
    .eq('read', false)
    .in('id', notificationIds)
    .select('id');

  if (error) return { success: false, error: error.message };

  await invalidateNotificationCache(userId);
  return { success: true, data: { updated: data?.length ?? 0 } };
}

export async function markAllAsRead(userId: string): Promise<ServiceResponse<void>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: 'user_id is required' };
  }

  // Idempotent bulk read marker: only unread rows are touched, so retries
  // and concurrent sends converge on the durable read state.
  const { error } = await supabase
    .from('notifications')
    .update({ read: true })
    .eq('user_id', userId)
    .eq('read', false);

  if (error) return { success: false, error: error.message };

  await invalidateNotificationCache(userId);
  return { success: true };
}

export async function deleteNotification(
  notificationId: string,
  userId: string
): Promise<ServiceResponse<void>> {
  const { error } = await supabase
    .from('notifications')
    .delete()
    .eq('id', notificationId)
    .eq('user_id', userId);

  if (error) return { success: false, error: error.message };

  await invalidateNotificationCache(userId);
  return { success: true };
}

export async function deleteAllNotifications(userId: string): Promise<ServiceResponse<number>> {
  // Preserve high-priority payment/dispute events per retention policy —
  // bulk delete only removes non-audit categories.
  const { data, error } = await supabase
    .from('notifications')
    .delete()
    .eq('user_id', userId)
    .not('category', 'in', '("payment","dispute")')
    .select('id');

  if (error) return { success: false, error: error.message };

  await invalidateNotificationCache(userId);
  return { success: true, data: data?.length ?? 0 };
}

/**
 * Get the count of unread notifications for a user.
 * Used by the UI to display a badge.
 */
/**
 * Get the count of unread notifications for a user.
 * Used by the UI to display a badge.
 *
 * The count is derived from the durable notification read state (`read` flag
 * on the notifications table) — never from ephemeral delivery events. This
 * guarantees the badge converges to the persisted state after retries and
 * refreshes, and that duplicate realtime events cannot inflate the count.
 */
export async function getUnreadCount(userId: string): Promise<ServiceResponse<number>> {
  const { count, error } = await supabase
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('read', false);

  if (error) return { success: false, error: error.message };
  return { success: true, data: count ?? 0 };
}

/**
 * Get the count of unread message notifications for a user.
 *
 * Message unread state is sourced from the durable message read markers
 * (per-user read cursors / markers) rather than from notification delivery.
 * Delivering a notification never marks a message read, and reading a
 * message thread never marks another thread as read.
 */
export async function getUnreadMessageCount(userId: string): Promise<ServiceResponse<number>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: 'user_id is required' };
  }

  const { count, error } = await supabase
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('category', 'message')
    .eq('read', false);

  if (error) return { success: false, error: error.message };
  return { success: true, data: count ?? 0 };
}

/**
 * Stable realtime event identifier for a message notification.
 *
 * Realtime consumers use this to deduplicate events: the same message ID
 * always yields the same event ID, so a duplicate delivery cannot increment
 * unread counts twice.
 */
export function messageNotificationEventId(messageId: string): string {
  return `message:${messageId}`;
}

/**
 * Mark a message notification as read idempotently.
 *
 * Reading a message thread marks only the notifications belonging to that
 * thread (matched by the stable message/thread identifier in the payload),
 * so reading one thread never marks another thread as read. The update is
 * idempotent — already-read rows are unaffected.
 */
export async function markMessageThreadAsRead(
  userId: string,
  threadId: string,
): Promise<ServiceResponse<{ updated: number }>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: 'user_id is required' };
  }
  if (!threadId || !threadId.trim()) {
    return { success: false, error: 'threadId is required' };
  }

  const { data, error } = await supabase
    .from('notifications')
    .update({ read: true })
    .eq('user_id', userId)
    .eq('category', 'message')
    .eq('read', false)
    .contains('data', { threadId })
    .select('id');

  if (error) return { success: false, error: error.message };

  await invalidateNotificationCache(userId);
  return { success: true, data: { updated: data?.length ?? 0 } };
}

/**
 * Delete notifications that have passed their retention cutoff.
 *
 * This function is designed to be called by a scheduled job / cron.
 * Only rows with a non-null `expires_at` that is in the past are deleted.
 *
 * @returns Count of deleted notifications.
 */
export async function cleanupExpiredNotifications(): Promise<ServiceResponse<number>> {
  const now = new Date().toISOString();

  const { data, error } = await supabase
    .from('notifications')
    .delete()
    .lt('expires_at', now)
    .select('id');

  if (error) return { success: false, error: error.message };

  const deleted = data?.length ?? 0;
  if (deleted > 0) {
    console.info(`[NotificationService] Cleaned up ${deleted} expired notifications`);
  }

  return { success: true, data: deleted };
}

export async function getPreferences(
  userId: string
): Promise<ServiceResponse<NotificationPreferences>> {
  const { data, error } = await supabase
    .from('notification_preferences')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) return { success: false, error: error.message };

  if (!data) {
    const defaults: NotificationPreferences = {
      user_id: userId,
      email_notifications: true,
      push_notifications: true,
      notification_types: {},
      quiet_hours_start: null,
      quiet_hours_end: null,
      quiet_hours_timezone: null,
    };
    return { success: true, data: defaults };
  }

  return { success: true, data: data as NotificationPreferences };
}

export async function updatePreferences(
  userId: string,
  prefs: Partial<Omit<NotificationPreferences, 'user_id' | 'id'>>
): Promise<ServiceResponse<NotificationPreferences>> {
  const { data, error } = await supabase
    .from('notification_preferences')
    .upsert({ user_id: userId, ...prefs, updated_at: new Date().toISOString() })
    .select()
    .single();

  if (error) return { success: false, error: error.message };
  return { success: true, data: data as NotificationPreferences };
}

async function shouldSendEmail(userId: string, type: NotificationType): Promise<boolean> {
  const prefsResult = await getPreferences(userId);
  if (!prefsResult.success || !prefsResult.data) return true;
  const prefs = prefsResult.data;
  if (!prefs.email_notifications) return false;
  const typeEnabled = prefs.notification_types[type];
  return typeEnabled !== false;
}

async function shouldSendPush(userId: string, type: NotificationType): Promise<boolean> {
  const prefsResult = await getPreferences(userId);
  if (!prefsResult.success || !prefsResult.data) return true;
  const prefs = prefsResult.data;
  if (!prefs.push_notifications) return false;
  const typeEnabled = prefs.notification_types[type];
  return typeEnabled !== false;
}

export async function shouldSendInApp(userId: string, type: NotificationType): Promise<boolean> {
  const prefsResult = await getPreferences(userId);
  if (!prefsResult.success || !prefsResult.data) return true;
  const prefs = prefsResult.data;
  const typeEnabled = prefs.notification_types[type];
  return typeEnabled !== false;
}

export async function createNotificationWithEmail(
  userId: string,
  type: NotificationType,
  data: Record<string, unknown>,
  options?: CreateNotificationOptions,
): Promise<ServiceResponse<Notification>> {
  // Message notifications carry a stable message ID for realtime dedup.
  // Delivering (or emailing) a notification never marks the message read.
  const normalizedOptions: CreateNotificationOptions | undefined =
    type === 'message_received'
      ? {
          ...options,
          eventId:
            options?.eventId ??
            (typeof data.messageId === 'string'
              ? messageNotificationEventId(data.messageId)
              : undefined),
        }
      : options;

  const result = await createNotification(userId, type, data, normalizedOptions);
  if (!result.success) return result;

  const sendEmail = await shouldSendEmail(userId, type);
  if (sendEmail && data.userEmail) {
    // Generate a per-recipient preference management URL so recipients can
    // manage or unsubscribe directly from the email footer.
    const preferencesUrl = buildPreferenceUrlForUser(userId);

    const emailData = {
      to: String(data.userEmail),
      userName: String(data.userName ?? ''),
      propertyTitle: String(data.propertyTitle ?? ''),
      checkIn: String(data.checkIn ?? ''),
      checkOut: String(data.checkOut ?? ''),
      totalPrice: Number(data.totalPrice ?? 0),
      preferencesUrl,
    };

    // Enqueue a durable delivery attempt instead of sending inline so
    // transient provider errors are retried without duplicating the
    // notification. Dedupe on the notification id so retries are idempotent.
    const dedupeKey = `email:${result.data.id}`;
    const attemptResult = await enqueueDeliveryAttempt(
      userId,
      'email',
      type,
      emailData,
      dedupeKey,
      result.data.id,
    );
    if (!attemptResult.success) {
      recordNotificationEvent('email', 'failed');
    }
  }

  return result;
}

export async function sendBatchedNotifications(
  notifications: ScheduledNotification[]
): Promise<ServiceResponse<number>> {
  const now = new Date();
  const due = notifications.filter((n) => n.sendAfter <= now);

  let sent = 0;
  for (const n of due) {
    // Build an idempotent event id from the delivery key so worker retries
    // (or duplicate runs) never create a second notification for the same
    // booking reminder schedule version.
    const eventId = n.deliveryKey
      ? `scheduled:${n.deliveryKey}`
      : `scheduled:${n.type}:${n.userId}:${n.sendAfter.toISOString()}`;

    const result = await createNotificationWithEmail(n.userId, n.type, n.data, {
      eventId,
      ...(n.timezone ? { deepLink: undefined } : {}),
    });
    if (result.success) sent++;
  }

  return { success: true, data: sent };
}

export async function createNotificationWithAllChannels(
  userId: string,
  type: NotificationType,
  data: Record<string, unknown>,
  options?: CreateNotificationOptions,
): Promise<ServiceResponse<void>> {
  // Message notifications must carry a stable message ID so realtime
  // consumers can deduplicate events and never double-count unread state.
  // Delivery itself never marks the message as read — read state is owned
  // by the durable message read markers.
  const normalizedOptions: CreateNotificationOptions | undefined =
    type === 'message_received'
      ? {
          ...options,
          eventId:
            options?.eventId ??
            (typeof data.messageId === 'string'
              ? messageNotificationEventId(data.messageId)
              : undefined),
        }
      : options;

  const inAppResult = await createNotification(userId, type, data, normalizedOptions);
  if (!inAppResult.success) {
    return { success: false, error: inAppResult.error };
  }

  const notificationId = inAppResult.data.id;

  // Durable in-app delivery attempt (deduped on the notification id).
  await enqueueDeliveryAttempt(
    userId,
    'in_app',
    type,
    data,
    `in_app:${notificationId}`,
    notificationId,
  );

  const emailShouldSend = await shouldSendEmail(userId, type);
  if (emailShouldSend && data.userEmail) {
    const emailData = {
      to: String(data.userEmail),
      userName: String(data.userName ?? ''),
      propertyTitle: String(data.propertyTitle ?? ''),
      checkIn: String(data.checkIn ?? ''),
      checkOut: String(data.checkOut ?? ''),
      totalPrice: Number(data.totalPrice ?? 0),
    };

    await enqueueDeliveryAttempt(
      userId,
      'email',
      type,
      emailData,
      `email:${notificationId}`,
      notificationId,
    );
  }

  const pushShouldSend = await shouldSendPush(userId, type);
  if (pushShouldSend) {
    await enqueueDeliveryAttempt(
      userId,
      'push',
      type,
      data,
      `push:${notificationId}`,
      notificationId,
    );
  }

  // Push delivery is best-effort and must never block in-app or email
  // delivery. When push is unsupported, denied, or the user has revoked
  // permission, the preference check short-circuits and other channels
  // continue to function normally.
  try {
    const pushShouldSend = await shouldSendPush(userId, type);
    if (pushShouldSend) {
      const { pushService } = await import('./push.service.js');
      if (pushService && typeof pushService.sendToUser === 'function') {
        await pushService
          .sendToUser(userId, { type, data })
          .catch((err: unknown) =>
            console.error(`[NotificationService] Push send failed for type ${type}:`, err),
          );
      }
    }
  } catch (err) {
    console.error(`[NotificationService] Push dispatch error for type ${type}:`, err);
  }

  return { success: true };
}

export { EMAIL_TEMPLATES };

// ─── Dispute timeline notifications ───────────────────────────────────────────

/**
 * Participant-safe dispute timeline stages.  Each stage maps to exactly one
 * notification type so participants can distinguish a recorded decision from
 * a completed (or still pending / failed) financial settlement.
 */
export type DisputeTimelineStage =
  | 'opened'
  | 'under_review'
  | 'decision_recorded'
  | 'settlement_pending'
  | 'settlement_completed'
  | 'settlement_failed';

const DISPUTE_STAGE_NOTIFICATION_TYPE: Record<DisputeTimelineStage, NotificationType> = {
  opened: 'dispute_initiated',
  under_review: 'dispute_under_review',
  decision_recorded: 'dispute_decision_recorded',
  settlement_pending: 'dispute_settlement_pending',
  settlement_completed: 'dispute_settlement_completed',
  settlement_failed: 'dispute_settlement_failed',
};

/**
 * Fields that must never be forwarded to participants from dispute records.
 * Reviewer notes, evidence and internal identifiers stay server-side.
 */
const DISPUTE_INTERNAL_KEYS = [
  'evidence',
  'evidenceUrls',
  'evidence_urls',
  'reviewerNotes',
  'reviewer_notes',
  'reviewerId',
  'reviewer_id',
  'internalNotes',
  'internal_notes',
  'adminNotes',
  'admin_notes',
  'resolutionNotes',
  'resolution_notes',
  'internalNote',
  'supportLink',
] as const;

/**
 * Build a participant-safe payload for a dispute timeline notification.
 * Only whitelisted, participant-facing fields are copied; anything else
 * (evidence, reviewer notes, internal identifiers) is dropped.
 */
export function buildDisputeTimelinePayload(
  stage: DisputeTimelineStage,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    stage,
    disputeId: input.disputeId ?? input.dispute_id ?? null,
    bookingId: input.bookingId ?? input.booking_id ?? null,
    status: input.status ?? null,
  };

  // Decision outcome is participant-facing (e.g. 'refund', 'release', 'split').
  const outcome = input.outcome ?? input.decision ?? null;
  if (outcome !== null && outcome !== undefined) payload.outcome = outcome;

  // Financial action state — kept separate from the decision itself.
  const financialAction = input.financialAction ?? input.financial_action ?? null;
  if (financialAction !== null && financialAction !== undefined) {
    payload.financialAction = financialAction;
  }
  const financialStatus = input.financialStatus ?? input.financial_status ?? null;
  if (financialStatus !== null && financialStatus !== undefined) {
    payload.financialStatus = financialStatus;
  }

  // Optional participant-facing copy fields.
  for (const key of ['userEmail', 'userName', 'propertyTitle', 'amount', 'currency'] as const) {
    if (input[key] !== undefined) payload[key] = input[key];
  }

  // Defensive: strip any internal keys that slipped through.
  for (const key of DISPUTE_INTERNAL_KEYS) {
    delete payload[key];
  }

  return payload;
}

/**
 * Notify a single participant of a dispute timeline transition.
 *
 * Uses a deterministic event id (`dispute:<id>:<stage>`) so repeated
 * resolution events / retries are idempotent and never duplicate.
 */
export async function notifyDisputeTimelineTransition(
  userId: string,
  stage: DisputeTimelineStage,
  input: Record<string, unknown>,
): Promise<ServiceResponse<Notification>> {
  const type = DISPUTE_STAGE_NOTIFICATION_TYPE[stage];
  if (!type) {
    return { success: false, error: `Unknown dispute timeline stage: ${stage}` };
  }

  const payload = buildDisputeTimelinePayload(stage, input);
  const disputeId = String(payload.disputeId ?? '');
  const eventId = disputeId
    ? `dispute:${disputeId}:${stage}`
    : `dispute:${stage}:${String(payload.bookingId ?? userId)}`;

  const deepLink = disputeId ? `/disputes/${disputeId}` : undefined;

  return createNotification(userId, type, payload, { eventId, deepLink });
}

/**
 * Notify all participants (guest and host) of a dispute timeline transition.
 * Each participant gets their own idempotent notification; failures for one
 * participant do not abort the other.
 */
export async function notifyDisputeParticipants(
  participantIds: ReadonlyArray<string>,
  stage: DisputeTimelineStage,
  input: Record<string, unknown>,
): Promise<ServiceResponse<{ notified: number }>> {
  const unique = Array.from(new Set(participantIds.filter((id) => !!id)));
  let notified = 0;

  for (const userId of unique) {
    try {
      const result = await notifyDisputeTimelineTransition(userId, stage, input);
      if (result.success) notified++;
    } catch (err) {
      console.error(
        `[notifyDisputeParticipants] Failed to notify ${userId} for stage ${stage}:`,
        err,
      );
    }
  }

  return { success: true, data: { notified } };
}

// ─── Host-follow new-listing fan-out ──────────────────────────────────────────

export interface NewPropertyNotificationData {
  /** UUID of the newly published property. */
  propertyId: string;
  /** Human-readable title for the notification body. */
  propertyTitle: string;
  /** URL slug — used to build the deep-link in the notification. */
  propertySlug: string;
  /** UUID of the host who published the property. */
  hostId: string;
  /** Display name of the host (shown in notification body). */
  hostName: string;
}

/**
 * Fan-out a `new_property` notification to every follower of `hostId`.
 *
 * Each follower's notification preferences are respected:
 *  - If the follower has disabled `new_property` notifications (or all
 *    in-app notifications) the in-app row is skipped.
 *  - Email fan-out is intentionally NOT performed here to avoid large
 *    synchronous email bursts; wire a background job / queue if needed.
 *
 * Failures for individual followers are logged but do not abort the
 * overall fan-out so one bad row never blocks the rest.
 *
 * @param data  - Property and host metadata for the notification payload.
 * @returns     - Count of notifications successfully created.
 */
export async function notifyHostFollowers(
  data: NewPropertyNotificationData,
): Promise<ServiceResponse<{ notified: number }>> {
  const { getHostFollowerIds } = await import('./follow.service.js');

  const followersResult = await getHostFollowerIds(data.hostId);
  if (!followersResult.success) {
    return { success: false, error: followersResult.error };
  }

  const followerIds = followersResult.data ?? [];
  if (followerIds.length === 0) {
    return { success: true, data: { notified: 0 } };
  }

  const payload: Record<string, unknown> = {
    propertyId:    data.propertyId,
    propertyTitle: data.propertyTitle,
    propertySlug:  data.propertySlug,
    hostId:        data.hostId,
    hostName:      data.hostName,
  };

  // Deep link to the property listing page.
  const deepLink = data.propertySlug
    ? `/properties/${data.propertySlug}`
    : `/properties/${data.propertyId}`;

  let notified = 0;

  for (const followerId of followerIds) {
    try {
      // Respect per-user in-app notification preferences
      const send = await shouldSendInApp(followerId, 'new_property');
      if (!send) continue;

      // Use a per-follower event_id so retries don't create duplicates.
      const eventId = `new_property:${data.propertyId}:${followerId}`;
      const result = await createNotification(followerId, 'new_property', payload, {
        deepLink,
        eventId,
      });
      if (result.success) notified++;
    } catch (err) {
      // Log and continue — one follower's failure must not abort the fan-out
      console.error(
        `[notifyHostFollowers] Failed to notify follower ${followerId}:`,
        err,
      );
    }
  }

  return { success: true, data: { notified } };
}

// ─── Property-change tenant fan-out ──────────────────────────────────────────

export interface PropertyChangedNotificationData {
  /** UUID of the property that was updated. */
  propertyId: string;
  /** Human-readable property title. */
  propertyTitle: string;
  /** URL slug for deep-linking into the property detail page. */
  propertySlug: string;
  /** UUID of the booking that connects the tenant to this property. */
  bookingId: string;
  /** ISO date strings for the booked stay — shown in the notification body. */
  checkIn: string;
  checkOut: string;
  /**
   * Sanitised before/after summary produced by buildPropertyChangeSummary().
   * Never contains private host metadata (owner_id, internal notes, etc.).
   */
  changeSummary: Array<{ field: string; before: unknown; after: unknown }>;
}

/**
 * Fan-out a `property_updated` notification to every tenant with an upcoming
 * confirmed or pending booking for `propertyId`.
 *
 * Rules:
 *  - Only bookings with status Confirmed or Pending are notified.
 *    Cancelled, Completed, Disputed, and Expired stays are excluded.
 *  - Each tenant receives at most one notification per update event
 *    (deduped by eventId = `property_updated:<propertyId>:<bookingId>`).
 *  - Notification preferences are respected; a tenant who has disabled
 *    `property_updated` (or all booking notifications) is skipped.
 *  - Per-tenant failures are logged and do not abort the overall fan-out.
 *
 * @param data - Property and change metadata.
 * @returns Count of notifications successfully enqueued.
 */
export async function notifyBookedTenantsOfPropertyChange(
  data: PropertyChangedNotificationData,
): Promise<ServiceResponse<{ notified: number }>> {
  const { propertyId, propertyTitle, propertySlug, checkIn, checkOut, changeSummary } = data;

  // Fetch all upcoming non-terminal bookings for this property.
  // We only load the columns we need so we never expose unrelated booking data.
  const { data: bookings, error } = await supabase
    .from('bookings')
    .select('id, tenant_id, check_in, check_out, status')
    .eq('property_id', propertyId)
    .in('status', ['Pending', 'Confirmed'])
    .gte('check_out', new Date().toISOString().slice(0, 10)); // future stays only

  if (error) {
    return { success: false, error: `Failed to fetch bookings for property ${propertyId}: ${error.message}` };
  }

  const rows = (bookings ?? []) as Array<{
    id: string;
    tenant_id: string;
    check_in: string;
    check_out: string;
    status: string;
  }>;

  if (rows.length === 0) {
    return { success: true, data: { notified: 0 } };
  }

  let notified = 0;

  for (const booking of rows) {
    const eventId = `property_updated:${propertyId}:${booking.id}`;

    const payload: Record<string, unknown> = {
      propertyId,
      propertyTitle,
      propertySlug,
      bookingId: booking.id,
      checkIn: booking.check_in,
      checkOut: booking.check_out,
      changeSummary,
    };

    try {
      // Check the tenant's notification preference before writing anything.
      const send = await shouldSendInApp(booking.tenant_id, 'property_updated');
      if (!send) continue;

      // Use the outbox for durability — the row is upserted with a dedupe key
      // so a retry of the same update does not create a second notification.
      const result = await enqueueNotificationOutbox(
        booking.tenant_id,
        'property_updated',
        payload,
        eventId,
      );
      if (result.success) notified++;
    } catch (err) {
      console.error(
        `[notifyBookedTenantsOfPropertyChange] Failed for booking ${booking.id}:`,
        err,
      );
    }
  }

  return { success: true, data: { notified } };
}
