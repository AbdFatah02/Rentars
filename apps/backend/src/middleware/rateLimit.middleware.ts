/**
 * Domain-specific rate limits for user-generated actions (#1168).
 *
 * Two layers are applied to abuse-prone writes:
 *   1. Per-user budget (`createRateLimiter`) — caps how fast one account can
 *      perform the action overall. Anonymous callers fall back to the IP budget,
 *      but the routes using these limiters require authentication.
 *   2. Per-target budget (`createTargetRateLimiter`) — caps one account acting
 *      repeatedly on the same review / host / property.
 *
 * Both layers use the shared limiter store (Redis when configured), so the
 * budgets hold across API instances. Rejections return a 429 with
 * `Retry-After` and the `RATE_LIMIT_EXCEEDED` error code, and are recorded in
 * the rate-limit metrics using hashed identities only.
 */
import type { AuthRequest } from './rateLimiter.js';
import { createRateLimiter, createTargetRateLimiter } from './rateLimiter.js';

export { reportRateLimiter } from './rateLimiter.js';

// ─── Reviews ──────────────────────────────────────────────────────────────────

/** Review submission: per-user budget across all properties. */
export const reviewCreateRateLimit = createRateLimiter(
  'review',
  undefined,
  'Too many reviews submitted. Please try again later.',
);

/** Review submission: one account may review the same target a bounded number of times per hour. */
export const reviewCreateTargetRateLimit = createTargetRateLimiter(
  'review',
  (req: AuthRequest) => (req.body as { targetId?: unknown } | undefined)?.targetId as string | undefined,
  'You have reached the review limit for this property. Please try again later.',
);

// ─── Flags / reports on reviews ───────────────────────────────────────────────

export const reviewFlagRateLimit = createRateLimiter(
  'flag',
  undefined,
  'Too many reports submitted. Please try again later.',
);

export const reviewFlagTargetRateLimit = createTargetRateLimiter(
  'flag',
  (req: AuthRequest) => req.params?.id,
  'You have already reported this review too many times. Please try again later.',
);

// ─── Host responses to reviews ────────────────────────────────────────────────

export const reviewResponseRateLimit = createRateLimiter(
  'response',
  undefined,
  'Too many review responses submitted. Please try again later.',
);

export const reviewResponseTargetRateLimit = createTargetRateLimiter(
  'response',
  (req: AuthRequest) => req.params?.id,
  'Too many changes to this review response. Please try again later.',
);

// ─── Follows ──────────────────────────────────────────────────────────────────

export const followRateLimit = createRateLimiter(
  'follow',
  undefined,
  'Too many follow changes. Please try again later.',
);

export const followTargetRateLimit = createTargetRateLimiter(
  'follow',
  (req: AuthRequest) => req.params?.hostId,
  'Too many follow changes for this host. Please try again later.',
);
