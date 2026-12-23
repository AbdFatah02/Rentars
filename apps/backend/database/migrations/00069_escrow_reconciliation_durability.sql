-- 00069_escrow_reconciliation_durability.sql (#877)
--
-- Adds durable attempt metadata for escrow reconciliation so retries survive
-- process restarts and ambiguous/permanent failures can be routed to manual
-- review distinct from a confirmed on-chain failure.
--
-- Forward-only, additive (nullable columns / safe default), idempotent via
-- IF NOT EXISTS so it is safe to re-run.

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS reconcile_next_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reconcile_last_error_class TEXT,
  ADD COLUMN IF NOT EXISTS reconcile_provider_event_id TEXT,
  ADD COLUMN IF NOT EXISTS reconcile_last_safe_state TEXT,
  ADD COLUMN IF NOT EXISTS escrow_manual_review_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escrow_manual_review_notified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escrow_recovered_notified_at TIMESTAMPTZ;

-- Index to efficiently select only bookings whose backoff window has elapsed.
CREATE INDEX IF NOT EXISTS idx_bookings_reconcile_next_attempt
  ON bookings (reconcile_next_attempt_at)
  WHERE status = 'pending' AND escrow_hash IS NOT NULL;

COMMENT ON COLUMN bookings.reconcile_next_attempt_at IS
  'Earliest time the next reconciliation attempt may run (exponential backoff). #877';
COMMENT ON COLUMN bookings.reconcile_last_error_class IS
  'Last error classification observed: transient | ambiguous | permanent. #877';
COMMENT ON COLUMN bookings.reconcile_provider_event_id IS
  'Last blockchain/provider event id processed for this booking, for idempotent dedup. #877';
COMMENT ON COLUMN bookings.reconcile_last_safe_state IS
  'Last known-safe booking status before entering a failure/review path, used to recover cleanly. #877';
COMMENT ON COLUMN bookings.escrow_manual_review_at IS
  'Set when a booking is routed to manual review (ambiguous or exhausted-but-unconfirmed failures). #877';

-- ---------------------------------------------------------------------------
-- #949 / #993: durable escrow operation state machine + request correlation.
--
-- escrow_operations is keyed by (booking_id, operation_key) so a retried
-- create/release/refund always maps to the same durable operation record. The
-- request_fingerprint is persisted before external submission so a retry with a
-- different payload can be detected and rejected. Ambiguous outcomes stay
-- 'ambiguous' until reconciled against the provider.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS escrow_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  operation_key TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  request_fingerprint TEXT NOT NULL,
  provider_reference TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  last_error_class TEXT,
  correlation_id TEXT,
  operation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT escrow_operations_booking_operation_key_unique
    UNIQUE (booking_id, operation_key),
  CONSTRAINT escrow_operations_state_check
    CHECK (state IN ('pending', 'ambiguous', 'succeeded', 'failed')),
  CONSTRAINT escrow_operations_type_check
    CHECK (operation_type IN ('create', 'release', 'refund'))
);

-- Efficient selection of operations whose retry window has elapsed.
CREATE INDEX IF NOT EXISTS idx_escrow_operations_due_retry
  ON escrow_operations (next_retry_at)
  WHERE state IN ('pending', 'ambiguous');

-- Correlation lookups for support/operator tracing.
CREATE INDEX IF NOT EXISTS idx_escrow_operations_correlation_id
  ON escrow_operations (correlation_id)
  WHERE correlation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_escrow_operations_operation_id
  ON escrow_operations (operation_id)
  WHERE operation_id IS NOT NULL;

COMMENT ON TABLE escrow_operations IS
  'Durable per-booking escrow operation state machine (create/release/refund). #949';
COMMENT ON COLUMN escrow_operations.operation_key IS
  'Stable idempotency key for the operation; unique per booking. #949';
COMMENT ON COLUMN escrow_operations.request_fingerprint IS
  'Hash of the request payload persisted before external submission to detect divergent retries. #949';
COMMENT ON COLUMN escrow_operations.state IS
  'pending | ambiguous | succeeded | failed. Ambiguous results stay pending verification. #949';
COMMENT ON COLUMN escrow_operations.provider_reference IS
  'Provider-side reference (e.g. escrow/tx id) used to reconcile ambiguous outcomes. #949';
COMMENT ON COLUMN escrow_operations.correlation_id IS
  'Request correlation id propagated from the originating API request. #993';
COMMENT ON COLUMN escrow_operations.operation_id IS
  'Operation id propagated through deferred work and provider calls. #993';

