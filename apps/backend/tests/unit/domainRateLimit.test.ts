/**
 * Unit tests for domain-specific rate limits on reviews and follows (#1168).
 *
 * Uses in-memory limiters (REDIS_URL unset). Each test uses unique identities
 * because the limiter stores are module-level singletons.
 */

import { describe, expect, it, mock } from 'bun:test';
import type { NextFunction, Response } from 'express';

process.env.REDIS_URL = '';

// Stub Redis-backed observability so rejections can be recorded without Redis.
const metricsMod = await import('../../src/services/rateLimitMetrics.service.js');
const recordEvent = mock(async () => {});
(metricsMod as any).rateLimitMetrics.recordEvent = recordEvent;

const storeMod = await import('../../src/services/rateLimitStore.service.js');
(storeMod as any).rateLimitStore.record = mock(async () => {});

const loggingMod = await import('../../src/services/logging.service.js');
(loggingMod as any).loggingService.logBlockchainOperation = mock(() => {});

const {
  reviewCreateTargetRateLimit,
  reviewFlagTargetRateLimit,
  followRateLimit,
  followTargetRateLimit,
} = await import('../../src/middleware/rateLimit.middleware.js');

const { DEFAULT_TARGET_POLICIES } = await import('../../src/middleware/rateLimiter.js');

// ── Helpers ───────────────────────────────────────────────────────────────────

let uid = 0;
const freshId = (prefix: string) => `${prefix}-${++uid}-${Math.random().toString(36).slice(2, 8)}`;

function makeRes() {
  const headers: Record<string, string> = {};
  const res: any = {
    headers,
    statusCode: 200,
    body: undefined as unknown,
    setHeader: (k: string, v: string) => {
      headers[k] = v;
    },
    status: (code: number) => {
      res.statusCode = code;
      return res;
    },
    json: (body: unknown) => {
      res.body = body;
      return res;
    },
  };
  return res as Response & { statusCode: number; body: any; headers: Record<string, string> };
}

function makeReq(overrides: Record<string, unknown> = {}): any {
  return {
    ip: '203.0.113.10',
    path: '/api/v1/test',
    method: 'POST',
    headers: {},
    params: {},
    body: {},
    userId: undefined,
    ...overrides,
  };
}

/** Runs a limiter middleware and resolves with whether it passed through to next(). */
function run(
  middleware: (req: any, res: Response, next: NextFunction) => void,
  req: any
): Promise<{ passed: boolean; res: ReturnType<typeof makeRes> }> {
  const res = makeRes();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (passed: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ passed, res });
    };
    middleware(req, res, (() => finish(true)) as NextFunction);
    // Rejections are handled asynchronously; give the limiter promise time to settle.
    setTimeout(() => finish(false), 25);
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('domain rate limits: per-target review budget', () => {
  it('allows up to the per-target budget then rejects with 429 and Retry-After', async () => {
    const userId = freshId('user');
    const targetId = freshId('prop');
    const limit = DEFAULT_TARGET_POLICIES.review.points;

    for (let i = 0; i < limit; i++) {
      const r = await run(reviewCreateTargetRateLimit, makeReq({ userId, body: { targetId } }));
      expect(r.passed).toBe(true);
    }

    const blocked = await run(reviewCreateTargetRateLimit, makeReq({ userId, body: { targetId } }));
    expect(blocked.passed).toBe(false);
    expect(blocked.res.statusCode).toBe(429);
    expect(blocked.res.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(blocked.res.headers['Retry-After'])).toBeGreaterThan(0);
  });

  it('does not throttle the same user reviewing a different target', async () => {
    const userId = freshId('user');
    const limit = DEFAULT_TARGET_POLICIES.review.points;

    for (let i = 0; i < limit; i++) {
      await run(
        reviewCreateTargetRateLimit,
        makeReq({ userId, body: { targetId: freshId('prop') } })
      );
    }
    const other = await run(
      reviewCreateTargetRateLimit,
      makeReq({ userId, body: { targetId: freshId('prop') } })
    );
    expect(other.passed).toBe(true);
  });

  it('does not throttle a different user reviewing the same target', async () => {
    const targetId = freshId('prop');
    const limit = DEFAULT_TARGET_POLICIES.review.points;

    for (let i = 0; i < limit; i++) {
      await run(reviewCreateTargetRateLimit, makeReq({ userId: freshId('u'), body: { targetId } }));
    }
    const fresh = await run(
      reviewCreateTargetRateLimit,
      makeReq({ userId: freshId('u'), body: { targetId } })
    );
    expect(fresh.passed).toBe(true);
  });

  it('keys on the authenticated user, so rotating IP addresses does not bypass the budget', async () => {
    const userId = freshId('user');
    const targetId = freshId('prop');
    const limit = DEFAULT_TARGET_POLICIES.review.points;

    for (let i = 0; i < limit; i++) {
      await run(
        reviewCreateTargetRateLimit,
        makeReq({ userId, ip: `198.51.100.${i + 1}`, body: { targetId } })
      );
    }
    const fromNewIp = await run(
      reviewCreateTargetRateLimit,
      makeReq({ userId, ip: '198.51.100.250', body: { targetId } })
    );
    expect(fromNewIp.passed).toBe(false);
    expect(fromNewIp.res.statusCode).toBe(429);
  });

  it('passes requests with no target id through to validation', async () => {
    const r = await run(
      reviewCreateTargetRateLimit,
      makeReq({ userId: freshId('user'), body: {} })
    );
    expect(r.passed).toBe(true);
  });
});

