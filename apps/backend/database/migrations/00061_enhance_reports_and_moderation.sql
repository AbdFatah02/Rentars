-- Enhance reports table for moderation workflow
-- Adds moderator assignment, evidence support, appeal handling, and visibility rules

ALTER TABLE reports
  ADD COLUMN IF NOT EXISTS assigned_to UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS evidence JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS appeal_status VARCHAR(20) DEFAULT 'none' CHECK (appeal_status IN ('none', 'pending', 'approved', 'denied')),
  ADD COLUMN IF NOT EXISTS appeal_reason TEXT,
  ADD COLUMN IF NOT EXISTS severity VARCHAR(20) DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  ADD COLUMN IF NOT EXISTS hide_property BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS host_notified BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS notify_host BOOLEAN DEFAULT true;

-- Update type for status to include appeal states
DROP CONSTRAINT IF EXISTS reports_status_check ON reports;
ALTER TABLE reports
  ADD CONSTRAINT reports_status_check
    CHECK (status IN ('pending', 'resolved', 'dismissed', 'escalated'));

-- Triage workflow columns: explicit transitions, escalation, resolution notes, and audit trail
ALTER TABLE reports
  ADD COLUMN IF NOT EXISTS category VARCHAR(50) DEFAULT 'other',
  ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS escalated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS escalation_reason TEXT,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS resolution_notes TEXT,
  ADD COLUMN IF NOT EXISTS resolution_action VARCHAR(30)
    CHECK (resolution_action IN ('none', 'no_action', 'content_removed', 'property_hidden', 'user_warned', 'user_suspended', 'escalated', 'duplicate')),
  ADD COLUMN IF NOT EXISTS reporter_notified BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS reporter_feedback TEXT,
  ADD COLUMN IF NOT EXISTS dedupe_key VARCHAR(255),
  ADD COLUMN IF NOT EXISTS last_reported_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

-- Report categories
ALTER TABLE reports
  DROP CONSTRAINT IF EXISTS reports_category_check;
ALTER TABLE reports
  ADD CONSTRAINT reports_category_check
    CHECK (category IN ('spam', 'fraud', 'harassment', 'inappropriate_content', 'misleading_listing', 'safety', 'copyright', 'other'));

-- Explicit status transition enforcement
CREATE OR REPLACE FUNCTION validate_report_status_transition()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'pending' AND NEW.status NOT IN ('escalated', 'resolved', 'dismissed') THEN
      RAISE EXCEPTION 'Invalid report status transition from % to %', OLD.status, NEW.status;
    ELSIF OLD.status = 'escalated' AND NEW.status NOT IN ('resolved', 'dismissed', 'pending') THEN
      RAISE EXCEPTION 'Invalid report status transition from % to %', OLD.status, NEW.status;
    ELSIF OLD.status IN ('resolved', 'dismissed') AND NEW.status NOT IN ('pending', 'escalated') THEN
      RAISE EXCEPTION 'Invalid report status transition from % to %', OLD.status, NEW.status;
    END IF;
  END IF;

  -- Resolution requires notes and an actor for auditability
  IF NEW.status IN ('resolved', 'dismissed') AND OLD.status NOT IN ('resolved', 'dismissed') THEN
    IF NEW.resolution_notes IS NULL OR length(trim(NEW.resolution_notes)) = 0 THEN
      RAISE EXCEPTION 'Resolution notes are required when resolving or dismissing a report';
    END IF;
    IF NEW.resolved_by IS NULL THEN
      RAISE EXCEPTION 'resolved_by is required when resolving or dismissing a report';
    END IF;
    NEW.resolved_at = COALESCE(NEW.resolved_at, CURRENT_TIMESTAMP);
  END IF;

  -- Escalation requires an actor
  IF NEW.status = 'escalated' AND OLD.status != 'escalated' THEN
    IF NEW.escalated_by IS NULL THEN
      RAISE EXCEPTION 'escalated_by is required when escalating a report';
    END IF;
    NEW.escalated_at = COALESCE(NEW.escalated_at, CURRENT_TIMESTAMP);
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_validate_report_status_transition ON reports;
CREATE TRIGGER trg_validate_report_status_transition
BEFORE UPDATE ON reports
FOR EACH ROW
EXECUTE FUNCTION validate_report_status_transition();

-- Deduplication: one active report per reporter/target/category within a window
CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_dedupe_active
  ON reports(reporter_id, target_type, target_id, category)
  WHERE status IN ('pending', 'escalated');

CREATE INDEX IF NOT EXISTS idx_reports_dedupe_key
  ON reports(dedupe_key, last_reported_at)
  WHERE dedupe_key IS NOT NULL;