-- Correlation columns on blockchain_logs so worker/provider events can be
-- traced back to the originating request and booking.
ALTER TABLE blockchain_logs
  ADD COLUMN IF NOT EXISTS correlation_id TEXT,
  ADD COLUMN IF NOT EXISTS booking_id UUID,
  ADD COLUMN IF NOT EXISTS operation_id TEXT;

CREATE INDEX IF NOT EXISTS idx_blockchain_logs_correlation_id
  ON blockchain_logs (correlation_id)
  WHERE correlation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_blockchain_logs_booking_id
  ON blockchain_logs (booking_id)
  WHERE booking_id IS NOT NULL;

COMMENT ON COLUMN blockchain_logs.correlation_id IS
  'Request correlation id for operator tracing across API and workers. #993';
COMMENT ON COLUMN blockchain_logs.booking_id IS
  'Booking this log entry relates to, for correlation lookups. #993';
COMMENT ON COLUMN blockchain_logs.operation_id IS
  'Operation id tying this log entry to a durable escrow operation. #993';

-- Correlation columns on idempotency_keys so deferred work can restore context.
ALTER TABLE idempotency_keys
  ADD COLUMN IF NOT EXISTS correlation_id TEXT,
  ADD COLUMN IF NOT EXISTS booking_id UUID,
  ADD COLUMN IF NOT EXISTS operation_id TEXT;

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_correlation_id
  ON idempotency_keys (correlation_id)
  WHERE correlation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_booking_id
  ON idempotency_keys (booking_id)
  WHERE booking_id IS NOT NULL;

COMMENT ON COLUMN idempotency_keys.correlation_id IS
  'Request correlation id persisted so deferred work can restore context. #993';
COMMENT ON COLUMN idempotency_keys.booking_id IS
  'Booking associated with the idempotent request, for correlation lookups. #993';
COMMENT ON COLUMN idempotency_keys.operation_id IS
  'Operation id associated with the idempotent request. #993';

-- ---------------------------------------------------------------------------
-- #1009 / Issue 116: Escrow state ownership & verified on-chain evidence
-- ---------------------------------------------------------------------------
--
-- Authority model (documented here so it is testable and reviewable):
--   * Terminal escrow states (released / refunded) are CONTRACT-AUTHORIZED only.
--     They may only be entered from a verified, authenticated on-chain event
--     whose evidence is recorded in escrow_verified_events below.
--   * Off-chain actors (provider callbacks, sync service, payment UI) may only
--     RECORD evidence; they cannot move a booking to a terminal state directly.
--   * Pending states (pending / funded / in_progress) are non-terminal and may
--     be advanced by verified evidence or reconciliation, never by raw requests.
--   * On-chain vs provider disagreement is stored explicitly and surfaced for
--     manual review; it is never silently resolved.
--
-- Forward-only, additive, idempotent.

-- Verified on-chain evidence ledger. One row per authenticated chain event.
-- The replay_key is a unique dedup key (chain + contract + event id + tx hash)
-- so a replayed or forged callback cannot be applied twice.
CREATE TABLE IF NOT EXISTS escrow_verified_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  -- Chain identity of the event source (network + escrow contract address).
  chain_network TEXT NOT NULL,
  escrow_contract_address TEXT NOT NULL,
  -- Provider/chain event id and transaction hash used to build the replay key.
  provider_event_id TEXT NOT NULL,
  transaction_hash TEXT NOT NULL,
  -- Amount asserted by the event, in the escrow asset's smallest unit.
  amount NUMERIC(38, 0) NOT NULL,
  asset_code TEXT,
  -- Verified event kind: funded | released | refunded | disputed | resolved.
  event_kind TEXT NOT NULL,
  -- Whether this event is terminal (released/refunded) or pending.
  is_terminal BOOLEAN NOT NULL DEFAULT FALSE,
  -- Deterministic replay/dedup key; uniqueness prevents replay application.
  replay_key TEXT NOT NULL,
  -- Signature/verification evidence captured at ingest time.
  signature_verified BOOLEAN NOT NULL DEFAULT FALSE,
  raw_event JSONB,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT escrow_verified_events_replay_key_uniq UNIQUE (replay_key),
  CONSTRAINT escrow_verified_events_event_kind_chk
    CHECK (event_kind IN ('funded', 'released', 'refunded', 'disputed', 'resolved')),
  CONSTRAINT escrow_verified_events_terminal_kind_chk
    CHECK ((event_kind IN ('released', 'refunded')) = is_terminal),
  CONSTRAINT escrow_verified_events_amount_nonneg_chk CHECK (amount >= 0)
);

CREATE INDEX IF NOT EXISTS idx_escrow_verified_events_booking
  ON escrow_verified_events (booking_id, verified_at DESC);

