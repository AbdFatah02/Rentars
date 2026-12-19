-- #64: Abuse reporting for listings (properties) and reviews
-- #970: Explicit report categories, status workflow, deduplication/cooldown
-- window, and auditable resolution fields for the moderator queue.
--
-- target_type: property | review (polymorphic — no FK on target_id since the
-- referenced table varies by type)

CREATE TABLE IF NOT EXISTS reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  target_type VARCHAR(20) NOT NULL CHECK (target_type IN ('property', 'review')),
  target_id UUID NOT NULL,
  reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Report category (reason) — explicit, closed set
  reason VARCHAR(50) NOT NULL CHECK (reason IN ('spam', 'fraud', 'inappropriate', 'misleading', 'harassment', 'other')),
  details TEXT,
  -- Explicit moderation workflow:
  --   pending -> under_review -> escalated -> resolved | dismissed
  --   pending -> under_review -> resolved | dismissed
  --   pending -> resolved | dismissed (auto-triage)
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'under_review', 'escalated', 'resolved', 'dismissed')),
  -- Deduplication / cooldown support: one report per reporter+target per window.
  -- dedup_key is a stable identifier for (reporter_id, target_type, target_id)
  -- used by the partial unique index below to enforce the cooldown window.
  dedup_key VARCHAR(120) NOT NULL,
  last_reported_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Audit fields for resolution actions
  resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  resolution_note TEXT,
  resolved_at TIMESTAMP,
  -- Escalation / triage audit
  escalated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  escalated_at TIMESTAMP,
  -- Reporter feedback policy flag (whether reporter was notified of outcome)
  reporter_notified_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  -- Prevent the same user from reporting the same target more than once
  UNIQUE (reporter_id, target_type, target_id)
);

-- Deduplication/cooldown: only one *active* report per reporter+target may
-- exist at a time. Resolved/dismissed reports free the slot so a reporter can
-- re-report after the cooldown window elapses.
CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_dedup_active
  ON reports(dedup_key)
  WHERE status IN ('pending', 'under_review', 'escalated');

-- Moderator queue: paginated, filterable by status and target type.
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_reports_queue
  ON reports(status, created_at DESC)
  WHERE status IN ('pending', 'under_review', 'escalated');
CREATE INDEX IF NOT EXISTS idx_reports_target ON reports(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_reports_reporter ON reports(reporter_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reports_resolved_by ON reports(resolved_by) WHERE resolved_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_reports_last_reported_at ON reports(dedup_key, last_reported_at DESC);
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>