const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

/**
 * Supported Stellar network identities. The backend is the single source of
 * truth for which network is active; the frontend only mirrors it so wallet
 * flows can verify the user's network matches before signing.
 */
export type StellarNetwork = 'testnet' | 'mainnet' | 'local';

export interface NetworkIdentity {
  network: StellarNetwork;
  networkPassphrase: string;
  rpcUrl: string;
  contractIds: string[];
}

const SUPPORTED_NETWORKS: readonly StellarNetwork[] = ['testnet', 'mainnet', 'local'];

const STELLAR_ADDRESS_PATTERN = /^[GC][A-Z2-7]{55}$/;
const CONTRACT_ID_PATTERN = /^C[A-Z2-7]{55}$/;

/**
 * Explicit error raised when the wallet's network does not match the network
 * the backend will submit transactions on. Payment/signing flows must refuse
 * to proceed when this is thrown.
 */
export class NetworkMismatchError extends Error {
  readonly expected: StellarNetwork;
  readonly actual: string;

  constructor(expected: StellarNetwork, actual: string) {
    super(
      `Network mismatch: backend expects "${expected}" but wallet is on "${actual}". ` +
        'Switch your wallet network before signing.',
    );
    this.name = 'NetworkMismatchError';
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Explicit error raised when the backend reports an invalid network
 * configuration (malformed contract ID or RPC endpoint).
 */
export class InvalidNetworkConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidNetworkConfigError';
  }
}

export function isValidContractId(value: unknown): value is string {
  return typeof value === 'string' && CONTRACT_ID_PATTERN.test(value);
}

export function isValidStellarAddress(value: unknown): value is string {
  return typeof value === 'string' && STELLAR_ADDRESS_PATTERN.test(value);
}

export function isValidRpcUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Validates a raw network identity payload returned by the backend. Throws an
 * explicit error when the network, RPC endpoint, or any contract ID is invalid
 * so misconfiguration surfaces immediately rather than at signing time.
 */
export function validateNetworkIdentity(raw: unknown): NetworkIdentity {
  if (!raw || typeof raw !== 'object') {
    throw new InvalidNetworkConfigError('Backend returned an empty network identity.');
  }

  const candidate = raw as Partial<NetworkIdentity>;

  if (
    typeof candidate.network !== 'string' ||
    !SUPPORTED_NETWORKS.includes(candidate.network as StellarNetwork)
  ) {
    throw new InvalidNetworkConfigError(
      `Unsupported Stellar network "${String(candidate.network)}". Expected one of: ${SUPPORTED_NETWORKS.join(', ')}.`,
    );
  }

  if (typeof candidate.networkPassphrase !== 'string' || candidate.networkPassphrase.trim() === '') {
    throw new InvalidNetworkConfigError('Missing Stellar network passphrase in backend configuration.');
  }

  if (!isValidRpcUrl(candidate.rpcUrl)) {
    throw new InvalidNetworkConfigError(
      `Malformed Stellar RPC endpoint "${String(candidate.rpcUrl)}".`,
    );
  }

  if (!Array.isArray(candidate.contractIds) || candidate.contractIds.length === 0) {
    throw new InvalidNetworkConfigError('Backend configuration is missing contract IDs.');
  }

  for (const contractId of candidate.contractIds) {
    if (!isValidContractId(contractId)) {
      throw new InvalidNetworkConfigError(
        `Malformed contract ID "${String(contractId)}". Contract IDs must be 56-character C... addresses.`,
      );
    }
  }

  return {
    network: candidate.network as StellarNetwork,
    networkPassphrase: candidate.networkPassphrase,
    rpcUrl: candidate.rpcUrl,
    contractIds: [...candidate.contractIds],
  };
}

let cachedNetworkIdentity: NetworkIdentity | null = null;
let inFlightNetworkIdentity: Promise<NetworkIdentity> | null = null;

/**
 * Fetches and caches the backend network identity. Concurrent callers share a
 * single request. Validation failures are not cached so a fixed backend can
 * recover without a page reload.
 */
export async function getNetworkIdentity(options: { forceRefresh?: boolean } = {}): Promise<NetworkIdentity> {
  if (cachedNetworkIdentity && !options.forceRefresh) {
    return cachedNetworkIdentity;
  }

  if (inFlightNetworkIdentity && !options.forceRefresh) {
    return inFlightNetworkIdentity;
  }

  const request = (async () => {
    const response = await fetch(`${API_URL}/api/network/identity`);
    if (!response.ok) {
      throw new InvalidNetworkConfigError(
        `Failed to load Stellar network identity from backend (status ${response.status}).`,
      );
    }
    const data = await response.json();
    const identity = validateNetworkIdentity(data);
    cachedNetworkIdentity = identity;
    return identity;
  })();

  inFlightNetworkIdentity = request;
  try {
    return await request;
  } finally {
    if (inFlightNetworkIdentity === request) {
      inFlightNetworkIdentity = null;
    }
  }
}

