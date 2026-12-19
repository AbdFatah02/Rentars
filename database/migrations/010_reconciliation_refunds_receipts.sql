-- 010_reconciliation_refunds_receipts.sql
-- Forward-only, idempotent migration:
--   * Issue 055: durable reconciliation worker infrastructure
--   * Issue 056: traceable refund lifecycle
--   * Issue 057: immutable payment receipt snapshots
--
-- Safe to re-run: every object is created with IF NOT EXISTS and every
-- constraint/index addition is guarded.

BEGIN;

-- ============================================================================
-- Issue 055: Reconciliation infrastructure
-- ============================================================================

-- Durable worker checkpoints. One row per worker key; the worker resumes from
-- last_processed_cursor without skipping events after a restart.
CREATE TABLE IF NOT EXISTS reconciliation_checkpoints (
    id                      BIGSERIAL PRIMARY KEY,
    worker_key              TEXT        NOT NULL,
    last_processed_cursor   TEXT,
    last_processed_sequence BIGINT      NOT NULL DEFAULT 0,
    last_processed_at       TIMESTAMPTZ,
    lease_owner             TEXT,
    lease_expires_at        TIMESTAMPTZ,
    metadata                JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT reconciliation_checkpoints_worker_key_unique UNIQUE (worker_key),
    CONSTRAINT reconciliation_checkpoints_sequence_non_negative CHECK (last_processed_sequence >= 0)
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_checkpoints_updated_at
    ON reconciliation_checkpoints (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_reconciliation_checkpoints_lease_expires_at
    ON reconciliation_checkpoints (lease_expires_at)
    WHERE lease_expires_at IS NOT NULL;

-- Idempotent provider event ingestion. provider_event_id is globally unique so
-- replaying the same event can never apply a state transition twice.
CREATE TABLE IF NOT EXISTS provider_event_dedup (
    id                      BIGSERIAL PRIMARY KEY,
    provider                TEXT        NOT NULL,
    provider_event_id       TEXT        NOT NULL,
    event_type              TEXT        NOT NULL,
    payload_hash            TEXT        NOT NULL,
    payload                 JSONB       NOT NULL DEFAULT '{}'::jsonb,
    signature               TEXT,
    signature_algorithm     TEXT,
    signature_verified      BOOLEAN     NOT NULL DEFAULT FALSE,
    signature_verified_at   TIMESTAMPTZ,
    verification_error      TEXT,
    processing_status       TEXT        NOT NULL DEFAULT 'received',
    processing_attempts     INTEGER     NOT NULL DEFAULT 0,
    first_received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_received_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at            TIMESTAMPTZ,
    CONSTRAINT provider_event_dedup_provider_event_id_unique UNIQUE (provider_event_id),
    CONSTRAINT provider_event_dedup_status_check
        CHECK (processing_status IN ('received', 'processing', 'processed', 'duplicate', 'failed', 'quarantined')),
    CONSTRAINT provider_event_dedup_attempts_non_negative CHECK (processing_attempts >= 0)
);

CREATE INDEX IF NOT EXISTS idx_provider_event_dedup_provider_event
    ON provider_event_dedup (provider, provider_event_id);

CREATE INDEX IF NOT EXISTS idx_provider_event_dedup_status
    ON provider_event_dedup (processing_status, first_received_at);

CREATE INDEX IF NOT EXISTS idx_provider_event_dedup_unverified
    ON provider_event_dedup (provider, first_received_at)
    WHERE signature_verified = FALSE;

-- Operator review queue for unmatched / inconsistent events. Transient delays
-- are classified separately from amount, account and booking mismatches.
CREATE TABLE IF NOT EXISTS reconciliation_review_queue (
    id                      BIGSERIAL PRIMARY KEY,
    provider_event_dedup_id BIGINT      REFERENCES provider_event_dedup (id) ON DELETE SET NULL,
    provider                TEXT        NOT NULL,
    provider_event_id       TEXT,
    provider_transaction_id TEXT,
    booking_id              BIGINT,
    payment_id              BIGINT,
    discrepancy_class       TEXT        NOT NULL,
    discrepancy_detail      TEXT,
    expected_state          JSONB       NOT NULL DEFAULT '{}'::jsonb,
    observed_state          JSONB       NOT NULL DEFAULT '{}'::jsonb,
    severity                TEXT        NOT NULL DEFAULT 'warning',
    status                  TEXT        NOT NULL DEFAULT 'open',
    retry_count             INTEGER     NOT NULL DEFAULT 0,
    next_retry_at           TIMESTAMPTZ,
    assigned_to             TEXT,
    resolution_note         TEXT,
    resolved_by             TEXT,
    resolved_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT reconciliation_review_queue_class_check
        CHECK (discrepancy_class IN ('transient_delay', 'amount_mismatch', 'account_mismatch', 'booking_mismatch')),
    CONSTRAINT reconciliation_review_queue_status_check
        CHECK (status IN ('open', 'in_review', 'retrying', 'resolved', 'dismissed')),
    CONSTRAINT reconciliation_review_queue_severity_check
        CHECK (severity IN ('info', 'warning', 'critical')),
    CONSTRAINT reconciliation_review_queue_retry_count_non_negative CHECK (retry_count >= 0)
);

-- Queue age: open items ordered by creation time.
CREATE INDEX IF NOT EXISTS idx_reconciliation_review_queue_age
    ON reconciliation_review_queue (created_at)
    WHERE status IN ('open', 'in_review', 'retrying');

-- Failure class: group and count by discrepancy classification.
CREATE INDEX IF NOT EXISTS idx_reconciliation_review_queue_failure_class
    ON reconciliation_review_queue (discrepancy_class, status, created_at);

CREATE INDEX IF NOT EXISTS idx_reconciliation_review_queue_booking
    ON reconciliation_review_queue (booking_id)
    WHERE booking_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reconciliation_review_queue_next_retry
    ON reconciliation_review_queue (next_retry_at)
    WHERE next_retry_at IS NOT NULL AND status IN ('open', 'retrying');

CREATE INDEX IF NOT EXISTS idx_reconciliation_review_queue_provider_event
    ON reconciliation_review_queue (provider, provider_event_id);

-- ============================================================================
-- Issue 056: Refund lifecycle
-- ============================================================================

-- Refund requests: policy decision, calculation, provider transaction and
-- settlement are tracked as distinct, auditable stages.
CREATE TABLE IF NOT EXISTS refund_requests (
    id                          BIGSERIAL PRIMARY KEY,
    booking_id                  BIGINT      NOT NULL,
    payment_id                  BIGINT,
    requested_by                TEXT,
    request_reason              TEXT,
    booking_policy_version      TEXT,
    policy_decision             JSONB       NOT NULL DEFAULT '{}'::jsonb,
    calculated_amount           NUMERIC(20, 8),
    currency                    TEXT,
    captured_amount             NUMERIC(20, 8),
    remaining_refundable_amount NUMERIC(20, 8),
    final_amount                NUMERIC(20, 8),
    provider                    TEXT,
    provider_transaction_ref    TEXT,
    provider_status             TEXT,
    status                      TEXT        NOT NULL DEFAULT 'requested',
    failure_code                TEXT,
    failure_message             TEXT,
    retry_count                 INTEGER     NOT NULL DEFAULT 0,
    next_retry_at               TIMESTAMPTZ,
    idempotency_key             TEXT,
    requested_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    calculated_at               TIMESTAMPTZ,
    submitted_at                TIMESTAMPTZ,
    settled_at                  TIMESTAMPTZ,
    failed_at                   TIMESTAMPTZ,
    created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT refund_requests_status_check
        CHECK (status IN ('requested', 'calculated', 'pending', 'processing', 'partial', 'completed', 'failed', 'cancelled')),
    CONSTRAINT refund_requests_amounts_non_negative
        CHECK (
            (calculated_amount IS NULL OR calculated_amount >= 0)
            AND (captured_amount IS NULL OR captured_amount >= 0)
            AND (remaining_refundable_amount IS NULL OR remaining_refundable_amount >= 0)
            AND (final_amount IS NULL OR final_amount >= 0)
        ),
    CONSTRAINT refund_requests_retry_count_non_negative CHECK (retry_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_refund_requests_booking
    ON refund_requests (booking_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_refund_requests_payment
    ON refund_requests (payment_id)
    WHERE payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_refund_requests_status
    ON refund_requests (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_refund_requests_provider_txn
    ON refund_requests (provider, provider_transaction_ref)
    WHERE provider_transaction_ref IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_refund_requests_idempotency_key
    ON refund_requests (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Append-only audit trail of refund state transitions and adjustments.
CREATE TABLE IF NOT EXISTS refund_request_events (
    id                  BIGSERIAL PRIMARY KEY,
    refund_request_id   BIGINT      NOT NULL REFERENCES refund_requests (id) ON DELETE CASCADE,
    event_type          TEXT        NOT NULL,
    from_status         TEXT,
    to_status           TEXT,
    amount              NUMERIC(20, 8),
    currency            TEXT,
    booking_policy_version TEXT,
    provider_transaction_ref TEXT,
    actor               TEXT,
    detail              JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_refund_request_events_request
    ON refund_request_events (refund_request_id, created_at);

-- ============================================================================
-- Issue 057: Immutable receipt snapshots
-- ============================================================================

-- Receipts are generated once from verified ledger records and keyed by
-- booking + payment completion. Regeneration only happens through the
-- correction audit path below.
CREATE TABLE IF NOT EXISTS receipt_snapshots (
    id                      BIGSERIAL PRIMARY KEY,
    booking_id              BIGINT      NOT NULL,
    payment_id              BIGINT      NOT NULL,
    payment_completion_ref  TEXT        NOT NULL,
    receipt_number          TEXT        NOT NULL,
    currency                TEXT        NOT NULL,
    amount_paid             NUMERIC(20, 8) NOT NULL,
    amount_refunded         NUMERIC(20, 8) NOT NULL DEFAULT 0,
    net_amount              NUMERIC(20, 8) NOT NULL,
    fees                    JSONB       NOT NULL DEFAULT '[]'::jsonb,
    line_items              JSONB       NOT NULL DEFAULT '[]'::jsonb,
    transaction_references  JSONB       NOT NULL DEFAULT '[]'::jsonb,
    participant_display     JSONB       NOT NULL DEFAULT '{}'::jsonb,
    snapshot_payload        JSONB       NOT NULL,
    snapshot_hash           TEXT        NOT NULL,
    storage_path            TEXT,
    is_current              BOOLEAN     NOT NULL DEFAULT TRUE,
    superseded_by_id        BIGINT      REFERENCES receipt_snapshots (id) ON DELETE SET NULL,
    generated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT receipt_snapshots_amounts_non_negative
        CHECK (amount_paid >= 0 AND amount_refunded >= 0),
    CONSTRAINT receipt_snapshots_net_amount_check
        CHECK (net_amount = amount_paid - amount_refunded),
    CONSTRAINT receipt_snapshots_receipt_number_unique UNIQUE (receipt_number)
);

-- One current snapshot per booking + payment completion.
CREATE UNIQUE INDEX IF NOT EXISTS idx_receipt_snapshots_current_key
    ON receipt_snapshots (booking_id, payment_completion_ref)
    WHERE is_current = TRUE;

CREATE INDEX IF NOT EXISTS idx_receipt_snapshots_booking
    ON receipt_snapshots (booking_id, generated_at DESC);

CREATE INDEX IF NOT EXISTS idx_receipt_snapshots_payment
    ON receipt_snapshots (payment_id);

-- Auditable correction path for regenerating a receipt snapshot.
CREATE TABLE IF NOT EXISTS receipt_snapshot_corrections (
    id                      BIGSERIAL PRIMARY KEY,
    receipt_snapshot_id     BIGINT      NOT NULL REFERENCES receipt_snapshots (id) ON DELETE CASCADE,
    replacement_snapshot_id BIGINT      REFERENCES receipt_snapshots (id) ON DELETE SET NULL,
    reason                  TEXT        NOT NULL,
    requested_by            TEXT        NOT NULL,
    approved_by             TEXT,
    detail                  JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_receipt_snapshot_corrections_snapshot
    ON receipt_snapshot_corrections (receipt_snapshot_id, created_at DESC);

-- ============================================================================
-- Row Level Security: restrict access to the service role
-- ============================================================================

ALTER TABLE reconciliation_checkpoints      ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_event_dedup            ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconciliation_review_queue     ENABLE ROW LEVEL SECURITY;
ALTER TABLE refund_requests                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE refund_request_events           ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_snapshots               ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_snapshot_corrections    ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
    tbl TEXT;
    pol TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'reconciliation_checkpoints',
        'provider_event_dedup',
        'reconciliation_review_queue',
        'refund_requests',
        'refund_request_events',
        'receipt_snapshots',
        'receipt_snapshot_corrections'
    ]
    LOOP
        pol := 'service_role_all_' || tbl;
        IF NOT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE schemaname = current_schema()
              AND tablename = tbl
              AND policyname = pol
        ) THEN
            EXECUTE format(
                'CREATE POLICY %I ON %I FOR ALL TO service_role USING (true) WITH CHECK (true)',
                pol, tbl
            );
        END IF;
    END LOOP;
END
$$;

COMMIT;