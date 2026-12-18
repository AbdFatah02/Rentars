import { Networks, StrKey } from '@stellar/stellar-sdk';

export type StellarNetworkName = 'testnet' | 'mainnet' | 'futurenet' | 'local';

export interface StellarNetworkConfig {
  name: StellarNetworkName;
  passphrase: string;
  rpcUrl: string;
  contracts: {
    propertyListing: string;
    booking: string;
    review: string;
  };
}

export interface StellarNetworkIdentity {
  name: StellarNetworkName;
  passphrase: string;
  rpcUrl: string;
}

const SUPPORTED_NETWORKS: Record<StellarNetworkName, string> = {
  testnet: Networks.TESTNET,
  mainnet: Networks.PUBLIC,
  futurenet: Networks.FUTURENET,
  local: 'Standalone Network ; February 2017',
};

const NETWORK_ALIASES: Record<string, StellarNetworkName> = {
  testnet: 'testnet',
  'stellar-testnet': 'testnet',
  mainnet: 'mainnet',
  public: 'mainnet',
  'stellar-public': 'mainnet',
  futurenet: 'futurenet',
  local: 'local',
  standalone: 'local',
  'local-dev': 'local',
  development: 'local',
};

const DEFAULT_RPC_URLS: Record<StellarNetworkName, string> = {
  testnet: 'https://soroban-testnet.stellar.org',
  mainnet: 'https://soroban.stellar.org',
  futurenet: 'https://rpc-futurenet.stellar.org',
  local: 'http://localhost:8000/soroban/rpc',
};

/**
 * Normalize a network name (or alias) into a supported network name.
 * Returns null when the value is not recognized.
 */
export function normalizeNetworkName(
  value: string | undefined | null,
): StellarNetworkName | null {
  if (!value) return null;
  const key = value.trim().toLowerCase();
  return NETWORK_ALIASES[key] ?? null;
}

/**
 * Resolve the configured network name from the passphrase. Returns null when
 * the passphrase does not match any supported network.
 */
export function resolveNetworkName(
  passphrase: string = NETWORK_PASSPHRASE,
): StellarNetworkName | null {
  const entry = (Object.entries(SUPPORTED_NETWORKS) as [
    StellarNetworkName,
    string,
  ][]).find(([, value]) => value === passphrase);
  return entry ? entry[0] : null;
}

/**
 * Resolve the passphrase for a supported network name.
 */
export function getPassphraseForNetwork(name: StellarNetworkName): string {
  return SUPPORTED_NETWORKS[name];
}

/**
 * Explicit local-development configuration path. Enabled when
 * STELLAR_NETWORK is "local"/"standalone"/"local-dev" or when
 * STELLAR_LOCAL_DEV=true.
 */
export const LOCAL_DEV_MODE =
  process.env.STELLAR_LOCAL_DEV === 'true' ||
  normalizeNetworkName(process.env.STELLAR_NETWORK) === 'local';

const EXPLICIT_NETWORK_NAME = normalizeNetworkName(process.env.STELLAR_NETWORK);

/**
 * Resolve the active network name from STELLAR_NETWORK (preferred) or from the
 * configured passphrase. Returns null when neither yields a supported network.
 */
export function resolveConfiguredNetworkName(): StellarNetworkName | null {
  if (EXPLICIT_NETWORK_NAME) return EXPLICIT_NETWORK_NAME;
  return resolveNetworkName(process.env.STELLAR_NETWORK_PASSPHRASE ?? '');
}

const RESOLVED_NETWORK_NAME = resolveConfiguredNetworkName();

export const STELLAR_RPC_URL =
  process.env.STELLAR_RPC_URL ??
  (RESOLVED_NETWORK_NAME ? DEFAULT_RPC_URLS[RESOLVED_NETWORK_NAME] : '') ??
  '';

export const NETWORK_PASSPHRASE =
  process.env.STELLAR_NETWORK_PASSPHRASE ??
  (RESOLVED_NETWORK_NAME
    ? SUPPORTED_NETWORKS[RESOLVED_NETWORK_NAME]
    : Networks.TESTNET);

export const PROPERTY_LISTING_CONTRACT_ID =
  process.env.PROPERTY_LISTING_CONTRACT_ID ?? '';

export const BOOKING_CONTRACT_ID = process.env.BOOKING_CONTRACT_ID ?? '';

export const REVIEW_CONTRACT_ID = process.env.REVIEW_CONTRACT_ID ?? '';

export const STELLAR_SOURCE_ACCOUNT =
  process.env.STELLAR_SOURCE_ACCOUNT ??
  'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN';

export const STELLAR_ADMIN_SECRET = process.env.STELLAR_ADMIN_SECRET ?? '';

export const BASE_FEE = process.env.STELLAR_BASE_FEE ?? '100';

export const BLOCKCHAIN_FEATURES_ENABLED =
  process.env.BLOCKCHAIN_FEATURES_ENABLED === 'true';

/**
 * Path or URL to the signed deployment manifest describing the deployed
 * contract IDs, network, source commit and artifact hashes for this release.
 */