-- Paginated moderation queue filters (status, severity, assigned_to, created_at)
CREATE INDEX IF NOT EXISTS idx_reports_queue_status_created
  ON reports(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_reports_queue_severity_created
  ON reports(severity, created_at DESC)
  WHERE status IN ('pending', 'escalated');

CREATE INDEX IF NOT EXISTS idx_reports_queue_assigned_status
  ON reports(assigned_to, status, created_at DESC)
  WHERE assigned_to IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reports_queue_unassigned
  ON reports(created_at DESC)
  WHERE assigned_to IS NULL AND status IN ('pending', 'escalated');

CREATE INDEX IF NOT EXISTS idx_reports_target_lookup
  ON reports(target_type, target_id, status);

-- Reporter privacy: identifying details are only exposed to authorized moderators.
-- The view omits reporter_id and reporter contact details by default.
CREATE OR REPLACE VIEW reports_moderation_queue AS
SELECT
  r.id,
  r.target_type,
  r.target_id,
  r.category,
  r.reason,
  r.status,
  r.severity,
  r.assigned_to,
  r.escalated_at,
  r.escalated_by,
  r.resolved_at,
  r.resolved_by,
  r.resolution_action,
  r.resolution_notes,
  r.reporter_notified,
  r.created_at,
  r.updated_at
FROM reports r;

-- Auditable resolution actions log
CREATE TABLE IF NOT EXISTS report_moderation_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id UUID NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  moderator_id UUID NOT NULL REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(30) NOT NULL CHECK (action IN ('assigned', 'unassigned', 'escalated', 'resolved', 'dismissed', 'reopened', 'note_added', 'reporter_notified')),
  previous_status VARCHAR(20),
  new_status VARCHAR(20),
  notes TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_report_moderation_actions_report
  ON report_moderation_actions(report_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_report_moderation_actions_moderator
  ON report_moderation_actions(moderator_id, created_at DESC);

-- Trigger for visibility changes: when hide_property = true, hide property from search
-- This logic is handled in the application layer for now but index is prepared
CREATE INDEX IF NOT EXISTS idx_reports_hide_property
  ON reports(target_id, hide_property)
  WHERE hide_property = true AND target_type = 'property';

-- Index for moderator assignment
CREATE INDEX IF NOT EXISTS idx_reports_assigned_to
  ON reports(assigned_to)
  WHERE assigned_to IS NOT NULL;

-- Index for appeals
CREATE INDEX IF NOT EXISTS idx_reports_appeal_status
  ON reports(appeal_status)
  WHERE appeal_status != 'none';

-- Add severity index for triage
CREATE INDEX IF NOT EXISTS idx_reports_severity
  ON reports(severity, status)
  WHERE status = 'pending';

-- Update trigger for updated_at
CREATE OR REPLACE FUNCTION update_reports_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_update_reports_updated_at ON reports;
CREATE TRIGGER trg_update_reports_updated_at
BEFORE UPDATE ON reports
FOR EACH ROW
EXECUTE FUNCTION update_reports_updated_at();

-- ============================================================================
-- Structured moderation evidence retention (Issue 079)
-- ============================================================================
-- Evidence is stored as scoped references to source records (message, review,
-- listing, attachment, audit log, etc.) rather than duplicating full content.
-- Each reference carries retention metadata and is only readable by moderators
-- assigned to the parent report (or explicitly authorized via evidence_access).
-- Legal holds and account deletion requests are honored via legal_holds.

-- Retention policy definitions (approved periods, in days)
CREATE TABLE IF NOT EXISTS moderation_retention_policies (
  policy_key VARCHAR(64) PRIMARY KEY,
  description TEXT NOT NULL,
  retention_days INTEGER NOT NULL CHECK (retention_days > 0),
  legal_basis TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO moderation_retention_policies (policy_key, description, retention_days, legal_basis)
VALUES
  ('standard_report', 'Default retention for report evidence', 180, 'legitimate_interest_moderation'),
  ('safety_critical', 'Retention for safety-critical / critical severity reports', 365, 'legal_obligation_safety'),
  ('legal_hold', 'Retention extended while a legal hold is active', 1825, 'legal_hold')
ON CONFLICT (policy_key) DO NOTHING;

-- Structured evidence references scoped to a report
CREATE TABLE IF NOT EXISTS moderation_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id UUID NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  -- Scoped reference to the source record instead of duplicating content
  source_type VARCHAR(32) NOT NULL CHECK (source_type IN (
    'message', 'review', 'property', 'user', 'attachment', 'audit_log', 'external'
  )),
  source_id UUID,
  source_ref TEXT, -- opaque reference for external/non-UUID sources
  -- Minimal, non-sensitive descriptor (never full message/personal content)
  summary TEXT,
  content_hash VARCHAR(128), -- integrity check without storing content
  -- Retention metadata
  retention_policy VARCHAR(64) NOT NULL DEFAULT 'standard_report'
    REFERENCES moderation_retention_policies(policy_key),
  expires_at TIMESTAMPTZ NOT NULL,
  -- Legal hold / deletion interaction
  legal_hold_id UUID,
  legal_hold_active BOOLEAN NOT NULL DEFAULT false,
  deletion_requested_at TIMESTAMPTZ,
  deletion_blocked_reason TEXT,
  -- Audit
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  purged_at TIMESTAMPTZ,
  purge_reason TEXT,
  CONSTRAINT moderation_evidence_source_present
    CHECK (source_id IS NOT NULL OR source_ref IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_moderation_evidence_report
  ON moderation_evidence(report_id);
CREATE INDEX IF NOT EXISTS idx_moderation_evidence_expires
  ON moderation_evidence(expires_at)
  WHERE purged_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_moderation_evidence_legal_hold
  ON moderation_evidence(legal_hold_id)
  WHERE legal_hold_active = true;
CREATE INDEX IF NOT EXISTS idx_moderation_evidence_source
  ON moderation_evidence(source_type, source_id);

-- Explicit per-moderator access grants (in addition to assigned moderator)
CREATE TABLE IF NOT EXISTS moderation_evidence_access (
  evidence_id UUID NOT NULL REFERENCES moderation_evidence(id) ON DELETE CASCADE,
  moderator_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by UUID REFERENCES users(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at TIMESTAMPTZ,
  PRIMARY KEY (evidence_id, moderator_id)
);

CREATE INDEX IF NOT EXISTS idx_moderation_evidence_access_moderator
  ON moderation_evidence_access(moderator_id)
  WHERE revoked_at IS NULL;

-- Moderator assignment / authorization fields on reports
ALTER TABLE reports
  ADD COLUMN IF NOT EXISTS assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS evidence_retention_policy VARCHAR(64) DEFAULT 'standard_report'
    REFERENCES moderation_retention_policies(policy_key),
  ADD COLUMN IF NOT EXISTS evidence_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS legal_hold_id UUID,
  ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_reports_legal_hold
  ON reports(legal_hold_id)
  WHERE legal_hold_id IS NOT NULL;

-- Legal holds table (referenced by evidence and reports)
CREATE TABLE IF NOT EXISTS legal_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_type VARCHAR(32) NOT NULL CHECK (scope_type IN ('report', 'evidence', 'user', 'account')),
  scope_id UUID NOT NULL,
  reason TEXT NOT NULL,
  requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
  approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ends_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_legal_holds_scope
  ON legal_holds(scope_type, scope_id)
  WHERE active = true;

-- Audit log for evidence access and retention cleanup outcomes
CREATE TABLE IF NOT EXISTS moderation_evidence_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  evidence_id UUID REFERENCES moderation_evidence(id) ON DELETE SET NULL,
  report_id UUID REFERENCES reports(id) ON DELETE SET NULL,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(32) NOT NULL CHECK (action IN (
    'viewed', 'created', 'access_granted', 'access_revoked',
    'expired_access_denied', 'purged', 'retained_legal_hold',
    'deletion_blocked_legal_hold', 'deletion_completed'
  )),
  outcome VARCHAR(16) NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'denied', 'error')),
  details JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_moderation_evidence_audit_evidence
  ON moderation_evidence_audit(evidence_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_moderation_evidence_audit_report
  ON moderation_evidence_audit(report_id, created_at DESC);

-- Helper: is a moderator authorized to view evidence for a report?
CREATE OR REPLACE FUNCTION moderation_can_view_evidence(p_report_id UUID, p_moderator_id UUID)
RETURNS BOOLEAN AS $$
DECLARE
  v_assigned UUID;
  v_has_grant BOOLEAN;
BEGIN
  SELECT assigned_to INTO v_assigned FROM reports WHERE id = p_report_id;
  IF v_assigned IS NOT NULL AND v_assigned = p_moderator_id THEN
    RETURN TRUE;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM moderation_evidence e
    JOIN moderation_evidence_access a ON a.evidence_id = e.id
    WHERE e.report_id = p_report_id
      AND a.moderator_id = p_moderator_id
      AND a.revoked_at IS NULL
  ) INTO v_has_grant;

  RETURN COALESCE(v_has_grant, FALSE);
END;
$$ LANGUAGE plpgsql STABLE;

-- Helper: is evidence currently retained under a legal hold?
CREATE OR REPLACE FUNCTION moderation_evidence_under_legal_hold(p_evidence_id UUID)
RETURNS BOOLEAN AS $$
DECLARE
  v_active BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM moderation_evidence e
    JOIN legal_holds h
      ON h.active = true
     AND h.released_at IS NULL
     AND (h.ends_at IS NULL OR h.ends_at > CURRENT_TIMESTAMP)
     AND (
       (h.scope_type = 'evidence' AND h.scope_id = e.id)
       OR (h.scope_type = 'report' AND h.scope_id = e.report_id)
       OR (h.scope_type = 'user' AND h.scope_id = e.source_id AND e.source_type = 'user')
     )
    WHERE e.id = p_evidence_id
  ) INTO v_active;

  RETURN COALESCE(v_active, FALSE);
END;
$$ LANGUAGE plpgsql STABLE;

-- Trigger: keep evidence legal_hold_active in sync and extend expiry while held
CREATE OR REPLACE FUNCTION sync_moderation_evidence_legal_hold()
RETURNS TRIGGER AS $$
DECLARE
  v_hold BOOLEAN;
BEGIN
  v_hold := moderation_evidence_under_legal_hold(NEW.id);
  NEW.legal_hold_active := v_hold;
  IF v_hold AND NEW.expires_at < CURRENT_TIMESTAMP + INTERVAL '30 days' THEN
    NEW.expires_at := CURRENT_TIMESTAMP + INTERVAL '30 days';
  END IF;
  NEW.updated_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_moderation_evidence_legal_hold ON moderation_evidence;
CREATE TRIGGER trg_sync_moderation_evidence_legal_hold
BEFORE INSERT OR UPDATE ON moderation_evidence
FOR EACH ROW
EXECUTE FUNCTION sync_moderation_evidence_legal_hold();

-- Trigger: block account deletion while legal holds reference the user
CREATE OR REPLACE FUNCTION block_user_deletion_on_legal_hold()
RETURNS TRIGGER AS $$
DECLARE
  v_hold BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM legal_holds
    WHERE active = true
      AND released_at IS NULL
      AND (ends_at IS NULL OR ends_at > CURRENT_TIMESTAMP)
      AND scope_type IN ('user', 'account')
      AND scope_id = OLD.id
  ) INTO v_hold;

  IF v_hold THEN
    RAISE EXCEPTION 'Account deletion blocked: active legal hold for user %', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_block_user_deletion_on_legal_hold ON users;
CREATE TRIGGER trg_block_user_deletion_on_legal_hold
BEFORE DELETE ON users
FOR EACH ROW
EXECUTE FUNCTION block_user_deletion_on_legal_hold();

-- Retention cleanup: purge expired evidence not under legal hold, with audit
CREATE OR REPLACE FUNCTION purge_expired_moderation_evidence(p_limit INTEGER DEFAULT 500)
RETURNS TABLE (purged_id UUID, report_id UUID, outcome TEXT) AS $$
DECLARE
  rec RECORD;
  v_hold BOOLEAN;
BEGIN
  FOR rec IN
    SELECT e.id, e.report_id
    FROM moderation_evidence e
    WHERE e.purged_at IS NULL
      AND e.expires_at <= CURRENT_TIMESTAMP
    ORDER BY e.expires_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    v_hold := moderation_evidence_under_legal_hold(rec.id);

    IF v_hold THEN
      UPDATE moderation_evidence
      SET legal_hold_active = true,
          expires_at = CURRENT_TIMESTAMP + INTERVAL '30 days',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = rec.id;

      INSERT INTO moderation_evidence_audit (evidence_id, report_id, action, outcome, details)
      VALUES (rec.id, rec.report_id, 'retained_legal_hold', 'success',
              jsonb_build_object('reason', 'active_legal_hold'));

      purged_id := rec.id;
      report_id := rec.report_id;
      outcome := 'retained_legal_hold';
      RETURN NEXT;
    ELSE
      UPDATE moderation_evidence
      SET purged_at = CURRENT_TIMESTAMP,
          purge_reason = 'retention_expired',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = rec.id;

      INSERT INTO moderation_evidence_audit (evidence_id, report_id, action, outcome, details)
      VALUES (rec.id, rec.report_id, 'purged', 'success',
              jsonb_build_object('reason', 'retention_expired'));

      purged_id := rec.id;
      report_id := rec.report_id;
      outcome := 'purged';
      RETURN NEXT;
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

-- Trigger: audit denied access to expired evidence
CREATE OR REPLACE FUNCTION audit_moderation_evidence_access()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.purged_at IS NOT NULL OR NEW.expires_at <= CURRENT_TIMESTAMP THEN
    INSERT INTO moderation_evidence_audit (evidence_id, report_id, actor_id, action, outcome, details)
    VALUES (NEW.id, NEW.report_id, NEW.created_by, 'expired_access_denied', 'denied',
            jsonb_build_object('expires_at', NEW.expires_at, 'purged_at', NEW.purged_at));
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Trigger: updated_at maintenance for evidence
CREATE OR REPLACE FUNCTION update_moderation_evidence_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_update_moderation_evidence_updated_at ON moderation_evidence;
CREATE TRIGGER trg_update_moderation_evidence_updated_at
BEFORE UPDATE ON moderation_evidence
FOR EACH ROW
EXECUTE FUNCTION update_moderation_evidence_updated_at();
