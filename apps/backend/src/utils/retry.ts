import { supabase } from '../config/supabase.js';
import { connectRedis } from '../config/redis.js';

interface RetryOptions {
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffMultiplier?: number;
}

/**
 * Correlation context propagated through retries so that every attempt can be
 * traced back to the originating request, booking, and operation (issue #100).
 * All values must be non-secret identifiers; never pass tokens or credentials.
 */
export interface RetryCorrelationContext {
  requestId?: string;
  bookingId?: string;
  operationKey?: string;
  providerReference?: string;
}

/**
 * Classification of a failed attempt:
 * - `transient`: safe to retry (network blip, 5xx, timeout before acceptance).
 * - `ambiguous`: outcome unknown (e.g. timeout after the provider may have
 *   accepted). Must NOT be retried blindly; reconcile provider state first.
 * - `permanent`: retrying cannot help (validation, 4xx, business rule).
 */
export type RetryFailureClass = 'transient' | 'ambiguous' | 'permanent';

/**
 * Finer-grained classification used by the reconciliation worker (issue #952).
 * - `transient_delay`: provider/chain event has not arrived yet; safe to retry.
 * - `amount_mismatch`: settled amount differs from the booking expectation.
 * - `account_mismatch`: payer/payee account differs from the booking expectation.
 * - `booking_mismatch`: event references an unknown or mismatched booking.
 * - `permanent`: any other non-retryable failure.
 */
export type ReconciliationFailureClass =
  | 'transient_delay'
  | 'amount_mismatch'
  | 'account_mismatch'
  | 'booking_mismatch'
  | 'permanent';

/**
 * Map a reconciliation failure class onto the generic retry classification so
 * the worker can reuse `retryOperation` semantics. Only `transient_delay` is
 * retryable; every mismatch is permanent and must surface for operator review.
 */
export function toRetryFailureClass(
  failureClass: ReconciliationFailureClass
): RetryFailureClass {
  return failureClass === 'transient_delay' ? 'transient' : 'permanent';
}

/**
 * Lightweight in-process metrics sink for retries and failure classes. The
 * reconciliation worker exposes these counters so queue age, failure class and
 * retry volume can be scraped without an external dependency.
 */
export interface RetryMetricsSnapshot {
  retries: number;
  exhausted: number;
  ambiguous: number;
  failureClasses: Record<string, number>;
}

const retryMetrics: RetryMetricsSnapshot = {
  retries: 0,
  exhausted: 0,
  ambiguous: 0,
  failureClasses: {},
};

export function recordRetryMetric(
  kind: 'retry' | 'exhausted' | 'ambiguous',
  failureClass?: string
): void {
  if (kind === 'retry') retryMetrics.retries++;
  if (kind === 'exhausted') retryMetrics.exhausted++;
  if (kind === 'ambiguous') retryMetrics.ambiguous++;
  if (failureClass) {
    retryMetrics.failureClasses[failureClass] =
      (retryMetrics.failureClasses[failureClass] ?? 0) + 1;
  }
}

export function getRetryMetrics(): RetryMetricsSnapshot {
  return {
    ...retryMetrics,
    failureClasses: { ...retryMetrics.failureClasses },
  };
}

export function resetRetryMetrics(): void {
  retryMetrics.retries = 0;
  retryMetrics.exhausted = 0;
  retryMetrics.ambiguous = 0;
  retryMetrics.failureClasses = {};
}

/**
 * Durable checkpoint store used by the reconciliation worker to resume from
 * the last processed event without skipping or replaying terminal events.
 */