COMMENT ON TABLE escrow_verified_events IS
  'Authenticated, verified on-chain escrow events. Terminal booking transitions require a matching row here. #1009';
COMMENT ON COLUMN escrow_verified_events.replay_key IS
  'Deterministic dedup key (chain + contract + event id + tx hash); UNIQUE prevents replay application. #1009';
COMMENT ON COLUMN escrow_verified_events.is_terminal IS
  'True only for released/refunded events; terminal booking states require such evidence. #1009';

-- Explicit escrow state ownership + disagreement tracking on bookings.
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS escrow_state TEXT,
  ADD COLUMN IF NOT EXISTS escrow_state_authority TEXT,
  ADD COLUMN IF NOT EXISTS escrow_onchain_state TEXT,
  ADD COLUMN IF NOT EXISTS escrow_provider_state TEXT,
  ADD COLUMN IF NOT EXISTS escrow_state_disagreement BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS escrow_state_disagreement_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escrow_terminal_evidence_id UUID
    REFERENCES escrow_verified_events(id) ON DELETE SET NULL;

COMMENT ON COLUMN bookings.escrow_state IS
  'Authoritative escrow state: pending | funded | in_progress | released | refunded | disputed. #1009';
COMMENT ON COLUMN bookings.escrow_state_authority IS
  'Who last set escrow_state: contract (verified on-chain) | reconciliation | manual_review. Terminal states must be contract. #1009';
COMMENT ON COLUMN bookings.escrow_onchain_state IS
  'Last observed on-chain escrow state, recorded for comparison only (not authoritative on its own). #1009';
COMMENT ON COLUMN bookings.escrow_provider_state IS
  'Last reported provider (Trustless Work) escrow state, recorded for comparison only. #1009';
COMMENT ON COLUMN bookings.escrow_state_disagreement IS
  'True when on-chain and provider states disagree; surfaced for manual review, never silently resolved. #1009';
COMMENT ON COLUMN bookings.escrow_terminal_evidence_id IS
  'Verified on-chain event that authorized the terminal escrow state (released/refunded). #1009';

-- Guard: a booking may only hold a terminal escrow state when it references
-- verified terminal evidence. Enforced at the DB boundary so no off-chain
-- path can mark funds released/refunded without verifiable settlement.
CREATE OR REPLACE FUNCTION bookings_escrow_terminal_requires_evidence()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.escrow_state IN ('released', 'refunded') THEN
    IF NEW.escrow_terminal_evidence_id IS NULL THEN
      RAISE EXCEPTION
        'terminal escrow_state % requires verified terminal evidence (#1009)',
        NEW.escrow_state;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM escrow_verified_events e
      WHERE e.id = NEW.escrow_terminal_evidence_id
        AND e.booking_id = NEW.id
        AND e.is_terminal = TRUE
    ) THEN
      RAISE EXCEPTION
        'terminal escrow_state % requires matching verified terminal evidence for this booking (#1009)',
        NEW.escrow_state;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_bookings_escrow_terminal_requires_evidence ON bookings;
CREATE TRIGGER trg_bookings_escrow_terminal_requires_evidence
  BEFORE INSERT OR UPDATE OF escrow_state, escrow_terminal_evidence_id ON bookings
  FOR EACH ROW
  EXECUTE FUNCTION bookings_escrow_terminal_requires_evidence();

-- ---------------------------------------------------------------------------
-- #957 / Issue 060: Safe fallback behavior for escrow-provider outages
-- ---------------------------------------------------------------------------
--
-- During a Trustless Work / Stellar outage a booking reservation must be
-- separable from escrow confirmation:
--   * A booking may be reserved (hold) without any escrow confirmation. It is
--     never marked paid/escrowed until verified evidence exists.
--   * Unpaid holds expire according to a bounded policy and are released.
--   * Only operations that are safe to defer are queued; each queued operation
--     carries a stable idempotency key so recovery never duplicates work.
--   * Provider availability and reconciliation state are surfaced to users and
--     operators via explicit status fields.
--
-- Forward-only, additive, idempotent.

-- Provider availability / circuit breaker state, observable by operators.
CREATE TABLE IF NOT EXISTS escrow_provider_health (
  provider TEXT PRIMARY KEY,
  availability TEXT NOT NULL DEFAULT 'unknown',
  circuit_state TEXT NOT NULL DEFAULT 'closed',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_success_at TIMESTAMPTZ,
  last_failure_at TIMESTAMPTZ,
  last_error_class TEXT,
  opened_at TIMESTAMPTZ,
  next_probe_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT escrow_provider_health_availability_chk
    CHECK (availability IN ('available', 'degraded', 'unavailable', 'unknown')),
  CONSTRAINT escrow_provider_health_circuit_chk
    CHECK (circuit_state IN ('closed', 'open', 'half_open'))
);