/** Clears the cached network identity (useful in tests or after config changes). */
export function resetNetworkIdentityCache(): void {
  cachedNetworkIdentity = null;
  inFlightNetworkIdentity = null;
}

/**
 * Verifies that the wallet's active network matches the backend network before
 * any signing or payment operation. Throws `NetworkMismatchError` on mismatch.
 */
export async function assertWalletNetworkMatches(walletNetwork: string): Promise<NetworkIdentity> {
  const identity = await getNetworkIdentity();
  const normalizedWalletNetwork = (walletNetwork || '').toLowerCase();
  if (normalizedWalletNetwork !== identity.network) {
    throw new NetworkMismatchError(identity.network, walletNetwork || 'unknown');
  }
  return identity;
}

/**
 * Guards a payment/signing operation: validates the backend network identity
 * and confirms the wallet network matches before invoking the operation.
 */
export async function withNetworkGuard<T>(
  walletNetwork: string,
  operation: (identity: NetworkIdentity) => Promise<T>,
): Promise<T> {
  const identity = await assertWalletNetworkMatches(walletNetwork);
  return operation(identity);
}

/**
 * Semantic status states shared across the design system.
 * These map to the semantic color tokens (success/warning/error/pending/focus)
 * and are always paired with a non-color cue (icon + label) in the UI so that
 * status remains understandable without color perception.
 */
export type BlockchainStatusState = 'success' | 'pending' | 'error';

/**
 * Non-color cues that accompany each status state. Consumers should render
 * these (icon name + human-readable label) alongside the semantic token so
 * state is communicated independently of color.
 */
export interface BlockchainStatusCue {
  /** Semantic token name, e.g. `--color-status-success`. */
  token: string;
  /** Icon identifier used by the shared icon set. */
  icon: 'check-circle' | 'clock' | 'alert-triangle';
  /** Human-readable label announced to assistive tech and shown in UI. */
  label: string;
}

export const BLOCKCHAIN_STATUS_CUES: Record<BlockchainStatusState, BlockchainStatusCue> = {
  success: {
    token: '--color-status-success',
    icon: 'check-circle',
    label: 'Verified',
  },
  pending: {
    token: '--color-status-pending',
    icon: 'clock',
    label: 'Verification pending',
  },
  error: {
    token: '--color-status-error',
    icon: 'alert-triangle',
    label: 'Verification failed',
  },
};

export interface BlockchainStatus {
  verified: boolean;
  hash: string | null;
  lastVerified: string | null;
  pending: boolean;
  failed?: boolean;
  failureReason?: string | null;
  /** Derived semantic state for consistent token + non-color cue rendering. */
  state: BlockchainStatusState;
  /** Non-color cue (icon + label + token) for the derived state. */
  cue: BlockchainStatusCue;
}

/**
 * Derives the semantic status state from the raw blockchain status payload.
 * Precedence: explicit failure > pending > verified success > error fallback.
 */
export function deriveBlockchainStatusState(
  status: Pick<BlockchainStatus, 'verified' | 'pending' | 'failed'>,
): BlockchainStatusState {
  if (status.failed) {
    return 'error';
  }
  if (status.pending) {
    return 'pending';
  }
  if (status.verified) {
    return 'success';
  }
  return 'error';
}

/**
 * Normalizes a raw API payload into a fully typed BlockchainStatus, ensuring
 * the semantic `state` and `cue` are always present.
 */
function normalizeBlockchainStatus(
  raw: Omit<BlockchainStatus, 'state' | 'cue'> & Partial<Pick<BlockchainStatus, 'state' | 'cue'>>,
): BlockchainStatus {
  const state = raw.state ?? deriveBlockchainStatusState(raw);
  return {
    ...raw,
    state,
    cue: raw.cue ?? BLOCKCHAIN_STATUS_CUES[state],
  };
}

export async function verifyProperty(propertyId: string): Promise<BlockchainStatus> {
  const response = await fetch(`${API_URL}/api/properties/${propertyId}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });

  if (!response.ok) {
    throw new Error('Failed to verify property');
  }

  const data = await response.json();
  return normalizeBlockchainStatus(data);
}

export async function getBlockchainStatus(propertyId: string): Promise<BlockchainStatus> {
  const response = await fetch(`${API_URL}/api/properties/${propertyId}/blockchain-status`);

  if (!response.ok) {
    throw new Error('Failed to fetch blockchain status');
  }

  const data = await response.json();
  return normalizeBlockchainStatus(data);
}