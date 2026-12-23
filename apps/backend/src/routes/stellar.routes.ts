/**
 * Stellar network routes.
 *
 * GET /api/v1/stellar/network    — return active network identity (no auth required)
 * GET /api/v1/stellar/contracts  — return public contract registry metadata (no auth required)
 *
 * These endpoints are intentionally unauthenticated: the network and contract
 * IDs the app uses are not secrets, and the frontend needs them before a wallet
 * is connected.
 *
 * Both endpoints are backed by the centralized network configuration so that
 * the frontend always receives the single supported environment contract. If
 * the configuration is invalid (missing contract IDs, malformed RPC URL, or a
 * network/passphrase mismatch), the endpoints fail with an explicit error
 * instead of serving stale or hardcoded defaults.
 */

import { Router } from 'express';
import { getNetworkIdentity } from '@/controllers/network.controller.js';
import { getPublicContractInfo } from '@/blockchain/contractRegistry.js';
import { getValidatedNetworkConfig } from '@/config/network.config.js';
import type { Request, Response } from 'express';

const router = Router();

/**
 * GET /api/v1/stellar/network
 *
 * Returns { network, passphrase, rpcUrl } so clients can cross-check their
 * wallet network against the backend before signing any transaction.
 */
router.get('/network', getNetworkIdentity);

/**
 * GET /api/v1/stellar/contracts
 *
 * Returns the public contract registry: all deployed contract IDs, ABI
 * versions, WASM hashes, and compatible app ranges.
 *
 * Operators can call this endpoint to confirm which contract version is
 * live without needing access to the server environment.
 */
router.get('/contracts', (_req: Request, res: Response) => {
  try {
    // Validate the centralized configuration before serving the registry so a
    // misconfigured deployment fails loudly rather than exposing invalid IDs.
    const config = getValidatedNetworkConfig();

    res.json({
      network: config.network,
      contracts: getPublicContractInfo(),
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Invalid Stellar network configuration';

    res.status(503).json({
      error: 'STELLAR_CONFIG_INVALID',
      message,
    });
  }
});

export default router;