export interface RetryCheckpointStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export interface OperationRetryOptions extends RetryOptions {
  /** Durable operation key; all attempts are tied to this key. */
  operationKey: string;
  /** Correlation identifiers propagated into logs. */
  correlation?: RetryCorrelationContext;
  /**
   * Classify a thrown error. Defaults to `transient` for backward
   * compatibility, but callers performing financial operations must supply a
   * classifier so ambiguous outcomes are never retried blindly.
   */
  classifyError?: (error: unknown) => RetryFailureClass;
  /**
   * Called before a retry is scheduled after an ambiguous failure. Should
   * query provider state and return `true` only when it is safe to retry.
   */
  reconcileAmbiguous?: (error: unknown) => Promise<boolean>;
  /**
   * Optional durable checkpoint store. When supplied, the attempt counter is
   * persisted under `operationKey` so a restarted worker resumes scheduling
   * from the durable state instead of resetting to attempt 1.
   */
  checkpointStore?: RetryCheckpointStore;
  /** Optional logger override (defaults to console). */
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

/**
 * Thrown when an individual attempt exceeds `attemptTimeoutMs`. Treated as an
 * ambiguous outcome by default because the provider may have processed the
 * request before the timeout fired.
 */
export class AttemptTimeoutError extends Error {
  constructor(
    message: string,
    public readonly operationKey: string,
    public readonly timeoutMs: number
  ) {
    super(message);
    this.name = 'AttemptTimeoutError';
  }
}

/**
 * Default classifier for provider-facing operations. Maps common HTTP/network
 * error shapes to a failure class so escrow and payment calls behave
 * consistently during provider outages:
 * - timeouts / aborted requests / 5xx / 429 / network errors → `transient`
 * - explicit "outcome unknown" markers → `ambiguous`
 * - 4xx validation / business-rule errors → `permanent`
 */
export function classifyProviderError(error: unknown): RetryFailureClass {
  if (error instanceof AttemptTimeoutError) return 'ambiguous';
  if (error instanceof AmbiguousOperationError) return 'ambiguous';

  const anyErr = error as { status?: number; statusCode?: number; code?: string; name?: string; message?: string } | null;
  const status = anyErr?.status ?? anyErr?.statusCode;
  const code = (anyErr?.code ?? '').toUpperCase();
  const name = (anyErr?.name ?? '').toUpperCase();
  const message = (anyErr?.message ?? String(error ?? '')).toLowerCase();

  if (
    name.includes('ABORT') ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('outcome unknown') ||
    message.includes('ambiguous')
  ) {
    return 'ambiguous';
  }

  if (typeof status === 'number') {
    if (status === 429 || status >= 500) return 'transient';
    if (status >= 400) return 'permanent';
  }

  if (message.includes('network') || message.includes('socket hang up')) {
    return 'transient';
  }

  return 'transient';
}

export class AmbiguousOperationError extends Error {
  constructor(
    message: string,
    public readonly operationKey: string,
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = 'AmbiguousOperationError';
  }
}

export class OperationRetryExhaustedError extends Error {
  constructor(
    message: string,
    public readonly operationKey: string,
    public readonly attempts: number,
    public readonly lastError?: unknown
  ) {
    super(message);
    this.name = 'OperationRetryExhaustedError';
  }
}

/**
 * Build a redacted, log-safe correlation prefix. Only non-secret identifiers
 * are emitted; any unexpected fields are ignored.
 */
export function formatCorrelation(context?: RetryCorrelationContext): string {
  if (!context) return '';
  const parts: string[] = [];
  if (context.requestId) parts.push(`requestId=${context.requestId}`);
  if (context.bookingId) parts.push(`bookingId=${context.bookingId}`);
  if (context.operationKey) parts.push(`operationKey=${context.operationKey}`);
  if (context.providerReference) parts.push(`providerRef=${context.providerReference}`);
  return parts.length > 0 ? `[${parts.join(' ')}] ` : '';
}
=======

// ─── Fallback defaults (used when env vars are absent or malformed) ────────────
const FALLBACK_MAX_ATTEMPTS = 5;
const FALLBACK_INITIAL_DELAY_MS = 1000;
const FALLBACK_MAX_DELAY_MS = 30000;
const FALLBACK_BACKOFF_MULTIPLIER = 2;

/**
 * Parse an integer from a string, returning `fallback` if the result is not a
 * finite positive integer.  Handles NaN, Infinity, zero, and negatives.
 *
 * Fixes issue #479: zero or negative attempt count from env would skip all
 * retries; malformed values would produce NaN and unpredictable behaviour.
 */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/**
 * Parse a non-negative finite integer (0 is allowed for delay values so the
 * caller can disable waiting).
 */
function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const DEFAULT_RETRY_OPTIONS: Required<RetryOptions> = {
  maxAttempts: parsePositiveInt(process.env.STARTUP_RETRY_ATTEMPTS, FALLBACK_MAX_ATTEMPTS),
  initialDelayMs: parseNonNegativeInt(process.env.STARTUP_RETRY_INITIAL_DELAY_MS, FALLBACK_INITIAL_DELAY_MS),
  maxDelayMs: parseNonNegativeInt(process.env.STARTUP_RETRY_MAX_DELAY_MS, FALLBACK_MAX_DELAY_MS),
  backoffMultiplier: FALLBACK_BACKOFF_MULTIPLIER,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Race a promise against a timeout. The timer is always cleared so no dangling
 * handles keep the process alive. On timeout an `AttemptTimeoutError` is
 * thrown; the underlying promise is left to settle (its result is ignored).
 */
async function withAttemptTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number | undefined,
  operationKey: string
): Promise<T> {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fn();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new AttemptTimeoutError(
              `Operation ${operationKey} timed out after ${timeoutMs}ms`,
              operationKey,
              timeoutMs
            )
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Compute the next backoff delay in milliseconds.
 *
 * Uses safe arithmetic to prevent the exponential calculation from producing
 * `Infinity` or `NaN` before `Math.min` is applied (issue #480).  When the
 * intermediate result overflows to a non-finite number it is clamped directly
 * to `maxDelayMs`, so no retry delay can ever be infinite or negative.
 */
export function calculateNextDelay(attempt: number, options: Required<RetryOptions>): number {
  const exponentialDelay = options.initialDelayMs * Math.pow(options.backoffMultiplier, attempt);
  // Guard against Infinity / NaN produced by large attempt counts or multipliers.
  const safeDelay = Number.isFinite(exponentialDelay) ? exponentialDelay : options.maxDelayMs;
  return Math.min(safeDelay, options.maxDelayMs);
}

async function probeSupabase(): Promise<boolean> {
  const { error } = await supabase
    .from('properties')
    .select('id', { count: 'exact', head: true });
  return !error;
}

async function probeRedis(): Promise<boolean> {
  try {
    await connectRedis();
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize caller-supplied options so that invalid values (zero, negative,
 * NaN, Infinity) fall back to the configured defaults (issue #479).
 */
function normalizeOptions(options: RetryOptions): Required<RetryOptions> {
  const base = DEFAULT_RETRY_OPTIONS;
  return {
    maxAttempts:
      options.maxAttempts !== undefined
        ? (Number.isFinite(options.maxAttempts) && options.maxAttempts >= 1
            ? Math.floor(options.maxAttempts)
            : base.maxAttempts)
        : base.maxAttempts,
    initialDelayMs:
      options.initialDelayMs !== undefined
        ? (Number.isFinite(options.initialDelayMs) && options.initialDelayMs >= 0
            ? Math.floor(options.initialDelayMs)
            : base.initialDelayMs)
        : base.initialDelayMs,
    maxDelayMs:
      options.maxDelayMs !== undefined
        ? (Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0
            ? Math.floor(options.maxDelayMs)
            : base.maxDelayMs)
        : base.maxDelayMs,
    backoffMultiplier:
      options.backoffMultiplier !== undefined
        ? (Number.isFinite(options.backoffMultiplier) && options.backoffMultiplier > 0
            ? options.backoffMultiplier
            : base.backoffMultiplier)
        : base.backoffMultiplier,
  };
}

/**
 * Execute `fn` with bounded retries scoped to a durable operation key.
 *
 * Behaviour:
 * - Every attempt is logged with the same operation key and correlation IDs.
 * - `transient` failures are retried up to `maxAttempts`.
 * - `ambiguous` failures are never retried until `reconcileAmbiguous` confirms
 *   it is safe; otherwise an `AmbiguousOperationError` is thrown so the caller
 *   can leave the operation pending.
 * - `permanent` failures are thrown immediately.
 * - Retries are bounded; exhaustion throws `OperationRetryExhaustedError`.
 */
export async function retryOperation<T>(
  fn: (attempt: number) => Promise<T>,
  options: OperationRetryOptions
): Promise<T> {
  const config = normalizeOptions(options);
  const logger = options.logger ?? console;
  const classify = options.classifyError ?? (() => 'transient' as RetryFailureClass);
  const correlation: RetryCorrelationContext = {
    ...options.correlation,
    operationKey: options.operationKey,
  };
  const prefix = formatCorrelation(correlation);

  // Bounded retry policy: cap total retries and total wall-clock time.
  const maxRetries =
    options.maxRetries !== undefined &&
    Number.isFinite(options.maxRetries) &&
    options.maxRetries >= 0
      ? Math.floor(options.maxRetries)
      : config.maxAttempts - 1;
  const maxAttempts = Math.min(config.maxAttempts, maxRetries + 1);
  const totalTimeoutMs =
    options.totalTimeoutMs !== undefined &&
    Number.isFinite(options.totalTimeoutMs) &&
    options.totalTimeoutMs > 0
      ? Math.floor(options.totalTimeoutMs)
      : undefined;
  const attemptTimeoutMs =
    options.attemptTimeoutMs !== undefined &&
    Number.isFinite(options.attemptTimeoutMs) &&
    options.attemptTimeoutMs > 0
      ? Math.floor(options.attemptTimeoutMs)
      : undefined;
  const startedAt = Date.now();

  let attempt = 0;
  let lastError: unknown;

  if (options.checkpointStore) {
    try {
      const persisted = await options.checkpointStore.get(options.operationKey);
      const parsed = persisted ? parseInt(persisted, 10) : 0;
      if (Number.isFinite(parsed) && parsed > 0) {
        attempt = parsed;
        logger.log(`${prefix}resuming from durable checkpoint attempt ${attempt}`);
      }
    } catch (checkpointError) {
      logger.warn(
        `${prefix}failed to read checkpoint: ${
          checkpointError instanceof Error ? checkpointError.message : String(checkpointError)
        }`
      );
    }
  }

  while (attempt < config.maxAttempts) {
    attempt++;
    logger.log(`${prefix}operation attempt ${attempt}/${config.maxAttempts}`);
    if (options.checkpointStore) {
      try {
        await options.checkpointStore.set(options.operationKey, String(attempt));
      } catch (checkpointError) {
        logger.warn(
          `${prefix}failed to persist checkpoint: ${
            checkpointError instanceof Error ? checkpointError.message : String(checkpointError)
          }`
        );
      }
    }

    try {
      const result = await withAttemptTimeout(
        () => fn(attempt),
        attemptTimeoutMs,
        options.operationKey
      );
      if (attempt > 1) {
        logger.log(`${prefix}operation succeeded on attempt ${attempt}`);
      }
      return result;
    } catch (error) {
      lastError = error;
      const failureClass = classify(error);
      const message = error instanceof Error ? error.message : String(error);

      if (failureClass === 'permanent') {
        recordRetryMetric('exhausted', 'permanent');
        logger.error(`${prefix}operation failed permanently: ${message}`);
        throw error;
      }

      if (failureClass === 'ambiguous') {
        recordRetryMetric('ambiguous', 'ambiguous');
        logger.warn(`${prefix}operation outcome ambiguous: ${message}`);
        if (!options.reconcileAmbiguous) {
          throw new AmbiguousOperationError(
            `Ambiguous outcome for operation ${options.operationKey}; reconciliation required`,
            options.operationKey,
            error
          );
        }
        let safeToRetry = false;
        try {
          safeToRetry = await options.reconcileAmbiguous(error);
        } catch (reconcileError) {
          logger.error(
            `${prefix}reconciliation failed: ${
              reconcileError instanceof Error ? reconcileError.message : String(reconcileError)
            }`
          );
        }
        if (!safeToRetry) {
          throw new AmbiguousOperationError(
            `Ambiguous outcome for operation ${options.operationKey}; reconciliation did not confirm retry safety`,
            options.operationKey,
            error
          );
        }
        logger.log(`${prefix}reconciliation confirmed retry is safe`);
      } else {
        recordRetryMetric('retry', 'transient');
        logger.warn(`${prefix}operation transient failure: ${message}`);
      }

      if (attempt >= config.maxAttempts) {
        recordRetryMetric('exhausted', failureClass);
        logger.error(
          `${prefix}operation exhausted ${maxAttempts} attempts`
        );
        throw new OperationRetryExhaustedError(
          `Operation ${options.operationKey} failed after ${maxAttempts} attempts`,
          options.operationKey,
          attempt,
          lastError
        );
      }

      let delay = calculateNextDelay(attempt - 1, config);
      if (totalTimeoutMs !== undefined) {
        const remaining = totalTimeoutMs - (Date.now() - startedAt);
        if (remaining <= 0) {
          logger.error(`${prefix}operation exceeded total timeout of ${totalTimeoutMs}ms`);
          throw new OperationRetryExhaustedError(
            `Operation ${options.operationKey} exceeded total timeout of ${totalTimeoutMs}ms`,
            options.operationKey,
            attempt,
            lastError
          );
        }
        delay = Math.min(delay, remaining);
      }
      logger.log(`${prefix}retrying in ${delay}ms`);
      await sleep(delay);
    }
  }

  // Unreachable in practice (loop always returns or throws), but keeps the
  // type checker satisfied.
  throw new OperationRetryExhaustedError(
    `Operation ${options.operationKey} failed`,
    options.operationKey,
    attempt,
    lastError
  );
}

// ─── Notification delivery retry helpers (issue #964) ─────────────────────────

/**
 * Provider error classification for notification delivery attempts.
 * - `transient`: rate limiting (429), 5xx, timeouts, and network errors.
 * - `permanent`: 4xx validation/auth errors that will never succeed on retry.
 * - `ambiguous`: timeouts that may have occurred after the provider accepted
 *   the message; must be reconciled rather than blindly retried.
 */
export type ProviderErrorClass = RetryFailureClass;

export interface ProviderErrorLike {
  status?: number;
  statusCode?: number;
  code?: string;
  name?: string;
  message?: string;
  /** True when the request was known to be accepted before the failure. */
  accepted?: boolean;
  /** True when the failure happened after the provider accepted the request. */
  afterAcceptance?: boolean;
}

const TRANSIENT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ABORT_ERR',
  'RATE_LIMITED',
]);

const AMBIGUOUS_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'ABORT_ERR',
]);

function extractStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as ProviderErrorLike & { response?: { status?: number } };
  const status = e.status ?? e.statusCode ?? e.response?.status;
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
}

function extractCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as ProviderErrorLike;
  if (typeof e.code === 'string') return e.code.toUpperCase();
  if (typeof e.name === 'string' && e.name === 'AbortError') return 'ABORT_ERR';
  return undefined;
}

function extractMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof (error as ProviderErrorLike).message === 'string') {
    return (error as ProviderErrorLike).message as string;
  }
  return typeof error === 'string' ? error : '';
}

/**
 * Classify a provider error for notification delivery.
 *
 * Rules:
 * - HTTP 429 and 5xx → `transient` (rate limiting / server errors).
 * - HTTP 4xx (except 408 and 429) → `permanent` (validation, auth, bad request).
 * - HTTP 408 → `transient` unless the request was already accepted, in which
 *   case it is `ambiguous`.
 * - Timeouts / aborts after acceptance → `ambiguous`.
 * - Other timeouts and network errors → `transient`.
 * - Unknown errors default to `transient` so transient blips are retried.
 */
export function classifyProviderError(error: unknown): ProviderErrorClass {
  const status = extractStatus(error);
  const code = extractCode(error);
  const message = extractMessage(error).toLowerCase();
  const e = (error && typeof error === 'object' ? error : {}) as ProviderErrorLike;
  const afterAcceptance = Boolean(e.afterAcceptance ?? e.accepted);

  if (status !== undefined) {
    if (status === 429) return 'transient';
    if (status >= 500) return 'transient';
    if (status === 408) return afterAcceptance ? 'ambiguous' : 'transient';
    if (status >= 400) return 'permanent';
  }

  if (code && AMBIGUOUS_ERROR_CODES.has(code)) {
    return afterAcceptance ? 'ambiguous' : 'transient';
  }

  if (code && TRANSIENT_ERROR_CODES.has(code)) {
    return 'transient';
  }

  if (
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('aborted')
  ) {
    return afterAcceptance ? 'ambiguous' : 'transient';
  }

  if (
    message.includes('rate limit') ||
    message.includes('too many requests') ||
    message.includes('network') ||
    message.includes('socket hang up') ||
    message.includes('econnreset')
  ) {
    return 'transient';
  }

  if (
    message.includes('invalid') ||
    message.includes('unauthorized') ||
    message.includes('forbidden') ||
    message.includes('not found') ||
    message.includes('unprocessable')
  ) {
    return 'permanent';
  }

  return 'transient';
}

