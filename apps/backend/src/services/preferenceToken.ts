/**
 * Preference token service.
 *
 * Issues and verifies short-lived, signed JWT tokens that encode a user ID.
 * These tokens let recipients manage their notification preferences (or
 * unsubscribe) from an email link without needing to log in.
 *
 * Token lifetime: 30 days (configurable via PREF_TOKEN_TTL_DAYS env var).
 * Signing key   : PREF_TOKEN_SECRET env var; falls back to JWT_SECRET.
 *
 * Usage:
 *   const token = generatePreferenceToken('user-uuid');
 *   const url   = buildPreferenceUrl(token);
 *
 *   const userId = verifyPreferenceToken(token); // null if invalid/expired
 */

import jwt from 'jsonwebtoken';
import crypto from 'crypto';

function getTTLDays(): number {
  const defaultTTL = 30;
  const envValue = process.env.PREF_TOKEN_TTL_DAYS;

  if (!envValue) {
    return defaultTTL;
  }

  const parsed = Number(envValue);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultTTL;
  }

  return parsed;
}

const TTL_DAYS = getTTLDays();
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

function signingKey(): string {
  const key = process.env.PREF_TOKEN_SECRET ?? process.env.JWT_SECRET;
  if (!key) throw new Error('[PreferenceToken] No signing key configured (PREF_TOKEN_SECRET / JWT_SECRET)');
  return key;
}

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'https://rentars.app';

// ─── Token payload ────────────────────────────────────────────────────────────

/**
 * Minimal claims carried by a preference token.
 *
 * Only the recipient id (`sub`), the purpose discriminator (`pur`), the
 * preference scope (`scp`) and the token version (`ver`) are encoded. No
 * profile, booking or payment claims are ever included, and the token is
 * rejected by any route that requires a normal authenticated session.
 */
interface PrefTokenPayload {
  sub: string;  // userId — recipient only
  pur: 'pref';  // purpose discriminator — guards against re-use of other JWT types
  scp: 'preferences'; // scope — preference management only
  ver: number;  // token version — supports rotation / revocation
}

export const PREFERENCE_TOKEN_SCOPE = 'preferences' as const;

// ─── Token version / revocation store ─────────────────────────────────────────

/**
 * In-memory revocation store keyed by userId -> minimum accepted token version.
 * Tokens with a `ver` lower than the stored minimum are rejected.
 *
 * A production deployment should back this with a persistent store (e.g. a
 * `pref_token_version` column on the users table); the interface below keeps
 * the service testable and swappable.
 */
const revokedVersions = new Map<string, number>();

/**
 * Revoke all preference tokens issued for `userId` before `nextVersion`.
 * Defaults to bumping past the current minimum.
 */
export function revokePreferenceTokens(userId: string, nextVersion?: number): number {
  const current = revokedVersions.get(userId) ?? 0;
  const version = nextVersion ?? current + 1;
  revokedVersions.set(userId, version);
  return version;
}

/**
 * Return the minimum accepted token version for `userId` (0 if none revoked).
 */
export function getMinimumTokenVersion(userId: string): number {
  return revokedVersions.get(userId) ?? 0;
}

/**
 * Clear revocation state (primarily for tests).
 */
export function resetPreferenceTokenRevocations(): void {
  revokedVersions.clear();
}

// ─── Constant-time signature verification ─────────────────────────────────────

function base64UrlDecode(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  return Buffer.from(padded + pad, 'base64');
}

function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Verify the JWT signature in constant time using the established signing key.
 * Returns the decoded payload only when the signature is valid.
 */
function verifySignatureConstantTime(token: string): PrefTokenPayload | null {
  const segments = token.split('.');
  if (segments.length !== 3) return null;
  if (segments.some((segment) => segment.length === 0)) return null;

  const [headerB64, payloadB64, signatureB64] = segments;
  const signingInput = `${headerB64}.${payloadB64}`;

  const expected = crypto
    .createHmac('sha256', signingKey())
    .update(signingInput)
    .digest();

  const provided = base64UrlDecode(signatureB64);

  if (!constantTimeEqual(expected, provided)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as PrefTokenPayload;
    return payload;
  } catch {
    return null;
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Generate a signed preference management token for `userId`.
 * The token is safe to embed in email URLs.
 */
export function generatePreferenceToken(userId: string): string {
  const payload: PrefTokenPayload = {
    sub: userId,
    pur: 'pref',
    scp: PREFERENCE_TOKEN_SCOPE,
    ver: getMinimumTokenVersion(userId),
  };
  return jwt.sign(payload, signingKey(), { expiresIn: TTL_SECONDS });
}

/**
 * Validate that a decoded payload carries only the expected preference scope.
 */
export function hasValidPreferenceScope(payload: Partial<PrefTokenPayload> | null | undefined): boolean {
  if (!payload) return false;
  return (
    payload.pur === 'pref' &&
    payload.scp === PREFERENCE_TOKEN_SCOPE &&
    typeof payload.sub === 'string' &&
    payload.sub.length > 0
  );
}

/**
 * Verify a preference token and return the encoded userId, or `null` if the
 * token is invalid, expired, revoked, or has the wrong purpose/scope.
 *
 * Invalid and expired tokens are indistinguishable from unknown accounts so
 * callers cannot probe account existence.
 */
export function verifyPreferenceToken(token: string): string | null {
  if (!token || typeof token !== 'string') {
    return null;
  }

  const segments = token.split('.');
  if (segments.length !== 3) {
    return null;
  }

  if (segments.some((segment) => segment.length === 0)) {
    return null;
  }

  // Constant-time signature check first — never trust unverified claims.
  const payload = verifySignatureConstantTime(token);
  if (!payload) return null;

  if (!hasValidPreferenceScope(payload)) return null;

  // Enforce expiry explicitly (defence in depth alongside jwt.verify).
  const exp = (payload as unknown as { exp?: number }).exp;
  if (typeof exp !== 'number' || exp * 1000 <= Date.now()) {
    return null;
  }

  // Enforce token version / revocation.
  const minVersion = getMinimumTokenVersion(payload.sub);
  if (typeof payload.ver !== 'number' || payload.ver < minVersion) {
    return null;
  }

  // Final verification through the established library (checks alg, exp, etc.).
  try {
    const decoded = jwt.verify(token, signingKey()) as PrefTokenPayload;
    if (!hasValidPreferenceScope(decoded)) return null;
    return decoded.sub;
  } catch {
    return null;
  }
}

/**
 * Build the full preference-management URL for a given token.
 * Appended `?token=<token>` so the frontend page can pick it up.
 */
export function buildPreferenceUrl(token: string): string {
  return `${FRONTEND_URL}/preferences/manage?token=${encodeURIComponent(token)}`;
}

/**
 * Convenience: generate a token for `userId` and return the full URL.
 */
export function buildPreferenceUrlForUser(userId: string): string {
  return buildPreferenceUrl(generatePreferenceToken(userId));
}

/**
 * Build a confirmation URL for destructive preference changes (e.g. full
 * unsubscribe). Email clients that prefetch links hit this confirmation page
 * rather than performing the change directly, preventing accidental
 * unsubscribes.
 */
export function buildPreferenceConfirmationUrl(token: string, action: string): string {
  const params = new URLSearchParams({
    token,
    action,
    confirm: '1',
  });
  return `${FRONTEND_URL}/preferences/confirm?${params.toString()}`;
}

/**
 * Validate that a token is scoped to preference management only.
 * Returns true when the token is valid and carries the preference scope.
 */
export function isPreferenceScopedToken(token: string): boolean {
  return verifyPreferenceToken(token) !== null;
}
