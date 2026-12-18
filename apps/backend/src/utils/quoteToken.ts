/**
 * Signed price-quote tokens (#754).
 *
 * A quote token binds an authoritative total to the exact inputs it was computed
 * for (listing, dates, listing version) and expires. Booking creation verifies the
 * token before reserving dates, so the amount a tenant confirms cannot drift from
 * the amount the server charges.
 *
 * Tokens are only issued when QUOTE_SIGNING_SECRET is configured. Without it,
 * booking still re-prices server-side; the token is an additional binding.
 */

import { createHmac, timingSafeEqual } from 'crypto';

export interface QuoteTokenClaims {
  /** Property ID the quote was computed for. */
  pid: string;
  /** Normalised check-in instant (ISO 8601). */
  ci: string;
  /** Normalised check-out instant (ISO 8601). */
  co: string;
  /** Total the tenant is charged, in dollars, rounded to cents. */
  tot: number;
  /** Listing version: the property's updated_at when the quote was computed. */
  ver: string;
  /**
   * Fingerprint of the nightly prices and applied rules for the stay (#926). Absent on
   * tokens issued before it was added, in which case the check is skipped.
   */
  qv?: string;
  /** Stable quote identifier; echoed back by the client when accepting the quote. */
  qid?: string;
  /** Expiry instant (ISO 8601). */
  exp: string;
  /** Guest count the quote was issued for; absent on tokens issued without occupancy. */
  gc?: number;
  /**
   * Exchange-rate freshness metadata (#955). Payment-critical quotes must be
   * computed from a rate that is within the approved freshness threshold; the
   * timestamp is bound into the token so a stale or indicative rate can never be
   * silently locked into a charge.
   */
  rate?: QuoteRateMetadata;
}

/** Freshness classification of the exchange rate used to compute a quote. */
export type RateFreshness = 'fresh' | 'stale' | 'indicative';

export interface QuoteRateMetadata {
  /** Instant the exchange rate was last fetched/validated (ISO 8601). */
  asOf: string;
  /** Freshness classification at quote time. */
  freshness: RateFreshness;
  /** Age of the rate in seconds at quote time. */
  ageSeconds: number;
}

/** Default maximum age (seconds) of an exchange rate allowed in a payment quote. */
export const DEFAULT_MAX_RATE_AGE_SECONDS = 15 * 60;

/** Thrown when a payment quote cannot be signed because the rate is not fresh enough. */
export class StaleRateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleRateError';
  }
}

function maxRateAgeSeconds(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) return override;
  const raw = process.env.QUOTE_MAX_RATE_AGE_SECONDS;
  const parsed = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_RATE_AGE_SECONDS;
}

/**
 * Validate that rate metadata satisfies the approved freshness threshold for a
 * payment-critical quote. Throws {@link StaleRateError} when the rate is missing,
 * indicative, unparseable, or older than the threshold.
 */
export function assertFreshRateForQuote(
  rate: QuoteRateMetadata | undefined,
  maxAgeSeconds: number = maxRateAgeSeconds(),
): QuoteRateMetadata {
  if (!rate) {
    throw new StaleRateError('Quote requires exchange-rate freshness metadata');
  }
  if (rate.freshness !== 'fresh') {
    throw new StaleRateError(`Quote requires a fresh exchange rate (got ${rate.freshness})`);
  }
  const asOfMs = Date.parse(rate.asOf);
  if (!Number.isFinite(asOfMs)) {
    throw new StaleRateError('Quote exchange-rate timestamp is invalid');
  }
  const ageSeconds = Math.max(0, (Date.now() - asOfMs) / 1000);
  if (ageSeconds > maxAgeSeconds) {
    throw new StaleRateError(
      `Quote exchange rate is stale (${Math.round(ageSeconds)}s > ${maxAgeSeconds}s)`,
    );
  }
  return { ...rate, ageSeconds };
}

function sign(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

/**
 * Produce a `<payload>.<signature>` token, or null when no signing secret is set.
 */
export function signQuoteToken(
  claims: QuoteTokenClaims,
  secret: string = process.env.QUOTE_SIGNING_SECRET ?? '',
  options: { maxRateAgeSeconds?: number } = {},
): string | null {
  if (!secret) return null;
  const rate = assertFreshRateForQuote(claims.rate, maxRateAgeSeconds(options.maxRateAgeSeconds));
  const body = Buffer.from(JSON.stringify({ ...claims, rate }), 'utf8').toString('base64url');
  return `${body}.${sign(body, secret)}`;
}

/**
 * Verify a token's signature and decode its claims.
 *
 * @returns The claims when the signature is valid, otherwise null. Expiry and
 *          input matching are the caller's responsibility.
 */
export function verifyQuoteToken(
  token: string,
  secret: string = process.env.QUOTE_SIGNING_SECRET ?? '',
): QuoteTokenClaims | null {
  if (!secret || typeof token !== 'string') return null;

  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, signature] = parts;

  const expected = Buffer.from(sign(body, secret), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as QuoteTokenClaims;
  } catch {
    return null;
  }
}

/**
 * Verify a token and additionally require that its bound exchange-rate metadata
 * still satisfies the approved freshness threshold. Used by payment-critical
 * paths so an expired rate cannot be honoured even if the token itself is valid.
 */
export function verifyFreshQuoteToken(
  token: string,
  secret: string = process.env.QUOTE_SIGNING_SECRET ?? '',
  options: { maxRateAgeSeconds?: number } = {},
): QuoteTokenClaims | null {
  const claims = verifyQuoteToken(token, secret);
  if (!claims) return null;
  try {
    assertFreshRateForQuote(claims.rate, maxRateAgeSeconds(options.maxRateAgeSeconds));
  } catch {
    return null;
  }
  return claims;
}