export const DEPLOYMENT_MANIFEST_PATH =
  process.env.DEPLOYMENT_MANIFEST_PATH ?? '';

/**
 * Network the deployment manifest is expected to describe (e.g. "testnet").
 * When set, the manifest must match this network.
 */
export const DEPLOYMENT_MANIFEST_NETWORK =
  process.env.DEPLOYMENT_MANIFEST_NETWORK ?? '';

/**
 * When true, backend startup verifies that the configured contract IDs match
 * the deployment manifest (if one is available) and fails on mismatch.
 */
export const VERIFY_DEPLOYMENT_MANIFEST_ON_STARTUP =
  process.env.VERIFY_DEPLOYMENT_MANIFEST_ON_STARTUP === 'true';

/**
 * Single source of truth for the active Stellar network configuration.
 * Throws when the configured passphrase is not a supported network so that
 * callers fail fast instead of signing on an unexpected network.
 */
export function getNetworkConfig(): StellarNetworkConfig {
  const name = resolveNetworkName(NETWORK_PASSPHRASE);
  if (!name) {
    throw new Error(
      `Unsupported Stellar network passphrase: ${NETWORK_PASSPHRASE}`,
    );
  }
  if (EXPLICIT_NETWORK_NAME && EXPLICIT_NETWORK_NAME !== name) {
    throw new Error(
      `STELLAR_NETWORK ("${EXPLICIT_NETWORK_NAME}") does not match STELLAR_NETWORK_PASSPHRASE network ("${name}")`,
    );
  }
  return {
    name,
    passphrase: NETWORK_PASSPHRASE,
    rpcUrl: STELLAR_RPC_URL,
    contracts: {
      propertyListing: PROPERTY_LISTING_CONTRACT_ID,
      booking: BOOKING_CONTRACT_ID,
      review: REVIEW_CONTRACT_ID,
    },
  };
}

/**
 * Lightweight network identity returned to clients (e.g. the frontend) so the
 * wallet can verify it is on the same network before signing.
 */
export function getNetworkIdentity(): StellarNetworkIdentity {
  const config = getNetworkConfig();
  return {
    name: config.name,
    passphrase: config.passphrase,
    rpcUrl: config.rpcUrl,
  };
}

/**
 * Compare a wallet-provided network (name or passphrase) against the backend
 * network. Returns a structured result rather than throwing so callers can
 * surface safe guidance to the user.
 */
export function compareWalletNetwork(walletNetwork: string): {
  matches: boolean;
  backendNetwork: StellarNetworkName | null;
  walletNetwork: string;
  message?: string;
} {
  const backendNetwork = resolveNetworkName();
  const normalized = (walletNetwork ?? '').trim();
  const walletName =
    resolveNetworkName(normalized) ??
    normalizeNetworkName(normalized) ??
    (normalized.toLowerCase() as StellarNetworkName);
  const matches = backendNetwork !== null && walletName === backendNetwork;
  return {
    matches,
    backendNetwork,
    walletNetwork: normalized,
    message: matches
      ? undefined
      : `Wallet network "${normalized}" does not match backend network "${backendNetwork ?? 'unknown'}". Switch your wallet network before signing.`,
  };
}

/**
 * Guard used by payment/wallet flows: refuses the operation when the wallet
 * network does not match the backend network.
 */
export function assertWalletNetworkMatches(walletNetwork: string): void {
  const result = compareWalletNetwork(walletNetwork);
  if (!result.matches) {
    throw new Error(
      result.message ??
        `Wallet network "${result.walletNetwork}" does not match backend network "${result.backendNetwork ?? 'unknown'}"`,
    );
  }
}

interface ConfigValidationError {
  field: string;
  message: string;
}

function isValidContractId(id: string): boolean {
  if (!id) return false;
  try {
    return StrKey.isValidContract(id);
  } catch {
    return false;
  }
}

function isValidAccountId(id: string): boolean {
  if (!id) return false;
  try {
    return StrKey.isValidEd25519PublicKey(id);
  } catch {
    return false;
  }
}

function isValidSecret(id: string): boolean {
  if (!id) return false;
  try {
    return StrKey.isValidEd25519SecretSeed(id);
  } catch {
    return false;
  }
}

