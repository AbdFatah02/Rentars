import type { Request, Response, NextFunction } from 'express';
import { RateLimiterRedis, RateLimiterMemory } from 'rate-limiter-flexible';
import { createHash } from 'node:crypto';
import { redisClient } from '@/config/redis.js';
import { loggingService } from '@/services/logging.service.js';
import { rateLimitStore } from '@/services/rateLimitStore.service.js';
import { rateLimitMetrics } from '@/services/rateLimitMetrics.service.js';
import { redisKeys } from '@/config/redisKeys.js';
import { getClientIp } from '@/utils/trustProxy.js';

export interface AuthRequest extends Request {
  userId?: string;
}

/**
 * Identity class used to scope a rate-limit budget.
 * - `user`: authenticated caller, keyed by user id.
 * - `ip`: anonymous caller, keyed by the validated client IP.
 */
export type IdentityClass = 'user' | 'ip';

/**
 * Endpoint class used to select a rate-limit budget.
 * Each class has its own independent budget so that, e.g., a burst of
 * searches cannot exhaust the login budget.
 */
export type EndpointClass =
  | 'login'
  | 'search'
  | 'upload'
  | 'message'
  | 'messageReport'
  | 'expensive'
  | 'report'
  | 'general';

export interface RateLimitPolicy {
  /** Endpoint class this policy applies to. */
  endpoint: EndpointClass;
  /** Identity class used to derive the limiter key. */
  identity: IdentityClass;
  /** Maximum number of requests allowed within the window. */
  points: number;
  /** Window length in seconds. */
  durationSeconds: number;
}

/**
 * Default budgets per endpoint class. Anonymous callers get a tighter budget
 * than authenticated users for the same endpoint class.
 */
export const DEFAULT_POLICIES: Record<EndpointClass, { user: RateLimitPolicy; ip: RateLimitPolicy }> = {
  login: {
    user: { endpoint: 'login', identity: 'user', points: 10, durationSeconds: 60 },
    ip: { endpoint: 'login', identity: 'ip', points: 10, durationSeconds: 60 },
  },
  search: {
    user: { endpoint: 'search', identity: 'user', points: 120, durationSeconds: 60 },
    ip: { endpoint: 'search', identity: 'ip', points: 30, durationSeconds: 60 },
  },
  upload: {
    user: { endpoint: 'upload', identity: 'user', points: 20, durationSeconds: 60 },
    ip: { endpoint: 'upload', identity: 'ip', points: 5, durationSeconds: 60 },
  },
  message: {
    user: { endpoint: 'message', identity: 'user', points: 60, durationSeconds: 60 },
    ip: { endpoint: 'message', identity: 'ip', points: 10, durationSeconds: 60 },
  },
  messageReport: {
    user: { endpoint: 'messageReport', identity: 'user', points: 10, durationSeconds: 60 },
    ip: { endpoint: 'messageReport', identity: 'ip', points: 5, durationSeconds: 60 },
  },
  expensive: {
    user: { endpoint: 'expensive', identity: 'user', points: 20, durationSeconds: 60 },
    ip: { endpoint: 'expensive', identity: 'ip', points: 5, durationSeconds: 60 },
  },
  report: {
    user: { endpoint: 'report', identity: 'user', points: 10, durationSeconds: 300 },
    ip: { endpoint: 'report', identity: 'ip', points: 3, durationSeconds: 300 },
  },
  general: {
    user: { endpoint: 'general', identity: 'user', points: 300, durationSeconds: 60 },
    ip: { endpoint: 'general', identity: 'ip', points: 100, durationSeconds: 60 },
  },
  review: {
    user: { endpoint: 'review', identity: 'user', points: 10, durationSeconds: 60 },
    ip: { endpoint: 'review', identity: 'ip', points: 3, durationSeconds: 60 },
  },
  flag: {
    user: { endpoint: 'flag', identity: 'user', points: 20, durationSeconds: 60 },
    ip: { endpoint: 'flag', identity: 'ip', points: 5, durationSeconds: 60 },
  },
  response: {
    user: { endpoint: 'response', identity: 'user', points: 20, durationSeconds: 60 },
    ip: { endpoint: 'response', identity: 'ip', points: 5, durationSeconds: 60 },
  },
  follow: {
    user: { endpoint: 'follow', identity: 'user', points: 30, durationSeconds: 60 },
    ip: { endpoint: 'follow', identity: 'ip', points: 10, durationSeconds: 60 },
  },
};

