import { describe, expect, it } from 'bun:test';
import {
  assertNonProductionTarget,
  bookingBudgetThresholds,
  globalThresholds,
  searchBudgetThresholds,
  stagingDatasetSpec,
} from './config.js';

describe('k6 performance budgets & production target guard (#1225)', () => {
  it('defines p50, p95, p99, error-rate, and throughput thresholds', () => {
    expect(globalThresholds.http_req_duration).toContain('p(50)<150');
    expect(globalThresholds.http_req_duration).toContain('p(95)<500');
    expect(globalThresholds.http_req_duration).toContain('p(99)<1000');
    expect(globalThresholds.http_req_failed).toContain('rate<0.01');
    expect(globalThresholds.http_reqs).toContain('rate>100');

    expect(searchBudgetThresholds.search_latency).toContain('p(95)<350');
    expect(bookingBudgetThresholds.booking_latency).toContain('p(95)<800');
    expect(stagingDatasetSpec.properties).toBeGreaterThanOrEqual(1000);
  });

  it('rejects production targets by default and allows staging/localhost', () => {
    expect(() => assertNonProductionTarget('https://api.rentars.app', {})).toThrow(
      /Refusing to run k6/,
    );
    expect(() => assertNonProductionTarget('https://rentars.app', {})).toThrow(
      /Refusing to run k6/,
    );
    expect(() =>
      assertNonProductionTarget('http://localhost:3000', { NODE_ENV: 'production' }),
    ).toThrow(/Refusing to run k6/);

    expect(() =>
      assertNonProductionTarget('https://staging.rentars.app', {}),
    ).not.toThrow();
    expect(() => assertNonProductionTarget('http://localhost:3000', {})).not.toThrow();
    expect(() =>
      assertNonProductionTarget('https://api.rentars.app', {
        ALLOW_PROD_PERF_TARGET: 'true',
      }),
    ).not.toThrow();
  });
});
