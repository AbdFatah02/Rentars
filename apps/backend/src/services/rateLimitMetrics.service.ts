/**
 * Rate limit metrics service.
 *
 * Tracks abuse patterns and provides metrics for monitoring and alerting.
 * Uses Redis for storage and supports querying abuse patterns by:
 * - Route and method
 * - Time window
 * - Severity (number of consecutive failures)
 */

import { redisClient } from '@/config/redis.js';
import { redisKeys } from '@/config/redisKeys.js';

const METRICS_TTL = 60 * 60 * 24; // 24 hours

export interface RateLimitMetric {
  route: string;
  method: string;
  scope: string;
  identityClass: string;
  hashedIdentity: string;
  consecutiveFailures: number;
  firstFailureTime: number;
  lastFailureTime: number;
}

/**
 * Domain action types for spam-control rejections.
 */
export type RejectedActionType = 'review' | 'flag' | 'response' | 'follow';

/**
 * Aggregated rejection counter entry for operational visibility.
 * Contains no request content or raw identifiers.
 */
export interface RejectionCounter {
  action: RejectedActionType;
  scope: string;
  identityClass: string;
  count: number;
  firstRejectionTime: number;
  lastRejectionTime: number;
}

const REJECTION_COUNTER_TTL = 60 * 60 * 24; // 24 hours
const REJECTION_COUNTER_PREFIX = 'ratelimit:rejection';

class RateLimitMetricsService {
  /**
   * Record a rate limit event and update failure counters.
   */
  async recordEvent(
    route: string,
    method: string,
    scope: string,
    hashedIdentity: string,
    identityClass: string = 'anonymous',
  ): Promise<void> {
    const metricKey = redisKeys.rateLimitMetric(scope, identityClass, hashedIdentity);

    const existing = await redisClient.get(metricKey);
    const now = Date.now();

    let metric: RateLimitMetric;

    if (existing) {
      try {
        metric = JSON.parse(existing) as RateLimitMetric;
        metric.consecutiveFailures += 1;
        metric.lastFailureTime = now;
        // Keep the most recent route/method/identity class observed.
        metric.route = route;
        metric.method = method;
        metric.identityClass = identityClass;
      } catch {
        metric = {
          route,
          method,
          scope,
          identityClass,
          hashedIdentity,
          consecutiveFailures: 1,
          firstFailureTime: now,
          lastFailureTime: now,
        };
      }
    } else {
      metric = {
        route,
        method,
        scope,
        identityClass,
        hashedIdentity,
        consecutiveFailures: 1,
        firstFailureTime: now,
        lastFailureTime: now,
      };
    }

    await redisClient.set(
      metricKey,
      JSON.stringify(metric),
      { EX: METRICS_TTL },
    );
  }

  /**
   * Reset failure counter for an identity (e.g., after successful login).
   */
  async resetFailures(
    scope: string,
    hashedIdentity: string,
    identityClass: string = 'anonymous',
  ): Promise<void> {
    const metricKey = redisKeys.rateLimitMetric(scope, identityClass, hashedIdentity);
    await redisClient.del(metricKey);
  }

  /**
   * Get metric for a specific identity.
   */
  async getMetric(
    scope: string,
    hashedIdentity: string,
    identityClass: string = 'anonymous',
  ): Promise<RateLimitMetric | null> {
    const metricKey = redisKeys.rateLimitMetric(scope, identityClass, hashedIdentity);
    const stored = await redisClient.get(metricKey);

    if (!stored) return null;

    try {
      return JSON.parse(stored) as RateLimitMetric;
    } catch {
      return null;
    }
  }

  /**
   * Query metrics by scope and optional timestamp range.
   * Useful for monitoring and alerting.
   */
  async queryMetrics(
    scope: string,
    options?: {
      minConsecutiveFailures?: number;
      since?: number;
      identityClass?: string;
    },
  ): Promise<RateLimitMetric[]> {
    const pattern = options?.identityClass
      ? redisKeys.rateLimitMetricPattern(scope, options.identityClass)
      : redisKeys.rateLimitMetricPattern(scope);
    const metrics: RateLimitMetric[] = [];

    for await (const key of redisClient.scanIterator({ MATCH: pattern, COUNT: 100 })) {
      const stored = await redisClient.get(key);
      if (!stored) continue;

      try {
        const metric = JSON.parse(stored) as RateLimitMetric;

        // Apply filters
        if (options?.minConsecutiveFailures && metric.consecutiveFailures < options.minConsecutiveFailures) {
          continue;
        }

        if (options?.since && metric.lastFailureTime < options.since) {
          continue;
        }

        if (options?.identityClass && metric.identityClass !== options.identityClass) {
          continue;
        }

        metrics.push(metric);
      } catch {
        // Skip malformed entries
      }
    }

    return metrics;
  }