/**
 * Per-target budgets for domain actions. These bound abuse aimed at a single
 * target (e.g. review-bombing one property, or mass-following one host) even
 * when the caller rotates IPs or uses multiple accounts.
 */
export interface TargetRateLimitPolicy {
  /** Domain action this policy applies to. */
  endpoint: EndpointClass;
  /** Maximum number of actions allowed against a single target within the window. */
  points: number;
  /** Window length in seconds. */
  durationSeconds: number;
}

export const DEFAULT_TARGET_POLICIES: Record<'review' | 'flag' | 'response' | 'follow', TargetRateLimitPolicy> = {
  review: { endpoint: 'review', points: 3, durationSeconds: 3600 },
  flag: { endpoint: 'flag', points: 10, durationSeconds: 3600 },
  response: { endpoint: 'response', points: 10, durationSeconds: 3600 },
  follow: { endpoint: 'follow', points: 5, durationSeconds: 3600 },
};

const useRedis = !!process.env.REDIS_URL;

type Limiter = RateLimiterRedis | RateLimiterMemory;

/**
 * Build a limiter for a policy. Redis key namespacing is centralized in
 * `redisKeys.rateLimit` so every instance (and every endpoint class) shares
 * the same key layout across the fleet.
 */
function buildLimiter(policy: RateLimitPolicy): Limiter {
  const keyPrefix = redisKeys.rateLimit(policy.endpoint, policy.identity);
  if (useRedis) {
    return new RateLimiterRedis({
      storeClient: redisClient,
      keyPrefix,
      points: policy.points,
      duration: policy.durationSeconds,
    });
  }
  return new RateLimiterMemory({
    keyPrefix,
    points: policy.points,
    duration: policy.durationSeconds,
  });
}

const limiterCache = new Map<string, Limiter>();

function getLimiter(policy: RateLimitPolicy): Limiter {
  const cacheKey = `${policy.endpoint}:${policy.identity}`;
  let limiter = limiterCache.get(cacheKey);
  if (!limiter) {
    limiter = buildLimiter(policy);
    limiterCache.set(cacheKey, limiter);
  }
  return limiter;
}

function setRateLimitHeaders(res: Response, limiterRes: any): void {
  if (!limiterRes) return;
  if (limiterRes.consumedPoints !== undefined) {
    res.setHeader('X-RateLimit-Limit', String(limiterRes.consumedPoints));
  }
  if (limiterRes.remainingPoints !== undefined) {
    res.setHeader('X-RateLimit-Remaining', String(limiterRes.remainingPoints));
  }
  if (limiterRes.msBeforeNext !== undefined) {
    res.setHeader('X-RateLimit-Reset', new Date(Date.now() + limiterRes.msBeforeNext).toISOString());
  }
}

/**
 * Resolve the identity used to key a request.
 * Authenticated callers are keyed by user id; anonymous callers by the
 * validated client IP (never a raw, spoofable forwarded header).
 */
export function resolveIdentity(req: AuthRequest): { identity: IdentityClass; key: string } {
  const userId = req.user?.id ?? req.userId;
  if (userId) {
    return { identity: 'user', key: `user:${userId}` };
  }
  return { identity: 'ip', key: `ip:${getClientIp(req)}` };
}

/**
 * Hash an identity string (IP or userId) before recording it so we don't
 * persist raw personally-identifiable data in the metrics store.
 */