function isValidUrl(url: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isManifestLocationValid(location: string): boolean {
  if (!location) return false;
  if (location.startsWith('http://') || location.startsWith('https://')) {
    return isValidUrl(location);
  }
  // Treat anything else as a filesystem path.
  return location.trim().length > 0;
}

export function validateBlockchainConfig(): ConfigValidationError[] {
  const errors: ConfigValidationError[] = [];

  if (!isValidUrl(STELLAR_RPC_URL)) {
    errors.push({
      field: 'STELLAR_RPC_URL',
      message: `Invalid RPC URL: ${STELLAR_RPC_URL || '(empty)'}`,
    });
  }

  if (!NETWORK_PASSPHRASE) {
    errors.push({
      field: 'STELLAR_NETWORK_PASSPHRASE',
      message: 'Network passphrase is required',
    });
  } else if (!resolveNetworkName(NETWORK_PASSPHRASE)) {
    errors.push({
      field: 'STELLAR_NETWORK_PASSPHRASE',
      message: `Unsupported network passphrase: ${NETWORK_PASSPHRASE}`,
    });
  }

  if (process.env.STELLAR_NETWORK && !EXPLICIT_NETWORK_NAME) {
    errors.push({
      field: 'STELLAR_NETWORK',
      message: `Unsupported network name: ${process.env.STELLAR_NETWORK}`,
    });
  }

  if (
    EXPLICIT_NETWORK_NAME &&
    NETWORK_PASSPHRASE &&
    resolveNetworkName(NETWORK_PASSPHRASE) &&
    EXPLICIT_NETWORK_NAME !== resolveNetworkName(NETWORK_PASSPHRASE)
  ) {
    errors.push({
      field: 'STELLAR_NETWORK',
      message: `STELLAR_NETWORK ("${EXPLICIT_NETWORK_NAME}") does not match STELLAR_NETWORK_PASSPHRASE network ("${resolveNetworkName(NETWORK_PASSPHRASE)}")`,
    });
  }

  if (STELLAR_SOURCE_ACCOUNT && !isValidAccountId(STELLAR_SOURCE_ACCOUNT)) {
    errors.push({
      field: 'STELLAR_SOURCE_ACCOUNT',
      message: `Invalid Stellar account address: ${STELLAR_SOURCE_ACCOUNT}`,
    });
  }

  if (BLOCKCHAIN_FEATURES_ENABLED) {
    if (!isValidContractId(PROPERTY_LISTING_CONTRACT_ID)) {
      errors.push({
        field: 'PROPERTY_LISTING_CONTRACT_ID',
        message: `Invalid or missing contract ID: ${PROPERTY_LISTING_CONTRACT_ID || '(empty)'}`,
      });
    }

    if (!isValidContractId(BOOKING_CONTRACT_ID)) {
      errors.push({
        field: 'BOOKING_CONTRACT_ID',
        message: `Invalid or missing contract ID: ${BOOKING_CONTRACT_ID || '(empty)'}`,
      });
    }

    if (!isValidContractId(REVIEW_CONTRACT_ID)) {
      errors.push({
        field: 'REVIEW_CONTRACT_ID',
        message: `Invalid or missing contract ID: ${REVIEW_CONTRACT_ID || '(empty)'}`,
      });
    }

    if (!STELLAR_ADMIN_SECRET) {
      errors.push({
        field: 'STELLAR_ADMIN_SECRET',
        message: 'Admin secret key is required when blockchain features are enabled',
      });
    } else if (!isValidSecret(STELLAR_ADMIN_SECRET)) {
      errors.push({
        field: 'STELLAR_ADMIN_SECRET',
        message: 'Admin secret key is malformed',
      });
    }
  }

  if (VERIFY_DEPLOYMENT_MANIFEST_ON_STARTUP) {
    if (!DEPLOYMENT_MANIFEST_PATH) {
      errors.push({
        field: 'DEPLOYMENT_MANIFEST_PATH',
        message:
          'DEPLOYMENT_MANIFEST_PATH is required when VERIFY_DEPLOYMENT_MANIFEST_ON_STARTUP is enabled',
      });
    } else if (!isManifestLocationValid(DEPLOYMENT_MANIFEST_PATH)) {
      errors.push({
        field: 'DEPLOYMENT_MANIFEST_PATH',
        message: `Invalid deployment manifest location: ${DEPLOYMENT_MANIFEST_PATH}`,
      });
    }

    if (!DEPLOYMENT_MANIFEST_NETWORK) {
      errors.push({
        field: 'DEPLOYMENT_MANIFEST_NETWORK',
        message:
          'DEPLOYMENT_MANIFEST_NETWORK is required when VERIFY_DEPLOYMENT_MANIFEST_ON_STARTUP is enabled',
      });
    } else {
      const manifestNetwork = normalizeNetworkName(DEPLOYMENT_MANIFEST_NETWORK);
      const activeNetwork = resolveNetworkName(NETWORK_PASSPHRASE);
      if (!manifestNetwork) {
        errors.push({
          field: 'DEPLOYMENT_MANIFEST_NETWORK',
          message: `Unsupported deployment manifest network: ${DEPLOYMENT_MANIFEST_NETWORK}`,
        });
      } else if (activeNetwork && manifestNetwork !== activeNetwork) {
        errors.push({
          field: 'DEPLOYMENT_MANIFEST_NETWORK',
          message: `Deployment manifest network ("${manifestNetwork}") does not match active network ("${activeNetwork}")`,
        });
      }
    }
  }

  return errors;
}

/**
 * Fail fast at startup when the blockchain configuration is invalid.
 */
export function assertBlockchainConfig(): void {
  const errors = validateBlockchainConfig();
  if (errors.length > 0) {
    throw new Error(
      `Invalid blockchain configuration: ${errors
        .map((e) => `${e.field}: ${e.message}`)
        .join('; ')}`,
    );
  }
}