COMMENT ON TABLE escrow_provider_health IS
  'Operational health signal for escrow providers (Trustless Work / Stellar) and circuit breaker state. #957';
COMMENT ON COLUMN escrow_provider_health.availability IS
  'available | degraded | unavailable | unknown. Surfaced to users and operators. #957';
COMMENT ON COLUMN escrow_provider_health.circuit_state IS
  'closed | open | half_open. Open circuit short-circuits synchronous provider calls. #957';

-- Durable deferred operations queue. Only operations that are safe to defer
-- (escrow create/release/refund, reconciliation) are enqueued here. Each row
-- carries a stable idempotency key so recovery cannot duplicate work.
CREATE TABLE IF NOT EXISTS escrow_deferred_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  operation_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 8,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error_class TEXT,
  last_error_message TEXT,
  correlation_id TEXT,
  operation_id TEXT,
  enqueued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT escrow_deferred_operations_idempotency_key_uniq
    UNIQUE (idempotency_key),
  CONSTRAINT escrow_deferred_operations_type_chk
    CHECK (operation_type IN ('create', 'release', 'refund', 'reconcile')),
  CONSTRAINT escrow_deferred_operations_state_chk
    CHECK (state IN ('queued', 'in_progress', 'succeeded', 'failed', 'abandoned'))
);

CREATE INDEX IF NOT EXISTS idx_escrow_deferred_operations_due
  ON escrow_deferred_operations (next_attempt_at)
  WHERE state IN ('queued', 'in_progress');
CREATE INDEX IF NOT EXISTS idx_escrow_deferred_operations_booking
  ON escrow_deferred_operations (booking_id);

COMMENT ON TABLE escrow_deferred_operations IS
  'Durable queue of escrow operations safe to defer during provider outages; idempotency_key prevents duplicates on recovery. #957';
COMMENT ON COLUMN escrow_deferred_operations.idempotency_key IS
  'Stable idempotency key; UNIQUE so recovery never enqueues or executes the same operation twice. #957';
COMMENT ON COLUMN escrow_deferred_operations.payload_fingerprint IS
  'Hash of the deferred payload to detect divergent retries. #957';
COMMENT ON COLUMN escrow_deferred_operations.state IS
  'queued | in_progress | succeeded | failed | abandoned. #957';

-- Reservation / hold and provider-status fields on bookings so a reservation
-- never implies funds are held or escrowed.
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS reservation_state TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS reservation_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reservation_released_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escrow_provider_status TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS escrow_provider_status_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escrow_deferred_operation_id UUID
    REFERENCES escrow_deferred_operations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS escrow_reconciliation_state TEXT NOT NULL DEFAULT 'none';

COMMENT ON COLUMN bookings.reservation_state IS
  'none | held | confirmed | expired | released. A held reservation does NOT imply funds are held or escrowed. #957';
COMMENT ON COLUMN bookings.reservation_expires_at IS
  'When an unpaid hold expires and is released according to policy. #957';
COMMENT ON COLUMN bookings.reservation_released_at IS
  'When the unpaid hold was released/expired. #957';
COMMENT ON COLUMN bookings.escrow_provider_status IS
  'unknown | pending | confirmed | deferred | unavailable. Surfaced to users; never implies paid/escrowed without evidence. #957';
COMMENT ON COLUMN bookings.escrow_reconciliation_state IS
  'none | pending | in_progress | reconciled | manual_review. Operator-facing reconciliation state. #957';

-- Guard: a booking must never be marked paid/escrowed while the provider is
-- unavailable or while escrow is only deferred. Prevents false paid state.
CREATE OR REPLACE FUNCTION bookings_escrow_no_false_paid_state()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.escrow_provider_status = 'confirmed'
     AND NEW.escrow_terminal_evidence_id IS NULL
     AND NEW.escrow_state IS DISTINCT FROM 'funded'
     AND NEW.escrow_state IS DISTINCT FROM 'in_progress'
     AND NEW.escrow_state IS DISTINCT FROM 'released'
     AND NEW.escrow_state IS DISTINCT FROM 'refunded' THEN
    RAISE EXCEPTION
      'escrow_provider_status confirmed requires verified escrow evidence (#957)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_bookings_escrow_no_false_paid_state ON bookings;
CREATE TRIGGER trg_bookings_escrow_no_false_paid_state
  BEFORE INSERT OR UPDATE OF escrow_provider_status, escrow_state ON bookings
  FOR EACH ROW
  EXECUTE FUNCTION bookings_escrow_no_false_paid_state();
