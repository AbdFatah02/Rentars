/**
 * Environment configuration — single source of truth for all env vars.
 *
 * Validates every variable at module-load time using Zod.
 * On failure, all problems are logged at once and the process exits with code 1.
 * On success, exports a typed, frozen `env` object that replaces all
 * direct `process.env` reads throughout the codebase.
 */

import { z } from 'zod';

// ── Schema ────────────────────────────────────────────────────────────────────

const envSchema = z.object({
  // ── Server ─────────────────────────────────────────────────────────────────
  PORT: z
    .string()
    .default('3000')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('PORT must be 1–65535');
      return n;
    }),

  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),

  // ── Supabase (required) ────────────────────────────────────────────────────
  SUPABASE_URL: z
    .string()
    .url('SUPABASE_URL must be a valid URL'),

  SUPABASE_SERVICE_ROLE_KEY: z
    .string()
    .min(1, 'SUPABASE_SERVICE_ROLE_KEY is required'),

  // ── Auth (required) ────────────────────────────────────────────────────────
  JWT_SECRET: z
    .string()
    .min(32, 'JWT_SECRET must be at least 32 characters for security'),

  // ── CORS ───────────────────────────────────────────────────────────────────
  // Comma-separated list of allowed origins for credentialed requests.
  // Wildcards ('*') are rejected at startup — credentialed CORS requires
  // explicit origins.  Example: "https://app.rentars.com,https://www.rentars.com"
  CORS_ORIGIN: z
    .string()
    .default('http://localhost:3001')
    .transform((v) => v.split(',').map((o) => o.trim()).filter(Boolean))
    .refine(
      (origins) =>
        origins.length > 0 && origins.every((o) => o !== '*'),
      'CORS_ORIGIN must not be a wildcard — list explicit origins for credentialed requests',
    ),

  // ── Redis (optional) ───────────────────────────────────────────────────────
  REDIS_URL: z.string().url().optional(),

  // ── Trusted proxy topology ─────────────────────────────────────────────────
  // Number of reverse-proxy hops in front of the app that are trusted to set
  // X-Forwarded-For.  Express' `trust proxy` is configured from this value so
  // the client IP is derived only from the trusted edge, never from
  // client-supplied forwarding headers.  Default: 0 (no proxy — use the socket
  // address).  Must be a non-negative integer.
  TRUSTED_PROXY_HOPS: z
    .string()
    .default('0')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error('TRUSTED_PROXY_HOPS must be a non-negative integer');
      }
      return n;
    }),

  // Optional comma-separated list of trusted proxy CIDRs / IPs.  When set,
  // only requests arriving from these addresses may contribute to the
  // forwarded-for chain.  Example: "10.0.0.0/8,192.168.0.0/16"
  TRUSTED_PROXY_CIDRS: z
    .string()
    .optional()
    .transform((v) =>
      (v ?? '')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean),
    ),

  // ── Stellar / Soroban ─────────────────────────────────────────────────────
  // The active network is the single source of truth for the network
  // passphrase, RPC endpoint and contract IDs.  The passphrase is derived
  // from this value (never supplied free-form) so a mismatched passphrase
  // cannot be configured by accident.
  //
  // There is deliberately NO silent default: a deployment that forgets to
  // declare its network must fail startup rather than quietly running
  // against testnet.  Local development may opt into the testnet default by
  // setting STELLAR_ALLOW_LOCAL_DEFAULTS=true (rejected in production).
  STELLAR_NETWORK: z
    .enum(['testnet', 'mainnet'], {
      errorMap: () => ({ message: "STELLAR_NETWORK must be 'testnet' or 'mainnet'" }),
    })
    .optional(),

  // Explicit opt-in for local development defaults (testnet network + public
  // testnet RPC).  Never permitted in production.
  STELLAR_ALLOW_LOCAL_DEFAULTS: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),

  // Optional override of the default RPC endpoint for the active network.
  // When unset, the network's canonical public RPC URL is used.
  STELLAR_RPC_URL: z
    .string()
    .url('STELLAR_RPC_URL must be a valid URL')
    .refine(
      (v) => v.startsWith('https://') || v.startsWith('http://localhost') || v.startsWith('http://127.0.0.1'),
      'STELLAR_RPC_URL must use https:// (http:// is only allowed for localhost)',
    )
    .optional(),

  // Optional explicit network passphrase.  When provided it MUST match the
  // passphrase derived from STELLAR_NETWORK, otherwise startup fails.
  STELLAR_NETWORK_PASSPHRASE: z.string().optional(),

  // Soroban contract IDs.  Validated as Stellar contract (C...) addresses so
  // a truncated or malformed ID fails startup instead of producing failed
  // on-chain calls.
  PROPERTY_LISTING_CONTRACT_ID: z
    .string()
    .regex(/^C[A-Z2-7]{55}$/, 'PROPERTY_LISTING_CONTRACT_ID must be a valid Stellar contract ID (C…, 56 chars)')
    .optional(),
  BOOKING_CONTRACT_ID: z
    .string()
    .regex(/^C[A-Z2-7]{55}$/, 'BOOKING_CONTRACT_ID must be a valid Stellar contract ID (C…, 56 chars)')
    .optional(),

  // ── Contract deployment manifest verification ─────────────────────────────
  // Path or URL to the integrity-checked deployment manifest produced by the
  // release pipeline.  The manifest records commit hash, toolchain, target,
  // artifact hash, network, contract IDs and initialization transaction for
  // each deployed contract.  It must never contain wallet secret material.
  CONTRACT_MANIFEST_PATH: z.string().optional(),
  CONTRACT_MANIFEST_URL: z.string().url().optional(),

  // Network the manifest is expected to describe.  When set, startup
  // verification fails if the manifest's network disagrees.
  CONTRACT_MANIFEST_NETWORK: z
    .enum(['testnet', 'mainnet'])
    .optional(),

  // Set to "true" to verify configured contract IDs against the deployment
  // manifest at startup.  Verification is skipped (with a warning) when no
  // manifest source is configured.
  CONTRACT_MANIFEST_VERIFY: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),

  // Optional detached signature (hex) over the manifest digest.  Signing keys
  // live outside CI; only the public verification material is configured here.
  CONTRACT_MANIFEST_SIGNATURE: z
    .string()
    .regex(/^[0-9a-fA-F]+$/, 'CONTRACT_MANIFEST_SIGNATURE must be a hex string')
    .optional(),

  // ── Stellar transaction confirmation ──────────────────────────────────────
  // Bounded polling/backoff for ledger confirmation.  A timeout here is
  // treated as "pending / ambiguous" and routed to reconciliation — it is
  // never reported as a final failure.
  STELLAR_TX_MAX_POLL_ATTEMPTS: z
    .string()
    .default('10')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('STELLAR_TX_MAX_POLL_ATTEMPTS must be a positive integer');
      return n;
    }),

  STELLAR_TX_POLL_BASE_DELAY_MS: z
    .string()
    .default('1000')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('STELLAR_TX_POLL_BASE_DELAY_MS must be a positive integer');
      return n;
    }),

  STELLAR_TX_POLL_MAX_DELAY_MS: z
    .string()
    .default('15000')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('STELLAR_TX_POLL_MAX_DELAY_MS must be a positive integer');
      return n;
    }),

  // ── Trustless Work (escrow) ────────────────────────────────────────────────
  TRUSTLESS_WORK_API_URL: z.string().url().optional(),
  TRUSTLESS_WORK_API_KEY: z.string().optional(),

  // ── Escrow state ownership / evidence ─────────────────────────────────────
  // Escrow transitions to terminal states (released / refunded) require
  // authenticated, verified on-chain event evidence.  When "true" (default)
  // any transition lacking verified evidence is rejected.
  ESCROW_REQUIRE_VERIFIED_EVENTS: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),

  // Maximum age (in seconds) of an on-chain event accepted as evidence for a
  // terminal escrow transition.  Guards against replaying stale events.
  ESCROW_EVENT_MAX_AGE_SECONDS: z
    .string()
    .default('86400')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('ESCROW_EVENT_MAX_AGE_SECONDS must be a positive integer');
      return n;
    }),

  // Number of ledgers within which a previously consumed event ID is treated
  // as a replay attempt.  Default: 120 ledgers (~10 minutes on Stellar).
  ESCROW_EVENT_REPLAY_WINDOW_LEDGERS: z
    .string()
    .default('120')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('ESCROW_EVENT_REPLAY_WINDOW_LEDGERS must be a positive integer');
      return n;
    }),

  // When "true", on-chain / provider state disagreement is surfaced as an
  // alert and blocks silent resolution.  Default: true.
  ESCROW_SURFACE_STATE_MISMATCH: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),

  // ── Exchange rates ────────────────────────────────────────────────────────
  // Maximum age (in seconds) of a cached exchange rate that is still
  // considered "fresh" for payment-critical quote creation.  Quotes must
  // never be created from a rate older than this threshold.
  EXCHANGE_RATE_MAX_AGE_SECONDS: z
    .string()
    .default('300')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('EXCHANGE_RATE_MAX_AGE_SECONDS must be a positive integer');
      return n;
    }),

  // Maximum age (in seconds) of a cached exchange rate that may still be
  // served for display-only conversions.  Rates older than this are treated
  // as unavailable.  Must be >= EXCHANGE_RATE_MAX_AGE_SECONDS.
  EXCHANGE_RATE_DISPLAY_MAX_AGE_SECONDS: z
    .string()
    .default('3600')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('EXCHANGE_RATE_DISPLAY_MAX_AGE_SECONDS must be a positive integer');
      return n;
    }),

  // Policy for display-only conversions when the provider is unavailable or
  // the cached rate is stale: "indicative" (serve the stale rate, clearly
  // labelled as indicative) or "unavailable" (return no rate).
  EXCHANGE_RATE_STALE_FALLBACK: z
    .enum(['indicative', 'unavailable'])
    .default('indicative'),

  // Per-request timeout (in milliseconds) for exchange-rate provider calls.
  EXCHANGE_RATE_PROVIDER_TIMEOUT_MS: z
    .string()
    .default('5000')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('EXCHANGE_RATE_PROVIDER_TIMEOUT_MS must be a positive integer');
      return n;
    }),

  // ── Reconciliation worker ─────────────────────────────────────────────────
  // Interval (in milliseconds) between reconciliation worker sweeps.
  RECONCILIATION_INTERVAL_MS: z
    .string()
    .default('30000')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RECONCILIATION_INTERVAL_MS must be a positive integer');
      return n;
    }),

  // Maximum number of events processed per reconciliation sweep.
  RECONCILIATION_BATCH_SIZE: z
    .string()
    .default('100')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RECONCILIATION_BATCH_SIZE must be a positive integer');
      return n;
    }),

  // Maximum number of retry attempts for a transiently failing reconciliation
  // event before it is escalated to the operator review queue.
  RECONCILIATION_MAX_RETRIES: z
    .string()
    .default('5')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RECONCILIATION_MAX_RETRIES must be a positive integer');
      return n;
    }),

  // Base delay (in milliseconds) for exponential backoff between retries.
  RECONCILIATION_RETRY_BASE_DELAY_MS: z
    .string()
    .default('1000')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RECONCILIATION_RETRY_BASE_DELAY_MS must be a positive integer');
      return n;
    }),

  // Maximum delay (in milliseconds) between retries.  Must be >= base delay.
  RECONCILIATION_RETRY_MAX_DELAY_MS: z
    .string()
    .default('60000')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RECONCILIATION_RETRY_MAX_DELAY_MS must be a positive integer');
      return n;
    }),

  // ── Payment receipts ──────────────────────────────────────────────────────
  // Lifetime (in seconds) of signed receipt download URLs.  Kept short so
  // leaked links expire quickly.
  RECEIPT_SIGNED_URL_TTL_SECONDS: z
    .string()
    .default('300')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RECEIPT_SIGNED_URL_TTL_SECONDS must be a positive integer');
      return n;
    }),

  // ── Geocoding ─────────────────────────────────────────────────────────────
  GEOCODING_API_KEY: z.string().optional(),
  // hCaptcha bot protection (set HCAPTCHA_ENABLED=false to bypass in dev)
  HCAPTCHA_SECRET_KEY: z.string().optional(),
  HCAPTCHA_ENABLED: z.string().optional(),

  // ── Email webhook ─────────────────────────────────────────────────────────
  // HMAC-SHA256 secret used to verify inbound delivery-status webhooks from
  // the SMTP/ESP provider.  When unset all webhook requests are rejected.
  EMAIL_WEBHOOK_SECRET: z.string().optional(),

  // ── Booking rate limits ────────────────────────────────────────────────────
  // Per-user rate limit window for booking creation, in milliseconds.
  // Default: 60 000 ms (1 minute).
  BOOKING_RATE_LIMIT_WINDOW_MS: z
    .string()
    .default('60000')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('BOOKING_RATE_LIMIT_WINDOW_MS must be a positive integer');
      return n;
    }),

  // Maximum number of booking creation requests per user per window.
  // Default: 5 requests per window.
  BOOKING_RATE_LIMIT_MAX: z
    .string()
    .default('5')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('BOOKING_RATE_LIMIT_MAX must be a positive integer');
      return n;
    }),

  // ── Booking expiry ────────────────────────────────────────────────────────
  // Hours before a Pending booking automatically expires (default: 24 h).
  PENDING_BOOKING_EXPIRY_HOURS: z
    .string()
    .default('24')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) throw new Error('PENDING_BOOKING_EXPIRY_HOURS must be positive');
      return n;
    }),

  // ── Calendar feed ─────────────────────────────────────────────────────────
  // HMAC secret used to sign calendar feed subscription URLs.
  // Falls back to JWT_SECRET in code when unset.
  CALENDAR_FEED_SECRET: z.string().optional(),

  // ── Body size limits ───────────────────────────────────────────────────────
  // Maximum size for JSON request bodies (Express body-parser format: "1mb", "512kb", etc.)
  // Upload routes (multipart/form-data) are governed by multer limits, not this value.
  JSON_BODY_LIMIT: z.string().default('1mb'),

  // ── Property image upload limits ──────────────────────────────────────────
  MAX_IMAGES_PER_PROPERTY: z
    .string()
    .default('15')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('MAX_IMAGES_PER_PROPERTY must be a positive integer');
      return n;
    }),

  MAX_IMAGE_SIZE_BYTES: z
    .string()
    .default('5242880') // 5 MB
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('MAX_IMAGE_SIZE_BYTES must be a positive integer');
      return n;
    }),

  // ── Observability ─────────────────────────────────────────────────────────
  // Minimum log level: debug | info | warn | error  (default: info)
  LOG_LEVEL: z
    .enum(['debug', 'info', 'warn', 'error'])
    .default('info'),

  // Bearer token required to scrape /metrics.
  // When unset the endpoint is restricted to localhost only.
  METRICS_TOKEN: z.string().optional(),

  // Distributed tracing sample rate (0.0 to 1.0). Default: 0.1 (10%)
  TRACE_SAMPLE_RATE: z
    .string()
    .default('0.1')
    .transform((v) => {
      const n = Number(v);
      if (isNaN(n) || n < 0 || n > 1) throw new Error('TRACE_SAMPLE_RATE must be between 0 and 1');
      return n;
    }),

  // Deployment version for trace tagging
  DEPLOYMENT_VERSION: z.string().optional(),

  // Probe configuration
  PROBES_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  PROBE_LOCATION: z.string().optional(),
  FRONTEND_URL: z.string().url().optional(),
  API_URL: z.string().url().optional(),
  PROBE_TEST_EMAIL: z.string().email().optional(),
  PROBE_TEST_PASSWORD: z.string().optional(),
  PROBE_BOOKING_EMAIL: z.string().email().optional(),
  PROBE_BOOKING_PASSWORD: z.string().optional(),

  // ── Security headers ──────────────────────────────────────────────────────
  // Set to "true" to force-enable HSTS even outside NODE_ENV=production.
  // Useful when running behind a TLS-terminating proxy in staging.
  HSTS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true'),

  // ── Data retention ────────────────────────────────────────────────────────
  // How often the full retention sweep runs, in hours. Default: 24 (once/day).
  RETENTION_INTERVAL_HOURS: z
    .string()
    .default('24')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) throw new Error('RETENTION_INTERVAL_HOURS must be a positive number');
      return n;
    }),

  // Maximum rows deleted per table per retention run. Default: 500.
  // Lower this on high-traffic databases to reduce lock contention.
  RETENTION_BATCH_SIZE: z
    .string()
    .default('500')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_BATCH_SIZE must be a positive integer');
      return n;
    }),

  // Set to "true" to run a live (non-dry-run) retention sweep 60 s after
  // startup.  Useful for one-off cleanups after a policy change is deployed.
  // The dry-run preview always fires at startup regardless of this flag.
  RETENTION_RUN_ON_STARTUP: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),

  // ── Retention windows ─────────────────────────────────────────────────────
  // Each window controls how long a data class is kept before deletion.
  // All values are in DAYS unless the variable name says HOURS.

  // Expired wallet challenge tokens (hours — they have a 10-min DB TTL).
  RETENTION_WALLET_CHALLENGES_HOURS: z
    .string()
    .default('1')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) throw new Error('RETENTION_WALLET_CHALLENGES_HOURS must be positive');
      return n;
    }),

  // Password reset tokens past their expiry timestamp.
  RETENTION_PASSWORD_RESET_TOKENS_DAYS: z
    .string()
    .default('7')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_PASSWORD_RESET_TOKENS_DAYS must be a positive integer');
      return n;
    }),

  // Blockchain operation logs.
  RETENTION_BLOCKCHAIN_LOGS_DAYS: z
    .string()
    .default('90')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_BLOCKCHAIN_LOGS_DAYS must be a positive integer');
      return n;
    }),

  // Blockchain→DB sync log rows.
  RETENTION_SYNC_LOG_DAYS: z
    .string()
    .default('30')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_SYNC_LOG_DAYS must be a positive integer');
      return n;
    }),

  // Read notifications (shorter window — already actioned).
  RETENTION_NOTIFICATIONS_READ_DAYS: z
    .string()
    .default('90')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_NOTIFICATIONS_READ_DAYS must be a positive integer');
      return n;
    }),

  // Unread notifications (longer window — user may not have seen them yet).
  RETENTION_NOTIFICATIONS_UNREAD_DAYS: z
    .string()
    .default('180')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_NOTIFICATIONS_UNREAD_DAYS must be a positive integer');
      return n;
    }),

  // Search analytics query records.
  RETENTION_SEARCH_ANALYTICS_DAYS: z
    .string()
    .default('365')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_SEARCH_ANALYTICS_DAYS must be a positive integer');
      return n;
    }),

  // Deduplicated property view tracking rows.
  RETENTION_PROPERTY_VIEWS_DAYS: z
    .string()
    .default('90')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_PROPERTY_VIEWS_DAYS must be a positive integer');
      return n;
    }),

  // Failed / timed-out payment intent records (no active dispute).
  RETENTION_PAYMENTS_FAILED_DAYS: z
    .string()
    .default('90')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_PAYMENTS_FAILED_DAYS must be a positive integer');
      return n;
    }),

  // Soft-deleted properties (deleted_at IS NOT NULL, no active dispute).
  RETENTION_SOFT_DELETED_PROPERTIES_DAYS: z
    .string()
    .default('180')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_SOFT_DELETED_PROPERTIES_DAYS must be a positive integer');
      return n;
    }),

  // Completed or cancelled account deletion request records.
  RETENTION_ACCOUNT_DELETIONS_CLOSED_DAYS: z
    .string()
    .default('30')
    .transform((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('RETENTION_ACCOUNT_DELETIONS_CLOSED_DAYS must be a positive integer');
      return n;
    }),
}).superRefine((value, ctx) => {
  // ── Deployment manifest guards ────────────────────────────────────────────
  // Verification needs a manifest source; fail fast rather than silently
  // skipping integrity checks in production.
  if (value.CONTRACT_MANIFEST_VERIFY && !value.CONTRACT_MANIFEST_PATH && !value.CONTRACT_MANIFEST_URL) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CONTRACT_MANIFEST_VERIFY'],
      message: 'CONTRACT_MANIFEST_VERIFY requires CONTRACT_MANIFEST_PATH or CONTRACT_MANIFEST_URL',
    });
  }

  // A signature without a manifest to verify is meaningless.
  if (value.CONTRACT_MANIFEST_SIGNATURE && !value.CONTRACT_MANIFEST_PATH && !value.CONTRACT_MANIFEST_URL) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CONTRACT_MANIFEST_SIGNATURE'],
      message: 'CONTRACT_MANIFEST_SIGNATURE requires CONTRACT_MANIFEST_PATH or CONTRACT_MANIFEST_URL',
    });
  }

  // ── Stellar network consistency ─────────────────────────────────────────
  // STELLAR_NETWORK has no silent default.  Local development may opt into
  // the testnet default explicitly; every other environment must declare it.
  if (value.STELLAR_NETWORK === undefined) {
    if (value.STELLAR_ALLOW_LOCAL_DEFAULTS && value.NODE_ENV !== 'production') {
      // Resolved to testnet below via resolveStellarNetwork().
    } else {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['STELLAR_NETWORK'],
        message:
          'STELLAR_NETWORK is required (set it to "testnet" or "mainnet"; ' +
          'local development may opt into the testnet default with STELLAR_ALLOW_LOCAL_DEFAULTS=true)',
      });
    }
  }

  if (value.STELLAR_ALLOW_LOCAL_DEFAULTS && value.NODE_ENV === 'production') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['STELLAR_ALLOW_LOCAL_DEFAULTS'],
      message: 'STELLAR_ALLOW_LOCAL_DEFAULTS must not be enabled in production',
    });
  }

  const activeNetwork = value.STELLAR_NETWORK ?? 'testnet';

  // The passphrase is derived from STELLAR_NETWORK.  If an explicit
  // passphrase is supplied it must agree, so a mainnet/testnet mismatch is
  // rejected at startup rather than producing unusable transactions.
  const derivedPassphrase = STELLAR_NETWORK_PASSPHRASES[activeNetwork];
  if (
    value.STELLAR_NETWORK_PASSPHRASE !== undefined &&
    value.STELLAR_NETWORK_PASSPHRASE !== derivedPassphrase
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['STELLAR_NETWORK_PASSPHRASE'],
      message:
        `STELLAR_NETWORK_PASSPHRASE does not match STELLAR_NETWORK='${activeNetwork}' ` +
        `(expected '${derivedPassphrase}')`,
    });
  }

  // A manifest describing a different network than the active one is a
  // deployment misconfiguration, regardless of NODE_ENV.
  if (value.CONTRACT_MANIFEST_NETWORK && value.CONTRACT_MANIFEST_NETWORK !== activeNetwork) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CONTRACT_MANIFEST_NETWORK'],
      message: `CONTRACT_MANIFEST_NETWORK ('${value.CONTRACT_MANIFEST_NETWORK}') must match STELLAR_NETWORK ('${activeNetwork}')`,
    });
  }

  // Polling backoff must be bounded and monotonic.
  if (value.STELLAR_TX_POLL_MAX_DELAY_MS < value.STELLAR_TX_POLL_BASE_DELAY_MS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['STELLAR_TX_POLL_MAX_DELAY_MS'],
      message: 'STELLAR_TX_POLL_MAX_DELAY_MS must be >= STELLAR_TX_POLL_BASE_DELAY_MS',
    });
  }

  // Display-only rate freshness must be at least as permissive as the
  // payment-critical threshold, otherwise fresh quotes could never be served.
  if (value.EXCHANGE_RATE_DISPLAY_MAX_AGE_SECONDS < value.EXCHANGE_RATE_MAX_AGE_SECONDS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['EXCHANGE_RATE_DISPLAY_MAX_AGE_SECONDS'],
      message: 'EXCHANGE_RATE_DISPLAY_MAX_AGE_SECONDS must be >= EXCHANGE_RATE_MAX_AGE_SECONDS',
    });
  }

  // Reconciliation retry backoff must be bounded and monotonic.
  if (value.RECONCILIATION_RETRY_MAX_DELAY_MS < value.RECONCILIATION_RETRY_BASE_DELAY_MS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['RECONCILIATION_RETRY_MAX_DELAY_MS'],
      message: 'RECONCILIATION_RETRY_MAX_DELAY_MS must be >= RECONCILIATION_RETRY_BASE_DELAY_MS',
    });
  }

  // Production must name its browser origins explicitly. The development default
  // (localhost) must never become the production allowlist by omission.
  if (value.NODE_ENV !== 'production') return;

  // Production must verify contract IDs against a manifest when one is
  // configured, and must never run with escrow evidence checks disabled.
  if (!value.ESCROW_REQUIRE_VERIFIED_EVENTS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['ESCROW_REQUIRE_VERIFIED_EVENTS'],
      message: 'ESCROW_REQUIRE_VERIFIED_EVENTS must not be disabled in production',
    });
  }

  if (!value.ESCROW_SURFACE_STATE_MISMATCH) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['ESCROW_SURFACE_STATE_MISMATCH'],
      message: 'ESCROW_SURFACE_STATE_MISMATCH must not be disabled in production',
    });
  }

  // Production must declare the contract IDs it operates with — a missing ID
  // would otherwise surface as a runtime failure on the first payment.
  if (!value.PROPERTY_LISTING_CONTRACT_ID) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['PROPERTY_LISTING_CONTRACT_ID'],
      message: 'PROPERTY_LISTING_CONTRACT_ID is required in production',
    });
  }

  if (!value.BOOKING_CONTRACT_ID) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['BOOKING_CONTRACT_ID'],
      message: 'BOOKING_CONTRACT_ID is required in production',
    });
  }

  if (!process.env.CORS_ORIGIN?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CORS_ORIGIN'],
      message: 'CORS_ORIGIN must be set explicitly in production',
    });
    return;
  }

  for (const origin of value.CORS_ORIGIN) {
    if (!origin.startsWith('https://')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CORS_ORIGIN'],
        message: `Production CORS origin must use https:// (got '${origin}')`,
      });
    }
  }

  // Production deployments sit behind at least one proxy (load balancer /
  // ingress).  Running with zero trusted hops there would key rate limits on
  // the proxy's address, grouping every client together — require an explicit
  // topology instead of silently falling back to the default.
  if (!process.env.TRUSTED_PROXY_HOPS?.trim() && value.TRUSTED_PROXY_CIDRS.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['TRUSTED_PROXY_HOPS'],
      message:
        'TRUSTED_PROXY_HOPS (or TRUSTED_PROXY_CIDRS) must be set explicitly in production so client IPs are derived from trusted hops only',
    });
  }
});

