-- 00068_notification_delivery_attempts.sql
-- Durable notification delivery attempt tracking and dead-letter support.
--
-- Tracks per-notification, per-channel delivery attempts so that transient
-- provider failures can be retried with bounded exponential backoff without
-- creating duplicate notifications, while permanent failures become visible
-- to operators via a dead_letter status.
--
-- NOTE: This table intentionally stores no message content, recipient
-- addresses, or provider secrets. Only identifiers, status, retry metadata,
-- and sanitized error classification/codes are persisted.

BEGIN;

CREATE TABLE IF NOT EXISTS notification_delivery_attempts (
    id                BIGSERIAL PRIMARY KEY,
    notification_id   BIGINT NOT NULL,
    user_id           BIGINT NOT NULL,
    channel           VARCHAR(32) NOT NULL,
    deduplication_key VARCHAR(255) NOT NULL,
    attempt_count     INTEGER NOT NULL DEFAULT 0,
    status            VARCHAR(16) NOT NULL DEFAULT 'queued',
    next_retry_at     TIMESTAMPTZ,
    last_attempt_at   TIMESTAMPTZ,
    error_class       VARCHAR(16),
    error_code        VARCHAR(128),
    error_message     TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT notification_delivery_attempts_channel_check
        CHECK (channel IN ('email', 'push', 'in_app')),
    CONSTRAINT notification_delivery_attempts_status_check
        CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'dead_letter')),
    CONSTRAINT notification_delivery_attempts_error_class_check
        CHECK (error_class IS NULL OR error_class IN ('transient', 'permanent', 'ambiguous')),
    CONSTRAINT notification_delivery_attempts_attempt_count_check
        CHECK (attempt_count >= 0),
    CONSTRAINT notification_delivery_attempts_dedup_key_check
        CHECK (length(deduplication_key) > 0)
);

-- Prevent duplicate enqueue of the same notification/channel/dedup key.
-- Only one active (non-terminal) attempt row may exist per key; terminal
-- rows (sent / dead_letter) are excluded so history can be retained.
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_delivery_attempts_active
    ON notification_delivery_attempts (notification_id, channel, deduplication_key)
    WHERE status IN ('queued', 'sending', 'failed');

-- Worker claiming: find due work ordered by next retry time.
CREATE INDEX IF NOT EXISTS idx_notification_delivery_attempts_claim
    ON notification_delivery_attempts (status, next_retry_at)
    WHERE status IN ('queued', 'failed');

-- In-flight visibility for stuck 'sending' rows (e.g. after worker crash).
CREATE INDEX IF NOT EXISTS idx_notification_delivery_attempts_sending
    ON notification_delivery_attempts (status, last_attempt_at)
    WHERE status = 'sending';

-- Operator visibility into dead letters, including aged dead letters.
CREATE INDEX IF NOT EXISTS idx_notification_delivery_attempts_dead_letter
    ON notification_delivery_attempts (updated_at)
    WHERE status = 'dead_letter';

-- Lookup by notification and user for delivery outcome reporting.
CREATE INDEX IF NOT EXISTS idx_notification_delivery_attempts_notification
    ON notification_delivery_attempts (notification_id);

CREATE INDEX IF NOT EXISTS idx_notification_delivery_attempts_user
    ON notification_delivery_attempts (user_id, channel);

-- Keep updated_at current on every row modification.
CREATE OR REPLACE FUNCTION set_notification_delivery_attempts_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_notification_delivery_attempts_updated_at
    ON notification_delivery_attempts;

CREATE TRIGGER trg_notification_delivery_attempts_updated_at
    BEFORE UPDATE ON notification_delivery_attempts
    FOR EACH ROW
    EXECUTE FUNCTION set_notification_delivery_attempts_updated_at();

COMMIT;