/**
 * Shared K6 configuration — thresholds and environment for all performance tests.
 */

const k6Env = typeof __ENV !== 'undefined' ? __ENV : {};

export const BASE_URL = k6Env.BASE_URL || 'http://localhost:3000';
export const FRONTEND_URL = k6Env.FRONTEND_URL || 'http://localhost:3001';

/**
 * Guardrail: refuse to execute load/stress tests against production targets
 * unless explicitly overridden with ALLOW_PROD_PERF_TARGET=true.
 */
export function assertNonProductionTarget(
  targetUrl = BASE_URL,
  env = k6Env,
) {
  if (env.ALLOW_PROD_PERF_TARGET === 'true') {
    return;
  }

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid performance test BASE_URL: ${targetUrl}`);
  }

  const host = parsed.hostname.toLowerCase();
  const isProdHost =
    host === 'rentars.app' ||
    host === 'api.rentars.app' ||
    host === 'www.rentars.app' ||
    (host.endsWith('.rentars.app') && !host.includes('staging') && !host.includes('preview'));

  if (isProdHost || env.NODE_ENV === 'production') {
    throw new Error(
      `Refusing to run k6 performance/stress test against production target (${targetUrl}). Set ALLOW_PROD_PERF_TARGET=true only for authorized tests.`,
    );
  }
}

/** Staging dataset assumptions for reproducible percentile comparisons. */
export const stagingDatasetSpec = {
  properties: 5000,
  bookings: 25000,
  users: 2000,
  seededRegions: ['Berlin', 'Lisbon', 'Nairobi', 'Austin'],
};

/** Global thresholds applied to all test runs (p50 / p95 / p99 + error rate + throughput). */
export const globalThresholds = {
  http_req_duration: ['p(50)<150', 'p(95)<500', 'p(99)<1000'],
  http_req_failed: ['rate<0.01'],
  http_reqs: ['rate>100'],
};

/** Explicit search SLO budget (filtered, geospatial, and empty-result queries). */
export const searchBudgetThresholds = {
  search_latency: ['p(50)<120', 'p(95)<350', 'p(99)<750'],
  property_search_errors: ['rate<0.005'],
};

/** Explicit booking SLO budget under contention. */
export const bookingBudgetThresholds = {
  booking_latency: ['p(50)<250', 'p(95)<800', 'p(99)<1500'],
  booking_errors: ['rate<0.05'],
};

/** Load test stages — ramp up, sustain, ramp down. */
export const loadTestStages = [
  { duration: '30s', target: 10 },   // warm-up
  { duration: '1m', target: 50 },    // ramp to 50 VUs
  { duration: '2m', target: 50 },    // sustain
  { duration: '30s', target: 0 },    // ramp down
];

/** Smoke test stages — minimal load to verify functionality. */
export const smokeTestStages = [
  { duration: '30s', target: 3 },
  { duration: '30s', target: 0 },
];

/** Stress test stages — push beyond normal capacity. */
export const stressTestStages = [
  { duration: '2m', target: 100 },
  { duration: '5m', target: 100 },
  { duration: '2m', target: 200 },
  { duration: '5m', target: 200 },
  { duration: '2m', target: 300 },
  { duration: '5m', target: 300 },
  { duration: '2m', target: 0 },
];
