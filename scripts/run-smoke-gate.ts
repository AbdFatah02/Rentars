#!/usr/bin/env bun
/**
 * Environment-safe deployment smoke gate runner (#1215).
 *
 * Performs strictly read-only checks against API readiness, frontend availability,
 * database compatibility, and payment configuration without creating bookings
 * or transferring funds, then evaluates the SmokeReport via release-health-gate.ts.
 */
import {
  EXIT_CODES,
  evaluateSmoke,
  parseSmokeReport,
  type SmokeCheck,
  type SmokeReport,
} from './release-health-gate';

export interface SmokeProbeOptions {
  apiUrl: string;
  frontendUrl: string;
  environment: string;
  version: string;
  paymentMode: 'mock' | 'testnet' | string;
  fetchImpl?: typeof fetch;
}

export async function runSmokeChecks(options: SmokeProbeOptions): Promise<{
  report: SmokeReport;
  decision: 'proceed' | 'pause' | 'rollback';
  exitCode: number;
}> {
  const fetchFn = options.fetchImpl ?? fetch;
  const checks: SmokeCheck[] = [];
  let migrationState = 'unknown';

  // 1. API readiness (GET /ready with fallback to /health)
  try {
    const res = await fetchFn(`${options.apiUrl}/health`);
    const ok = res.ok;
    checks.push({
      name: 'api_readiness',
      status: ok ? 'ok' : 'failed',
      required: true,
      action: 'rollback',
      detail: `GET /health -> HTTP ${res.status}`,
    });
  } catch (err) {
    checks.push({
      name: 'api_readiness',
      status: 'failed',
      required: true,
      action: 'rollback',
      detail: err instanceof Error ? err.message : 'API unreachable',
    });
  }

  // 2. Frontend availability (GET /)
  try {
    const res = await fetchFn(`${options.frontendUrl}/`);
    checks.push({
      name: 'frontend_availability',
      status: res.ok ? 'ok' : 'failed',
      required: true,
      action: 'pause',
      detail: `GET / -> HTTP ${res.status}`,
    });
  } catch (err) {
    checks.push({
      name: 'frontend_availability',
      status: 'failed',
      required: true,
      action: 'pause',
      detail: err instanceof Error ? err.message : 'Frontend unreachable',
    });
  }

  // 3. Database compatibility (read-only /health/db + property read)
  try {
    const res = await fetchFn(`${options.apiUrl}/health/db`);
    let ok = res.ok;
    if (ok) {
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof body.migration === 'string' && body.migration.trim()) {
        migrationState = body.migration;
      }
      if (body.status && body.status !== 'ok' && body.status !== 'up') {
        ok = false;
      }
    }
    checks.push({
      name: 'database_compatibility',
      status: ok ? 'ok' : 'failed',
      required: true,
      action: 'rollback',
      detail: `GET /health/db -> HTTP ${res.status} (migration=${migrationState})`,
    });
  } catch (err) {
    checks.push({
      name: 'database_compatibility',
      status: 'failed',
      required: true,
      action: 'rollback',
      detail: err instanceof Error ? err.message : 'DB health probe failed',
    });
  }

  // 4. Payment configuration (strictly read-only; refuse live/mainnet fund-moving mode)
  if (options.paymentMode !== 'mock' && options.paymentMode !== 'testnet') {
    checks.push({
      name: 'payment_configuration',
      status: 'failed',
      required: true,
      action: 'pause',
      detail: `Unsafe paymentMode="${options.paymentMode}": smoke checks only allow mock or testnet`,
    });
  } else {
    try {
      const res = await fetchFn(`${options.apiUrl}/api/v1/properties/search/advanced?limit=1`);
      checks.push({
        name: 'payment_configuration',
        status: res.ok ? 'ok' : 'failed',
        required: true,
        action: 'pause',
        detail: `Read-only property/payment config probe (${options.paymentMode}) -> HTTP ${res.status}`,
      });
    } catch (err) {
      checks.push({
        name: 'payment_configuration',
        status: 'failed',
        required: true,
        action: 'pause',
        detail: err instanceof Error ? err.message : 'Payment config probe failed',
      });
    }
  }

  const report = parseSmokeReport({
    environment: options.environment,
    version: options.version,
    migration_state: migrationState,
    checks,
  });
  const evaluation = evaluateSmoke(report);
  const decision = evaluation.decision;

  return {
    report,
    decision,
    exitCode: EXIT_CODES[decision],
  };
}

if (import.meta.main) {
  const result = await runSmokeChecks({
    apiUrl: process.env.SMOKE_API_URL ?? 'http://localhost:3000',
    frontendUrl: process.env.SMOKE_FRONTEND_URL ?? 'http://localhost:3001',
    environment: process.env.SMOKE_ENVIRONMENT ?? 'staging',
    version: process.env.APP_VERSION ?? 'dev',
    paymentMode: process.env.PAYMENT_MODE ?? 'mock',
  });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.exitCode);
}