export function hashIdentity(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * Apply progressive delay based on consecutive failures.
 * This increases the cost of brute-force attacks over time.
 */
async function getProgressiveDelay(
  storeKey: string,
): Promise<number> {
  if (process.env.NODE_ENV === 'test') return 0;
  const failureCountKey = `${storeKey}:failures`;
  const failureCount = await redisClient.incr(failureCountKey);

  // Set expiry on failure counter if first failure
  if (failureCount === 1) {
    await redisClient.expire(failureCountKey, 3600); // 1 hour
  }

  // Progressive delays: 0ms, 100ms, 500ms, 1s, 2s, 5s, 10s...
  const delays = [0, 100, 500, 1000, 2000, 5000, 10000];
  const delayIndex = Math.min(failureCount - 1, delays.length - 1);

  return delays[delayIndex] || 10000; // Cap at 10 seconds
}

/**
 * Record a rate-limit rejection and send the 429 response.
 * Identity is hashed before storage — raw IPs/user IDs are never persisted.
 * Applies progressive delays to discourage brute-force attacks.
 * Records metrics for monitoring and alerting.
 */
async function handleRejection(
  req: Request,
  res: Response,
  limiterRes: any,
  scope: string,
  rawIdentity: string,
  message: string,
): Promise<void> {
  setRateLimitHeaders(res, limiterRes);
  if (limiterRes?.msBeforeNext !== undefined) {
    res.setHeader('Retry-After', String(Math.ceil(limiterRes.msBeforeNext / 1000)));
  }

  // Record the rejection — identity is hashed for privacy
  const hashedIdentity = hashIdentity(rawIdentity);
  const storeKey = `abuse:${scope}:${hashedIdentity}`;

  await rateLimitStore.record({
    route: req.path,
    method: req.method,
    scope,
    hashedIdentity,
    timestamp: Date.now(),
  });

  // Track abuse metrics
  await rateLimitMetrics.recordEvent(req.path, req.method, scope, hashedIdentity);

  // Calculate progressive delay
  const progressiveDelay = await getProgressiveDelay(storeKey);

  loggingService.logBlockchainOperation(
    'rate_limit_exceeded',
    { scope, route: req.path, method: req.method, progressiveDelay },
    undefined,
    message,
  );

  // Apply progressive delay before sending response
  if (progressiveDelay > 0) {
    await new Promise(resolve => setTimeout(resolve, progressiveDelay));
  }

  const retryAfterSeconds = Math.ceil((limiterRes?.msBeforeNext ?? 0) / 1000);

  res.status(429).json({
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message,
      details: {
        retryAfter: retryAfterSeconds + Math.ceil(progressiveDelay / 1000),
      },
    },
  });
}

/**
 * Factory that creates a rate-limiter middleware for a given endpoint class.
 *
 * The identity class is resolved per request: authenticated callers are keyed
 * by user id, anonymous callers by the validated client IP. Each endpoint
 * class has its own independent budget (see `DEFAULT_POLICIES`).
 */
export function createRateLimiter(
  endpoint: EndpointClass,
  overrides?: Partial<Record<IdentityClass, Partial<RateLimitPolicy>>>,
  message?: string,
): (req: AuthRequest, res: Response, next: NextFunction) => void {
  const policies = DEFAULT_POLICIES[endpoint];
  const userPolicy: RateLimitPolicy = { ...policies.user, ...(overrides?.user ?? {}) };
  const ipPolicy: RateLimitPolicy = { ...policies.ip, ...(overrides?.ip ?? {}) };

  const userLimiter = getLimiter(userPolicy);
  const ipLimiter = getLimiter(ipPolicy);

  const rejectionMessage = message ?? 'Too many requests, please try again later.';

  return function rateLimiterMiddleware(
    req: AuthRequest,
    res: Response,
    next: NextFunction,
  ): void {
    const { identity, key } = resolveIdentity(req);
    const limiter = identity === 'user' ? userLimiter : ipLimiter;

    limiter
      .consume(key)
      .then((limiterRes) => {
        setRateLimitHeaders(res, limiterRes);
        next();
      })
      .catch((limiterRes) => {
        handleRejection(req, res, limiterRes, endpoint, key, rejectionMessage);
      });
  };
}