// ── Stellar network constants ─────────────────────────────────────────────────

/**
 * Canonical network passphrases keyed by the supported network names.
 * These are the only valid passphrases — the active one is always derived
 * from STELLAR_NETWORK.
 */
export const STELLAR_NETWORK_PASSPHRASES = {
  testnet: 'Test SDF Network ; September 2015',
  mainnet: 'Public Global Stellar Network ; September 2015',
} as const;

export type StellarNetwork = keyof typeof STELLAR_NETWORK_PASSPHRASES;

/** Default public RPC (Soroban) endpoints per network. */
export const STELLAR_DEFAULT_RPC_URLS: Record<StellarNetwork, string> = {
  testnet: 'https://soroban-testnet.stellar.org',
  mainnet: 'https://soroban.stellar.org',
};

// ── Type export ───────────────────────────────────────────────────────────────

export type Environment = z.infer<typeof envSchema>;

// ── Validation ────────────────────────────────────────────────────────────────

/**
 * Parse and validate all environment variables.
 * Logs every problem aggregated together, then exits with code 1 so the
 * container/process doesn't start in a broken state.
 */
function validateEnv(): Environment {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const lines: string[] = ['', '❌  Environment validation failed — fix the issues below before starting the server:', ''];

    for (const issue of result.error.issues) {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      lines.push(`  • ${path}: ${issue.message}`);
    }

    lines.push('');
    console.error(lines.join('\n'));
    process.exit(1);
  }

  // Freeze so accidental mutation is caught at runtime
  return Object.freeze(result.data) as Environment;
}

