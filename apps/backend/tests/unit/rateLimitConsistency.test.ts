import { describe, expect, it, mock } from 'bun:test';

mock.module('../../src/config/redis.js', () => ({
  redisClient: null,
  connectRedis: mock(async () => {}),
}));
mock.module('../../src/services/logging.service.js', () => ({
  loggingService: { logBlockchainOperation: mock(async () => {}) },
}));

const { DEFAULT_POLICIES, resolveIdentity } = await import('../../src/middleware/rateLimiter.js');
const { parseTrustProxy, resolveClientIp } = await import('../../src/utils/trustProxy.js');
const { redisKeys } = await import('../../src/config/redisKeys.js');

describe('Rate-limit keying and distributed consistency (#1216)', () => {
  it('rejects permissive TRUST_PROXY=true and accepts bounded hop counts/CIDRs', () => {
    expect(() => parseTrustProxy('true')).toThrow(/not allowed/);
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('1')).toBe(1);
    expect(parseTrustProxy('10.0.0.0/8, loopback')).toEqual(['10.0.0.0/8', 'loopback']);
  });

  it('ignores spoofed X-Forwarded-For headers when resolving client IP', () => {
    const reqWithSpoofedHeader = {
      ip: '203.0.113.42',
      headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' },
      socket: { remoteAddress: '203.0.113.42' },
    } as any;
    expect(resolveClientIp(reqWithSpoofedHeader)).toBe('203.0.113.42');
  });

  it('scopes authenticated users separately from anonymous IPs and defines per-endpoint budgets', () => {
    expect(resolveIdentity({ userId: 'user-123', ip: '203.0.113.42' } as any)).toEqual({
      identity: 'user',
      key: 'user:user-123',
    });
    expect(resolveIdentity({ ip: '203.0.113.42' } as any)).toEqual({
      identity: 'ip',
      key: 'ip:203.0.113.42',
    });

    expect(DEFAULT_POLICIES.login.ip.points).toBeLessThan(DEFAULT_POLICIES.search.user.points);
    expect(DEFAULT_POLICIES.upload.ip.points).toBeLessThan(DEFAULT_POLICIES.upload.user.points);
    expect(DEFAULT_POLICIES.message.user.points).toBeGreaterThan(DEFAULT_POLICIES.message.ip.points);
  });

  it('generates consistent shared Redis key prefixes across distributed instances', () => {
    const k1 = redisKeys.rateLimit('search', 'user');
    const k2 = redisKeys.rateLimit('search', 'user');
    expect(k1).toBe(k2);
    expect(k1).toContain(':ratelimit:search:user');
  });
});