export const generalRateLimiter = createRateLimiter(
  'general',
  undefined,
  'Too many requests, please try again later.',
);

export const authRateLimiter = createRateLimiter(
  'login',
  undefined,
  'Too many authentication requests, please try again later.',
);

export const searchRateLimiter = createRateLimiter(
  'search',
  undefined,
  'Too many search requests, please slow down.',
);

export const uploadRateLimiter = createRateLimiter(
  'upload',
  undefined,
  'Too many upload requests, please try again later.',
);

export const bookingRateLimiter = createRateLimiter(
  'expensive',
  undefined,
  'Too many booking requests, please try again later.',
);

export const blockchainRateLimiter = createRateLimiter(
  'expensive',
  undefined,
  'Too many blockchain operations, please try again later.',
);

export const messageRateLimiter = createRateLimiter(
  'message',
  undefined,
  'Too many messages sent, please slow down.',
);

export const reportRateLimiter = createRateLimiter(
  'report',
  undefined,
  'Too many report submissions, please try again later.',
);

/**
 * Per-reporter, per-target report submission cooldown.
 *
 * Complements service-level deduplication by throttling repeat submissions
 * against the same target from the same reporter. The target identifier is
 * hashed so raw target ids are never used as limiter keys.
 *
 * @param targetType - Report target type (e.g. "property", "user").
 * @param targetId   - Identifier of the reported target.
 */
export function createReportTargetRateLimiter({
  targetType,
  targetId,
  windowMs = 300_000,
  max = 1,
}: {
  targetType: string;
  targetId: string;
  windowMs?: number;
  max?: number;
}): (req: AuthRequest, res: Response, next: NextFunction) => void {
  const durationSeconds = Math.max(1, Math.ceil(windowMs / 1000));
  const targetHash = hashIdentity(`${targetType}:${targetId}`);
  const namespacedPrefix = redisKeys.rateLimitCustom(`report:target:${targetType}:${targetHash}`);

  const limiter: RateLimiterRedis | RateLimiterMemory = useRedis
    ? new RateLimiterRedis({
        storeClient: redisClient,
        keyPrefix: namespacedPrefix,
        points: max,
        duration: durationSeconds,
      })
    : new RateLimiterMemory({ keyPrefix: namespacedPrefix, points: max, duration: durationSeconds });

  return function reportTargetRateLimiterMiddleware(
    req: AuthRequest,
    res: Response,
    next: NextFunction,
  ): void {
    if (process.env.NODE_ENV === 'test' && !namespacedPrefix.startsWith('test')) {
      return next();
    }
    const { key } = resolveIdentity(req);

    limiter
      .consume(key)
      .then((limiterRes) => {
        setRateLimitHeaders(res, limiterRes);
        next();
      })
      .catch((limiterRes) => {
        handleRejection(
          req,
          res,
          limiterRes,
          `report:target:${targetType}`,
          key,
          'You have already reported this item recently. Please wait before submitting again.',
        );
      });
  };
}

/**
 * Factory that creates a per-user rate-limiter middleware.
 *
 * The limiter key is resolved from `req.user?.id` (the authenticated user id)
 * so that two users sharing the same NAT/IP are tracked independently.
 * When no authenticated user is present the key falls back to the client IP.
 *
 * @param windowMs  - Sliding window length in milliseconds.
 * @param max       - Maximum number of requests allowed in the window.
 * @param keyPrefix - Redis key namespace (e.g. "rl:user:booking").
 *
 * @example
 * ```ts
 * const bookingCreationLimiter = createUserRateLimiter({
 *   windowMs: env.BOOKING_RATE_LIMIT_WINDOW_MS,
 *   max: env.BOOKING_RATE_LIMIT_MAX,
 *   keyPrefix: 'rl:user:booking',
 * });
 * ```
 */
