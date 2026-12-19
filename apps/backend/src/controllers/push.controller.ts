import type { Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.js';
import {
  savePushSubscription,
  removePushSubscription,
  getUserPushSubscriptions,
  validatePushSubscription,
} from '../services/push.service.js';

const UNSUPPORTED_ENVIRONMENT_ERRORS = [
  'unsupported',
  'not supported',
  'push messaging is not supported',
  'service worker',
];

function isUnsupportedEnvironmentError(error: unknown): boolean {
  if (typeof error !== 'string') return false;
  const normalized = error.toLowerCase();
  return UNSUPPORTED_ENVIRONMENT_ERRORS.some((needle) => normalized.includes(needle));
}

function isDuplicateRegistrationError(error: unknown): boolean {
  if (typeof error !== 'string') return false;
  const normalized = error.toLowerCase();
  return normalized.includes('already') || normalized.includes('duplicate');
}

function isInvalidSubscriptionError(error: unknown): boolean {
  if (typeof error !== 'string') return false;
  const normalized = error.toLowerCase();
  return (
    normalized.includes('expired') ||
    normalized.includes('invalid') ||
    normalized.includes('revoked') ||
    normalized.includes('unsubscribed')
  );
}

export async function registerPushSubscription(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { subscription } = req.body;
  if (!subscription) {
    res.status(400).json({ error: 'subscription object is required' });
    return;
  }

  const validationError = validatePushSubscription(subscription);
  if (validationError) {
    res.status(400).json({ error: validationError });
    return;
  }

  const result = await savePushSubscription(userId, subscription);
  if (!result.success) {
    const error = result.error;

    if (isUnsupportedEnvironmentError(error)) {
      res.status(422).json({
        error: error ?? 'Push notifications are not supported in this environment',
        code: 'PUSH_UNSUPPORTED',
      });
      return;
    }

    if (isDuplicateRegistrationError(error)) {
      // Registration is idempotent: an existing subscription for this endpoint
      // is treated as a successful no-op so clients can safely retry.
      res.status(200).json({
        message: 'Push subscription already registered',
        subscription: result.data,
        duplicate: true,
      });
      return;
    }

    if (isInvalidSubscriptionError(error)) {
      res.status(400).json({
        error: error ?? 'Push subscription is invalid or expired',
        code: 'PUSH_SUBSCRIPTION_INVALID',
      });
      return;
    }

    res.status(400).json({ error: error });
    return;
  }

  res.status(201).json({
    message: 'Push subscription registered successfully',
    subscription: result.data,
  });
}

export async function unregisterPushSubscription(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { endpoint } = req.body;
  if (!endpoint || typeof endpoint !== 'string') {
    res.status(400).json({ error: 'endpoint (string) is required' });
    return;
  }

  const result = await removePushSubscription(userId, endpoint);
  if (!result.success) {
    const error = result.error;
    if (typeof error === 'string' && error.toLowerCase().includes('not found')) {
      // Do not leak whether the endpoint belongs to another user; treat as
      // already removed for the authenticated user.
      res.status(404).json({
        error: 'Push subscription not found for this user',
        code: 'PUSH_SUBSCRIPTION_NOT_FOUND',
      });
      return;
    }
    res.status(400).json({ error: error });
    return;
  }

  res.json({ message: 'Push subscription removed successfully' });
}

export async function revokeAllPushSubscriptions(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const existing = await getUserPushSubscriptions(userId);
  if (!existing.success) {
    res.status(500).json({ error: existing.error });
    return;
  }

  const subscriptions = existing.data ?? [];
  let removed = 0;
  let failed = 0;

  for (const subscription of subscriptions) {
    const endpoint = (subscription as { endpoint?: string } | null)?.endpoint;
    if (!endpoint) continue;
    const result = await removePushSubscription(userId, endpoint);
    if (result.success) {
      removed += 1;
    } else {
      failed += 1;
    }
  }

  res.json({
    message: 'Push subscriptions revoked successfully',
    removed,
    failed,
  });
}

export async function listPushSubscriptions(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await getUserPushSubscriptions(userId);
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }

  res.json({
    subscriptions: result.data,
    count: result.data?.length ?? 0,
  });
}