  /**
   * Get high-risk identities (severe abuse patterns).
   */
  async getHighRiskIdentities(
    scope: string,
    minConsecutiveFailures: number = 20,
    identityClass?: string,
  ): Promise<RateLimitMetric[]> {
    return this.queryMetrics(scope, { minConsecutiveFailures, identityClass });
  }

  /**
   * Build the Redis key for an aggregated rejection counter.
   * Only action, scope and identity class are used — never raw request content.
   */
  private rejectionCounterKey(
    action: RejectedActionType,
    scope: string,
    identityClass: string,
  ): string {
    return `${REJECTION_COUNTER_PREFIX}:${action}:${scope}:${identityClass}`;
  }

  /**
   * Record a rejected domain action (review, flag, response, follow).
   *
   * Increments an aggregated counter keyed by action, scope and identity class
   * so abusive bursts are observable without storing sensitive request content.
   */
  async recordRejection(
    action: RejectedActionType,
    scope: string,
    identityClass: string = 'anonymous',
  ): Promise<void> {
    const key = this.rejectionCounterKey(action, scope, identityClass);
    const now = Date.now();

    const existing = await redisClient.get(key);
    let counter: RejectionCounter;

    if (existing) {
      try {
        counter = JSON.parse(existing) as RejectionCounter;
        counter.count += 1;
        counter.lastRejectionTime = now;
      } catch {
        counter = {
          action,
          scope,
          identityClass,
          count: 1,
          firstRejectionTime: now,
          lastRejectionTime: now,
        };
      }
    } else {
      counter = {
        action,
        scope,
        identityClass,
        count: 1,
        firstRejectionTime: now,
        lastRejectionTime: now,
      };
    }

    await redisClient.set(key, JSON.stringify(counter), { EX: REJECTION_COUNTER_TTL });
  }

  /**
   * Get aggregated rejection counters, optionally filtered by action, scope
   * and/or identity class. Useful for dashboards and alerting on bursts.
   */
  async getRejectionCounters(options?: {
    action?: RejectedActionType;
    scope?: string;
    identityClass?: string;
    since?: number;
  }): Promise<RejectionCounter[]> {
    const actionSegment = options?.action ?? '*';
    const scopeSegment = options?.scope ?? '*';
    const identitySegment = options?.identityClass ?? '*';
    const pattern = `${REJECTION_COUNTER_PREFIX}:${actionSegment}:${scopeSegment}:${identitySegment}`;

    const counters: RejectionCounter[] = [];

    for await (const key of redisClient.scanIterator({ MATCH: pattern, COUNT: 100 })) {
      const stored = await redisClient.get(key);
      if (!stored) continue;

      try {
        const counter = JSON.parse(stored) as RejectionCounter;

        if (options?.action && counter.action !== options.action) continue;
        if (options?.scope && counter.scope !== options.scope) continue;
        if (options?.identityClass && counter.identityClass !== options.identityClass) continue;
        if (options?.since && counter.lastRejectionTime < options.since) continue;

        counters.push(counter);
      } catch {
        // Skip malformed entries
      }
    }

    return counters;
  }

  /**
   * Get rejection counters that exceed a burst threshold within a time window.
   * Intended for alerting on abusive bursts.
   */
  async getBurstAlerts(
    minRejections: number = 20,
    windowMs: number = 60 * 60 * 1000,
    action?: RejectedActionType,
  ): Promise<RejectionCounter[]> {
    const since = Date.now() - windowMs;
    const counters = await this.getRejectionCounters({ action, since });
    return counters.filter((counter) => counter.count >= minRejections);
  }
}

export const rateLimitMetrics = new RateLimitMetricsService();