export interface DeliveryRetryPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
  /** Fraction of the computed delay (0–1) applied as random jitter. */
  jitterRatio?: number;
  /** Injectable RNG for deterministic tests. */
  random?: () => number;
}

export interface DeliveryRetryDecision {
  /** Whether another attempt should be scheduled. */
  shouldRetry: boolean;
  /** Whether the delivery should move to the dead-letter path. */
  deadLetter: boolean;
  /** Delay in ms before the next attempt (0 when not retrying). */
  delayMs: number;
  /** Absolute timestamp (ms since epoch) of the next attempt, if any. */
  nextRetryAt: Date | null;
  /** Classification of the failure that triggered this decision. */
  failureClass: ProviderErrorClass;
}

/**
 * Compute the bounded exponential backoff delay with optional jitter.
 * The result is always clamped to `[0, maxDelayMs]` and never NaN/Infinity.
 */
export function computeDeliveryBackoff(
  attempt: number,
  policy: DeliveryRetryPolicy
): number {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const base = calculateNextDelay(safeAttempt, {
    maxAttempts: policy.maxAttempts,
    initialDelayMs: policy.initialDelayMs,
    maxDelayMs: policy.maxDelayMs,
    backoffMultiplier: policy.backoffMultiplier,
  });
  const jitterRatio =
    policy.jitterRatio !== undefined && Number.isFinite(policy.jitterRatio)
      ? Math.min(Math.max(policy.jitterRatio, 0), 1)
      : 0.2;
  if (jitterRatio === 0) return base;
  const rng = policy.random ?? Math.random;
  const jitter = base * jitterRatio * rng();
  const withJitter = base + jitter;
  return Math.min(Math.max(Math.round(withJitter), 0), policy.maxDelayMs);
}

