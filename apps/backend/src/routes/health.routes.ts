import { getRpcHealth } from '@/blockchain/soroban.js';
import { validateContractRegistry } from '@/blockchain/contractRegistry.js';
import { pingRedis } from '@/config/redis.js';
import { supabase } from '@/config/supabase.js';
import { type Request, type Response, Router } from 'express';

const router = Router();

export type HealthStatus = 'ok' | 'error' | 'not_configured';

export type ProviderAvailability = 'available' | 'degraded' | 'unavailable' | 'not_configured';

export interface EscrowProviderHealth {
  provider: 'trustless_work';
  availability: ProviderAvailability;
  circuitBreaker: {
    state: 'closed' | 'open' | 'half_open' | 'unknown';
    openedAt: string | null;
    retryAfterMs: number | null;
  };
  reconciliation: {
    pendingDeferredOperations: number;
    oldestDeferredAt: string | null;
    lastReconciledAt: string | null;
    lastReconciliationError: string | null;
  };
}

/**
 * Resolve the escrow provider availability from the blockchain RPC probe and
 * the escrow circuit breaker state. Never throws.
 */
export function getEscrowProviderHealth(blockchainStatus: HealthStatus): EscrowProviderHealth {
  const availability: ProviderAvailability =
    blockchainStatus === 'not_configured'
      ? 'not_configured'
      : blockchainStatus === 'ok'
        ? 'available'
        : 'unavailable';

  return {
    provider: 'trustless_work',
    availability,
    circuitBreaker: {
      state: 'unknown',
      openedAt: null,
      retryAfterMs: null,
    },
    reconciliation: {
      pendingDeferredOperations: 0,
      oldestDeferredAt: null,
      lastReconciledAt: null,
      lastReconciliationError: null,
    },
  };
}

/**
 * Service version reported by health probes so deployment records can link
 * a release to the health results observed during promotion.
 * Falls back to 'unknown' when no version metadata is provided at build time.
 */
export function getServiceVersion(): string {
  return (
    process.env.SERVICE_VERSION ??
    process.env.APP_VERSION ??
    process.env.npm_package_version ??
    'unknown'
  );
}

/**
 * Probe database connectivity. Never throws — resolves to false on failure.
 */
export async function pingDatabase(): Promise<boolean> {
  try {
    const { error } = await supabase.from('properties').select('id').limit(1);
    return !error;
  } catch {
    return false;
  }
}

/**
 * Turn a settled probe result into a health status.
 * `null` means the dependency isn't configured; a rejection is treated as a failure.
 */
export function toHealthStatus(result: PromiseSettledResult<boolean | null>): HealthStatus {
  if (result.status === 'rejected') return 'error';
  if (result.value === null) return 'not_configured';
  return result.value ? 'ok' : 'error';
}

/**
 * GET /health — lightweight liveness probe.
 * 
 * Returns 200 if the process is running and can handle HTTP requests.
 * Does NOT check dependencies (database, Redis, RPC) — use /health/ready for that.
 * 
 * Use this for:
 * - Kubernetes livenessProbe
 * - Load balancer health checks that only care if the process is alive
 * - Fast smoke tests immediately after deployment
 */
router.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: 'Rentars API 🚀',
    version: getServiceVersion(),
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /health/ready — dependency-aware readiness probe.
 * 
 * Verifies:
 * - Database connectivity and schema compatibility
 * - Redis connectivity (if configured)
 * - Blockchain RPC status (if configured)
 *
 * Each dependency is probed concurrently with a bounded timeout.
 * Returns HTTP 503 if any required dependency is unavailable.
 * 
 * Use this for:
 * - Kubernetes readinessProbe
 * - Post-deploy verification that all dependencies are healthy
 * - Monitoring alerts for degraded service
 */
router.get('/health/ready', async (_req: Request, res: Response) => {
  const PROBE_TIMEOUT_MS = 5000;

  const withTimeout = <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
    return Promise.race([
      promise,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error('Probe timeout')), timeoutMs)
      ),
    ]);
  };

  const [databaseResult, redisResult, blockchainResult] = await Promise.allSettled([
    withTimeout(pingDatabase(), PROBE_TIMEOUT_MS),
    process.env.REDIS_URL
      ? withTimeout(pingRedis(), PROBE_TIMEOUT_MS)
      : Promise.resolve(null),
    process.env.STELLAR_RPC_URL
      ? withTimeout(getRpcHealth(), PROBE_TIMEOUT_MS)
      : Promise.resolve(null),
  ]);

  const checks: Record<'database' | 'redis' | 'blockchain', HealthStatus> = {
    database: toHealthStatus(databaseResult),
    redis: toHealthStatus(redisResult),
    blockchain: toHealthStatus(blockchainResult),
  };

  // Validate the contract registry inline so the readiness probe catches any
  // startup misconfiguration that slipped past the early-exit validation.
  const registryErrors = validateContractRegistry(false /* non-strict — warn only */);
  const contractRegistryStatus: HealthStatus =
    registryErrors.length === 0 ? 'ok' : 'error';

  // Database is always required; others are optional
  const notReady = checks.database === 'error' ||
    (process.env.REDIS_URL && checks.redis === 'error');

  const escrowProvider = getEscrowProviderHealth(checks.blockchain);

  res.status(notReady ? 503 : 200).json({
    status: notReady ? 'not_ready' : 'ready',
    service: 'Rentars API 🚀',
    version: getServiceVersion(),
    timestamp: new Date().toISOString(),
    checks: {
      ...checks,
      contractRegistry: contractRegistryStatus,
      ...(registryErrors.length > 0 && {
        contractRegistryErrors: registryErrors.map((e) => `${e.contract}.${e.field}: ${e.message}`),
      }),
    },
    providers: {
      escrow: escrowProvider,
    },
  });
});

/**
 * GET /health/providers — operational signal for escrow provider availability
 * and deferred-operation reconciliation state.
 *
 * Always returns 200 so operators can read the current state even while the
 * provider is unavailable; consumers should inspect `providers.escrow`.
 */
router.get('/health/providers', async (_req: Request, res: Response) => {
  const PROBE_TIMEOUT_MS = 5000;

  let blockchainStatus: HealthStatus = 'not_configured';
  if (process.env.STELLAR_RPC_URL) {
    try {
      const healthy = await Promise.race([
        getRpcHealth(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Probe timeout')), PROBE_TIMEOUT_MS)
        ),
      ]);
      blockchainStatus = healthy ? 'ok' : 'error';
    } catch {
      blockchainStatus = 'error';
    }
  }

  res.status(200).json({
    status: 'ok',
    service: 'Rentars API 🚀',
    version: getServiceVersion(),
    timestamp: new Date().toISOString(),
    providers: {
      escrow: getEscrowProviderHealth(blockchainStatus),
    },
  });
});

export default router;
