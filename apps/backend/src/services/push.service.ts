/**
 * Push notification service — stores browser push subscriptions and delivers
 * Web Push messages. Set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT
 * in .env to enable delivery. Falls back to a no-op when keys are not configured.
 */
import { createHmac, createSign, randomBytes } from 'node:crypto';
import { supabase } from '../config/supabase.js';
import type { ServiceResponse } from './index.js';
import type { NotificationType } from './notification.service.js';
import {
  classifyProviderError,
  createDeliveryAttempt,
  markDeliveryAttemptFailed,
  markDeliveryAttemptSucceeded,
  scheduleDeliveryRetry,
  deadLetterDeliveryAttempt,
  type DeliveryClassification,
} from './delivery-attempt.service.js';

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface PushSubscription {
  endpoint: string;
  keys: PushSubscriptionKeys;
}

export interface StoredPushSubscription {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at?: string;
}

export interface PushPayload {
  title: string;
  body: string;
  icon?: string;
  url?: string;
  data?: Record<string, unknown>;
}

const VAPID_TOKEN_EXPIRATION_HOURS = 12;

/**
 * HTTP status codes returned by push providers that mean the subscription is
 * permanently invalid and must never be retried. 404/410 are the canonical
 * "gone" responses; 400/401/403 indicate malformed or rejected credentials.
 */
const TERMINAL_PUSH_STATUSES = new Set([400, 401, 403, 404, 410]);

export function isTerminalPushStatus(status: number): boolean {
  return TERMINAL_PUSH_STATUSES.has(status);
}

/**
 * Redact a push endpoint so it can be safely written to logs. Endpoints embed
 * a provider-issued capability token in the path, so only the origin is kept.
 */
export function redactPushEndpoint(endpoint: string): string {
  try {
    return `${new URL(endpoint).origin}/…`;
  } catch {
    return '[invalid-endpoint]';
  }
}

export async function savePushSubscription(
  userId: string,
  subscription: PushSubscription
): Promise<ServiceResponse<StoredPushSubscription>> {
  const endpoint = subscription.endpoint.trim();

  // A browser push endpoint can only ever belong to one account at a time.
  // If this endpoint is currently owned by a different user (e.g. a previous
  // login on this device/browser that never explicitly unsubscribed), drop
  // that stale ownership first so the old account stops receiving pushes to
  // this device as soon as a new account registers it.
  const { error: reassignError } = await supabase
    .from('push_subscriptions')
    .delete()
    .eq('endpoint', endpoint)
    .neq('user_id', userId);

  if (reassignError) return { success: false, error: reassignError.message };

  // Only persist the fields required to send a push — never store anything
  // beyond endpoint + keys. Upserting on the endpoint makes duplicate
  // registration (e.g. repeated enable clicks or browser renewal) idempotent:
  // the existing row is refreshed in place rather than duplicated.
  const { data, error } = await supabase
    .from('push_subscriptions')
    .upsert(
      {
        user_id: userId,
        endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
      },
      { onConflict: 'endpoint' }
    )
    .select()
    .single();

  if (error) return { success: false, error: error.message };
  return { success: true, data: data as StoredPushSubscription };
}

/**
 * Renew/refresh an existing subscription's keys. Browsers may rotate the
 * p256dh/auth keys for the same endpoint; this updates them in place while
 * preserving ownership. Returns the refreshed row, or a failure if the
 * endpoint is not registered for the user.
 */
export async function refreshPushSubscription(
  userId: string,
  subscription: PushSubscription
): Promise<ServiceResponse<StoredPushSubscription>> {
  const endpoint = subscription.endpoint.trim();

  const { data, error } = await supabase
    .from('push_subscriptions')
    .update({
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
    })
    .eq('user_id', userId)
    .eq('endpoint', endpoint)
    .select()
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: false, error: 'Subscription not found for user' };
  return { success: true, data: data as StoredPushSubscription };
}

/**
 * Remove every push subscription owned by a user. Call this on logout and on
 * account deletion so a previous account/session cannot keep receiving
 * notifications on devices it is no longer signed into.
 */
export async function removeAllPushSubscriptionsForUser(
  userId: string
): Promise<ServiceResponse<void>> {
  const { error } = await supabase.from('push_subscriptions').delete().eq('user_id', userId);

  if (error) return { success: false, error: error.message };
  return { success: true };
}

/**
 * Logout / account-deletion hook: detaches all push subscriptions for the
 * user so the device stops receiving notifications for that account. Safe to
 * call even when the user has no subscriptions.
 */
export async function detachPushSubscriptionsOnLogout(
  userId: string
): Promise<ServiceResponse<void>> {
  return removeAllPushSubscriptionsForUser(userId);
}

export async function getUserPushSubscriptions(
  userId: string
): Promise<ServiceResponse<StoredPushSubscription[]>> {
  const { data, error } = await supabase
    .from('push_subscriptions')
    .select('*')
    .eq('user_id', userId);

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as StoredPushSubscription[] };
}

export async function removePushSubscription(
  userId: string,
  endpoint: string
): Promise<ServiceResponse<void>> {
  const { error } = await supabase
    .from('push_subscriptions')
    .delete()
    .eq('user_id', userId)
    .eq('endpoint', endpoint);

  if (error) return { success: false, error: error.message };
  return { success: true };
}