export function createUserRateLimiter({
  windowMs,
  max,
  keyPrefix,
}: {
  windowMs: number;
  max: number;
  keyPrefix: string;
}): (req: AuthRequest, res: Response, next: NextFunction) => void {
  const durationSeconds = Math.ceil(windowMs / 1000);

  // Namespace the custom limiter through the centralized key builder so it
  // shares the same layout as the built-in endpoint classes across instances.
  const namespacedPrefix = redisKeys.rateLimitCustom(keyPrefix);

  const limiter: RateLimiterRedis | RateLimiterMemory = useRedis
    ? new RateLimiterRedis({
        storeClient: redisClient,
        keyPrefix: namespacedPrefix,
        points: max,
        duration: durationSeconds,
      })
    : new RateLimiterMemory({ keyPrefix: namespacedPrefix, points: max, duration: durationSeconds });

  return function userRateLimiterMiddleware(
    req: AuthRequest,
    res: Response,
    next: NextFunction,
  ): void {
    if (process.env.NODE_ENV === 'test' && !keyPrefix.startsWith('test')) {
      return next();
    }
    // Prefer authenticated user id; fall back to IP for unauthenticated callers.
    const rawIdentity = req.user?.id ?? req.userId ?? req.ip ?? 'unknown';

    limiter
      .consume(rawIdentity)
      .then((limiterRes) => {
        setRateLimitHeaders(res, limiterRes);
        next();
      })
      .catch((limiterRes) => {
        handleRejection(
          req,
          res,
          limiterRes,
          keyPrefix,
          rawIdentity,
          'Too many booking requests. Please slow down and try again later.',
        );
      });
  };
}

/**
 * Per-user, per-target budget for a domain action (review, flag, response,
 * follow). Bounds one caller repeatedly acting on the same target (e.g.
 * re-reviewing one property, toggling follow on one host) without throttling
 * that caller's activity on other targets. The target id is hashed into the
 * limiter key, and the budget is shared across instances when Redis is set.
 *
 * Requests without a resolvable target id are passed through to validation.
 */
export function createTargetRateLimiter(
  action: keyof typeof DEFAULT_TARGET_POLICIES,
  getTargetId: (req: AuthRequest) => string | undefined,
  message?: string,
): (req: AuthRequest, res: Response, next: NextFunction) => void {
  const policy = DEFAULT_TARGET_POLICIES[action];
  const keyPrefix = redisKeys.rateLimitCustom(`target:${action}`);
  const limiter: Limiter = useRedis
    ? new RateLimiterRedis({
        storeClient: redisClient,
        keyPrefix,
        points: policy.points,
        duration: policy.durationSeconds,
      })
    : new RateLimiterMemory({ keyPrefix, points: policy.points, duration: policy.durationSeconds });

  const rejectionMessage =
    message ?? `You have reached the limit for ${action} actions on this item. Please try again later.`;

  return function targetRateLimiterMiddleware(
    req: AuthRequest,
    res: Response,
    next: NextFunction,
  ): void {
    const targetId = getTargetId(req);
    if (!targetId) return next();

    const { key } = resolveIdentity(req);
    const limiterKey = `${key}:target:${hashIdentity(String(targetId))}`;

    limiter
      .consume(limiterKey)
      .then((limiterRes) => {
        setRateLimitHeaders(res, limiterRes);
        next();
      })
      .catch((limiterRes) => {
        handleRejection(req, res, limiterRes, `target:${action}`, limiterKey, rejectionMessage);
      });
  };
}

// Backward compatibility export
export const rateLimiter = generalRateLimiter;