describe('domain rate limits: flags', () => {
  it('bounds repeated flags on the same review by one user', async () => {
    const userId = freshId('user');
    const reviewId = freshId('rev');
    const limit = DEFAULT_TARGET_POLICIES.flag.points;

    for (let i = 0; i < limit; i++) {
      const r = await run(reviewFlagTargetRateLimit, makeReq({ userId, params: { id: reviewId } }));
      expect(r.passed).toBe(true);
    }
    const blocked = await run(
      reviewFlagTargetRateLimit,
      makeReq({ userId, params: { id: reviewId } })
    );
    expect(blocked.passed).toBe(false);
    expect(blocked.res.statusCode).toBe(429);
  });
});

describe('domain rate limits: follows', () => {
  it('bounds follow toggling on the same host by one user, with a clear error body', async () => {
    const userId = freshId('user');
    const hostId = freshId('host');
    const limit = DEFAULT_TARGET_POLICIES.follow.points;

    for (let i = 0; i < limit; i++) {
      const r = await run(followTargetRateLimit, makeReq({ userId, params: { hostId } }));
      expect(r.passed).toBe(true);
    }
    const blocked = await run(followTargetRateLimit, makeReq({ userId, params: { hostId } }));
    expect(blocked.res.statusCode).toBe(429);
    expect(blocked.res.body.error.message).toContain('follow');
  });

  it('per-user follow budget applies across hosts', async () => {
    const userId = freshId('user');
    // Per-user follow budget is 30/min; exhaust it across distinct hosts.
    let passedCount = 0;
    for (let i = 0; i < 35; i++) {
      const r = await run(
        followRateLimit,
        makeReq({ userId, params: { hostId: freshId('host') } })
      );
      if (r.passed) passedCount++;
    }
    expect(passedCount).toBe(30);
  });
});

describe('domain rate limits: observability', () => {
  it('records rejections using a hashed identity, never the raw user id', async () => {
    const userId = freshId('secret-user');
    const targetId = freshId('prop');
    const limit = DEFAULT_TARGET_POLICIES.review.points;

    recordEvent.mockClear();
    for (let i = 0; i < limit + 1; i++) {
      await run(reviewCreateTargetRateLimit, makeReq({ userId, body: { targetId } }));
    }

    expect(recordEvent).toHaveBeenCalled();
    const calls = recordEvent.mock.calls as unknown as unknown[][];
    const serialized = JSON.stringify(calls);
    expect(serialized).not.toContain(userId);
    expect(serialized).not.toContain(targetId);
    expect(serialized).toContain('target:review');
  });
});