export const env: Readonly<Environment> = validateEnv();

// ── Derived Stellar configuration ─────────────────────────────────────────────

/**
 * The active Stellar network configuration, derived from validated env.
 *
 * Consumers (wallet utilities, stellar.service.ts, payment service, sync)
 * must read the network from here rather than from `process.env` directly so
 * that the network, passphrase, RPC URL and contract IDs always agree.
 */
export interface StellarNetworkConfig {
  /** Active network name. */
  network: StellarNetwork;
  /** Network passphrase derived from `network`. */
  networkPassphrase: string;
  /** RPC endpoint for the active network (override or canonical default). */
  rpcUrl: string;
  /** Contract IDs for the active network (may be undefined if unset). */
  propertyListingContractId?: string;
  bookingContractId?: string;
  /** Bounded confirmation polling parameters. */
  confirmation: {
    maxPollAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
  };
}

/**
 * Resolve the active network.  Validation guarantees STELLAR_NETWORK is set
 * unless local defaults were explicitly opted into outside production.
 */
export function resolveStellarNetwork(
  network: StellarNetwork | undefined,
  allowLocalDefaults: boolean,
): StellarNetwork {
  if (network) return network;
  if (allowLocalDefaults) return 'testnet';
  throw new Error('STELLAR_NETWORK is not configured');
}

const activeStellarNetwork = resolveStellarNetwork(
  env.STELLAR_NETWORK,
  env.STELLAR_ALLOW_LOCAL_DEFAULTS,
);

export const stellarConfig: Readonly<StellarNetworkConfig> = Object.freeze({
  network: activeStellarNetwork,
  networkPassphrase: STELLAR_NETWORK_PASSPHRASES[activeStellarNetwork],
  rpcUrl: env.STELLAR_RPC_URL ?? STELLAR_DEFAULT_RPC_URLS[activeStellarNetwork],
  propertyListingContractId: env.PROPERTY_LISTING_CONTRACT_ID,
  bookingContractId: env.BOOKING_CONTRACT_ID,
  confirmation: Object.freeze({
    maxPollAttempts: env.STELLAR_TX_MAX_POLL_ATTEMPTS,
    baseDelayMs: env.STELLAR_TX_POLL_BASE_DELAY_MS,
    maxDelayMs: env.STELLAR_TX_POLL_MAX_DELAY_MS,
  }),
});
