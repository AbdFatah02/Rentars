-- Issue #1165: reports must be persisted once per defined deduplication window,
-- not once forever.
--
-- Migration 00029 added a table-level UNIQUE (reporter_id, target_type, target_id).
-- That constraint never expires, so after the 24-hour cooldown a reporter could
-- never report the same listing or review again, and the database conflict was
-- surfaced as a duplicate even when the service would have allowed it.
--
-- Duplicate prevention is now split between:
--   * the service cooldown window (REPORT_DEDUP_WINDOW_MS in report.service.ts), and
--   * the partial unique indexes that guard concurrent *active* reports
--     (idx_reports_dedup_active from 00029, idx_reports_dedupe_active from 00061).
ALTER TABLE reports
  DROP CONSTRAINT IF EXISTS reports_reporter_id_target_type_target_id_key;