/**
 * Decide whether a failed delivery attempt should be retried or dead-lettered.
 *
 * - `permanent` failures are dead-lettered immediately.
 * - `ambiguous` failures are dead-lettered (they require reconciliation and
 *   must not be retried blindly).
 * - `transient` failures retry until `maxAttempts` is reached, then dead-letter.
 */
export function decideDeliveryRetry(
  attempt: number,
  error: unknown,
  policy: DeliveryRetryPolicy,
  now: Date = new Date()
): DeliveryRetryDecision {
  const failureClass = classifyProviderError(error);
  const maxAttempts = Math.max(1, Math.floor(policy.maxAttempts));

  if (failureClass === 'permanent' || failureClass === 'ambiguous') {
    return {
      shouldRetry: false,
      deadLetter: true,
      delayMs: 0,
      nextRetryAt: null,
      failureClass,
    };
  }

  if (attempt >= maxAttempts) {
    return {
      shouldRetry: false,
      deadLetter: true,
      delayMs: 0,
      nextRetryAt: null,
      failureClass,
    };
  }

  const delayMs = computeDeliveryBackoff(attempt, policy);
  return {
    shouldRetry: true,
    deadLetter: false,
    delayMs,
    nextRetryAt: new Date(now.getTime() + delayMs),
    failureClass,
  };
}

