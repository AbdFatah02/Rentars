/**
 * Write-time redaction for audit metadata (issue #1172).
 *
 * Audit rows must never persist secrets or personal data, yet they must stay
 * useful for investigation. Keys are therefore matched by whole words rather
 * than by substring: `author_id` and `description` are kept, while `password`,
 * `passwordHash`, `accessToken`, `ipAddress` and `messageBody` are redacted.
 *
 * Both audit writers (`auditLog.service.ts` and `auditLogger.service.ts`) use
 * this module, and the database trigger from migration 00059 applies a second
 * pass on insert.
 */

export const REDACTED = '[REDACTED]';

/** Longest string value kept verbatim; longer values are cut and marked. */
export const MAX_AUDIT_STRING_LENGTH = 255;

/** Words that mark a credential or key material. */
const SECRET_WORDS = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'authorization',
  'auth',
  'cookie',
  'session',
  'credential',
  'credentials',
  'seed',
  'mnemonic',
  'signature',
  'csrf',
  'cvv',
  'cvc',
  'card',
  'header',
  'headers',
]);

/** Words that mark personal data. */
const PERSONAL_DATA_WORDS = new Set([
  'email',
  'phone',
  'address',
  'ssn',
  'dob',
  'birth',
  'ip',
  'iban',
  'passport',
]);

/** Words that mark raw or free-form content (message bodies, evidence, payloads). */
const CONTENT_WORDS = new Set([
  'content',
  'body',
  'text',
  'snippet',
  'excerpt',
  'payload',
  'raw',
]);

/** Two-word identifiers whose parts are not sensitive on their own. */
const SENSITIVE_PAIRS = new Set([
  'apikey',
  'privatekey',
  'creditcard',
  'accountnumber',
  'phonenumber',
  'fullname',
  'socialsecurity',
  'ipaddress',
  'clientsecret',
]);

/**
 * Split a key into lower-case words, handling snake_case, kebab-case, dotted
 * keys and camelCase (`passwordHash` → `password`, `hash`).
 */
export function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[^a-zA-Z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

/** True when a metadata key names a secret, personal data, or raw content. */
export function isSensitiveAuditKey(key: string): boolean {
  const words = keyWords(key);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (SECRET_WORDS.has(word) || PERSONAL_DATA_WORDS.has(word) || CONTENT_WORDS.has(word)) {
      return true;
    }
    const next = words[i + 1];
    if (next !== undefined && SENSITIVE_PAIRS.has(word + next)) {
      return true;
    }
  }
  return false;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 8) return REDACTED;
  if (typeof value === 'string') {
    return value.length > MAX_AUDIT_STRING_LENGTH
      ? `${value.slice(0, MAX_AUDIT_STRING_LENGTH)}...[TRUNCATED]`
      : value;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      out[key] = isSensitiveAuditKey(key) ? REDACTED : redactValue(nested, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Return a copy of audit metadata that is safe to persist: sensitive keys are
 * replaced with '[REDACTED]' at any depth and long strings are truncated.
 * Returns undefined for missing metadata so callers can keep the field absent.
 */
export function redactAuditMetadata(
  metadata: Record<string, unknown> | undefined | null,
): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  return redactValue(metadata, 0) as Record<string, unknown>;
}
