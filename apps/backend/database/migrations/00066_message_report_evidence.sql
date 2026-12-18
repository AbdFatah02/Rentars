-- 00066_message_report_evidence.sql
-- Issue 063: Add abuse controls and reporting for booking messages
--
-- Stores a snapshot of reported message content separately from ordinary
-- `messages` access so that only authorized reviewers can inspect evidence.
-- Also extends the reports target_type constraint to allow 'message' and
-- prevents duplicate reports of the same message by the same reporter.

BEGIN;

-- 1. Allow 'message' as a report target type.
ALTER TABLE reports
    DROP CONSTRAINT IF EXISTS reports_target_type_check;

ALTER TABLE reports
    ADD CONSTRAINT reports_target_type_check
    CHECK (target_type IN ('listing', 'user', 'booking', 'message', 'review', 'other'));

-- 2. Prevent duplicate reports of the same message by the same reporter.
CREATE UNIQUE INDEX IF NOT EXISTS reports_unique_message_reporter_idx
    ON reports (target_type, target_id, reporter_id)
    WHERE target_type = 'message';

-- 3. Dedicated evidence table for reported message content.
CREATE TABLE IF NOT EXISTS message_report_evidence (
    id              BIGSERIAL PRIMARY KEY,
    report_id       BIGINT NOT NULL REFERENCES reports (id) ON DELETE CASCADE,
    message_id      BIGINT NOT NULL,
    property_id     BIGINT,
    sender_id       BIGINT,
    recipient_id    BIGINT,
    body            TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One evidence snapshot per report.
CREATE UNIQUE INDEX IF NOT EXISTS message_report_evidence_report_id_idx
    ON message_report_evidence (report_id);

-- Lookups by message and by property for moderation review.
CREATE INDEX IF NOT EXISTS message_report_evidence_message_id_idx
    ON message_report_evidence (message_id);

CREATE INDEX IF NOT EXISTS message_report_evidence_property_id_idx
    ON message_report_evidence (property_id);

CREATE INDEX IF NOT EXISTS message_report_evidence_created_at_idx
    ON message_report_evidence (created_at);

COMMIT;