/**
 * Compute the next retry timestamp for a delivery attempt, or `null` when the
 * attempt is exhausted or the error is terminal.
 */
export function computeNextRetryAt(
  attempt: number,
  error: unknown,
  policy: DeliveryRetryPolicy,
  now: Date = new Date()
): Date | null {
  return decideDeliveryRetry(attempt, error, policy, now).nextRetryAt;
}

/**
 * Whether a delivery should transition to the dead-letter path.
 */
export function shouldDeadLetter(
  attempt: number,
  error: unknown,
  policy: DeliveryRetryPolicy
): boolean {
  return decideDeliveryRetry(attempt, error, policy).deadLetter;
}

export async function retryDependencyConnections(
  options: RetryOptions = {}
): Promise<void> {
  const config: Required<RetryOptions> = normalizeOptions(options);
  let attempt = 0;

  while (attempt < config.maxAttempts) {
    attempt++;
    console.log(
      `[Startup] Checking dependencies (attempt ${attempt}/${config.maxAttempts})...`
    );

    try {
      const supabaseOk = await probeSupabase();
      const redisOk = await probeRedis();

      if (supabaseOk && redisOk) {
        console.log('[Startup] All dependencies are reachable ✓');
        return;
      }

      const failedDeps = [];
      if (!supabaseOk) failedDeps.push('Supabase');
      if (!redisOk) failedDeps.push('Redis');

      console.warn(`[Startup] Unreachable: ${failedDeps.join(', ')}`);
    } catch (error) {
      console.error(
        `[Startup] Dependency check failed:`,
        error instanceof Error ? error.message : String(error)
      );
    }

    if (attempt >= config.maxAttempts) {
      console.error(
        `[Startup] Failed to connect to dependencies after ${config.maxAttempts} attempts. Exiting.`
      );
      process.exit(1);
    }

    const delay = calculateNextDelay(attempt - 1, config);
    console.log(`[Startup] Retrying in ${delay}ms...`);
    await sleep(delay);
  }
}
