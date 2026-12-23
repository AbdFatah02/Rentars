import { describe, expect, it } from 'bun:test';
import { runSmokeChecks } from './run-smoke-gate';

describe('deployment smoke gate runner (#1215)', () => {
  it('proceeds and records version + migration_state when all read-only probes pass', async () => {
    const fakeFetch = (async (url: string) => {
      if (url.endsWith('/health/db')) {
        return new Response(JSON.stringify({ status: 'ok', migration: '009_payment_escrow_reconciliation' }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    }) as typeof fetch;

    const result = await runSmokeChecks({
      apiUrl: 'http://api:3000',
      frontendUrl: 'http://web:3001',
      environment: 'staging',
      version: 'v1.2.3',
      paymentMode: 'testnet',
      fetchImpl: fakeFetch,
    });

    expect(result.decision).toBe('proceed');
    expect(result.exitCode).toBe(0);
    expect(result.report.version).toBe('v1.2.3');
    expect(result.report.migration_state).toBe('009_payment_escrow_reconciliation');
    expect(result.report.checks).toHaveLength(4);
  });

  it('triggers rollback (exit 20) when database compatibility probe fails', async () => {
    const fakeFetch = (async (url: string) => {
      if (url.endsWith('/health/db')) {
        return new Response(JSON.stringify({ status: 'down' }), { status: 503 });
      }
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    }) as typeof fetch;

    const result = await runSmokeChecks({
      apiUrl: 'http://api:3000',
      frontendUrl: 'http://web:3001',
      environment: 'production',
      version: 'v1.2.4',
      paymentMode: 'mock',
      fetchImpl: fakeFetch,
    });

    expect(result.decision).toBe('rollback');
    expect(result.exitCode).toBe(20);
  });

  it('blocks promotion (exit 10) when paymentMode is not mock/testnet', async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })) as typeof fetch;

    const result = await runSmokeChecks({
      apiUrl: 'http://api:3000',
      frontendUrl: 'http://web:3001',
      environment: 'production',
      version: 'v1.2.5',
      paymentMode: 'mainnet',
      fetchImpl: fakeFetch,
    });

    expect(result.decision).toBe('pause');
    expect(result.exitCode).toBe(10);
  });
});