function buildVapidToken(endpoint: string): string | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT ?? 'mailto:admin@rentars.app';

  if (!publicKey || !privateKey) return null;

  const origin = new URL(endpoint).origin;
  const expiration = Math.floor(Date.now() / 1000) + VAPID_TOKEN_EXPIRATION_HOURS * 3600;

  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ aud: origin, exp: expiration, sub: subject })
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;

  try {
    const sign = createSign('SHA256');
    sign.update(signingInput);
    const signature = sign.sign({ key: privateKey, dsaEncoding: 'ieee-p1363' }, 'base64url');
    const jwt = `${signingInput}.${signature}`;
    return `vapid t=${jwt},k=${publicKey}`;
  } catch {
    return null;
  }
}

async function checkPushPreferences(
  userId: string,
  notificationType?: NotificationType
): Promise<boolean> {
  const { data: prefs, error } = await supabase
    .from('notification_preferences')
    .select('push_notifications, notification_types')
    .eq('user_id', userId)
    .maybeSingle();

  if (error || !prefs) {
    return true;
  }

  if (!prefs.push_notifications) {
    return false;
  }

  if (notificationType && prefs.notification_types) {
    const typeEnabled = (prefs.notification_types as Record<string, boolean>)[notificationType];
    return typeEnabled !== false;
  }

  return true;
}

/**
 * Classify a Web Push provider response. 410/404 mean the subscription is
 * permanently gone; 429 and 5xx (plus network errors/timeouts) are transient.
 */
export function classifyPushResponse(status: number): DeliveryClassification {
  if (status === 410 || status === 404) return 'permanent';
  if (status === 429 || status >= 500) return 'transient';
  if (status >= 400) return 'permanent';
  return 'success';
}

function maskEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${url.host}/…`;
  } catch {
    return '[invalid-endpoint]';
  }
}

export async function sendPushToUser(
  userId: string,
  payload: PushPayload,
  notificationType?: NotificationType,
  dedupeKey?: string
): Promise<ServiceResponse<number>> {
  const hasPreference = await checkPushPreferences(userId, notificationType);
  if (!hasPreference) {
    console.log(
      `[PushService] Push notifications disabled for user ${userId} (type: ${notificationType ?? 'generic'})`
    );
    return { success: true, data: 0 };
  }

  const subsResult = await getUserPushSubscriptions(userId);
  if (!subsResult.success) return { success: false, error: subsResult.error };

  const subscriptions = subsResult.data ?? [];
  if (subscriptions.length === 0) return { success: true, data: 0 };

  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
    console.log(
      `[PushService] VAPID keys not configured — skipping push notification for user ${userId}`
    );
    return { success: true, data: 0 };
  }

  const body = JSON.stringify(payload);
  let sent = 0;

  for (const sub of subscriptions) {
    const attemptKey = dedupeKey ? `${dedupeKey}:push:${sub.id}` : undefined;
    const attempt = await createDeliveryAttempt({
      channel: 'push',
      userId,
      recipient: maskEndpoint(sub.endpoint),
      dedupeKey: attemptKey,
      payload: { title: payload.title, url: payload.url },
    });

    if (!attempt.success) {
      console.error(`[PushService] Could not record delivery attempt: ${attempt.error}`);
      continue;
    }

    // A duplicate attempt (already delivered or in-flight) must not resend.
    if (attempt.data?.skipped) continue;

    const authorization = buildVapidToken(sub.endpoint);
    if (!authorization) {
      await deadLetterDeliveryAttempt(attempt.data.id, 'vapid_token_failed');
      continue;
    }

    try {
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authorization,
          TTL: '86400',
        },
        body,
      });

      if (isTerminalPushStatus(res.status)) {
        // Permanent provider rejection — delete so retries stop.
        await removePushSubscription(userId, sub.endpoint);
        console.warn(
          `[PushService] Removed invalid subscription (${res.status}) for user ${userId} at ${redactPushEndpoint(sub.endpoint)}`
        );
      } else if (res.ok) {
        sent++;
      } else {
        console.warn(
          `[PushService] Transient push failure (${res.status}) for user ${userId} at ${redactPushEndpoint(sub.endpoint)}`
        );
      }
    } catch (err) {
      // Never log the raw endpoint or keys — only the redacted origin.
      const message = err instanceof Error ? err.message : 'unknown error';
      console.error(
        `[PushService] Failed to send push to ${redactPushEndpoint(sub.endpoint)}: ${message}`
      );
    }
  }

  return { success: true, data: sent };
}

export function validatePushSubscription(subscription: unknown): string | null {
  if (!subscription || typeof subscription !== 'object') {
    return 'Invalid subscription object';
  }

  const sub = subscription as Record<string, unknown>;

  if (!sub.endpoint || typeof sub.endpoint !== 'string') {
    return 'endpoint is required and must be a string';
  }

  const endpoint = sub.endpoint.trim();
  if (!endpoint) {
    return 'endpoint cannot be blank';
  }

  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:') {
      return 'endpoint must use HTTPS protocol';
    }
  } catch {
    return 'endpoint must be a valid HTTPS URL';
  }

  if (!sub.keys || typeof sub.keys !== 'object') {
    return 'keys object is required';
  }

  const keys = sub.keys as Record<string, unknown>;
  if (!keys.p256dh || typeof keys.p256dh !== 'string') {
    return 'keys.p256dh is required and must be a string';
  }

  if (!keys.auth || typeof keys.auth !== 'string') {
    return 'keys.auth is required and must be a string';
  }

  return null;
}

export { randomBytes, createHmac };
