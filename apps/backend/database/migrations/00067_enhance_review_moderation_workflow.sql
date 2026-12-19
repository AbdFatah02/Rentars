-- Enhanced review moderation workflow:
--   - Granular moderation states beyond pending/approved/rejected
--   - Appeal submission with deadline tracking
--   - Visibility rules (visible / hidden / removed) decoupled from moderation_status
--   - Immutable original content snapshots so moderation can never rewrite chain data
--   - Public-facing moderation explanation (separate from confidential moderator notes)
--   - Policy version + code tracking so decisions reference the policy in effect

ALTER TABLE reviews
  -- Granular moderation state — the existing moderation_status column
  -- (pending|approved|rejected) is kept for backwards compatibility; this
  -- new column tracks the full workflow lifecycle.
  ADD COLUMN IF NOT EXISTS moderation_state VARCHAR(25) NOT NULL DEFAULT 'none'
    CHECK (moderation_state IN (
      'none',            -- no moderation action taken
      'reported',        -- a report/flag has been filed
      'under_review',    -- a moderator is actively reviewing
      'action_taken',    -- moderator has taken action (hide/remove/keep)
      'appealed',        -- user has appealed the decision
      'resolved'         -- appeal resolved or action is final
    )),

  -- Visibility controls — decoupled from moderation_status so that a review
  -- can be hidden during investigation while keeping its original
  -- moderation_status intact.  'visible' is the default for all existing rows.
  ADD COLUMN IF NOT EXISTS visibility VARCHAR(15) NOT NULL DEFAULT 'visible'
    CHECK (visibility IN ('visible', 'hidden', 'removed')),

  -- Immutable original content snapshots — set once when the review is
  -- first created and never updated.  This guarantees that even if a
  -- moderator changes the displayed comment/rating, the original chain-bound
  -- content is preserved.
  ADD COLUMN IF NOT EXISTS original_comment TEXT,
  ADD COLUMN IF NOT EXISTS original_rating   SMALLINT,

  -- Public-facing moderation explanation — shown to the reviewer and host.
  -- Must NOT contain confidential moderator notes (those go to audit_logs).
  ADD COLUMN IF NOT EXISTS moderation_explanation TEXT,

  -- Policy reference — the moderation policy version and reason code that
  -- the decision was based on.  Immutable once set.
  ADD COLUMN IF NOT EXISTS moderation_policy_version VARCHAR(30),
  ADD COLUMN IF NOT EXISTS moderation_policy_code     VARCHAR(50),

  -- Appeal tracking — appeal deadline, reason, and resolution.
  -- Default appeal window is 14 days from the moderation action.
  ADD COLUMN IF NOT EXISTS appeal_deadline   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS appeal_reason     TEXT,
  ADD COLUMN IF NOT EXISTS appeal_status     VARCHAR(20) NOT NULL DEFAULT 'none'
    CHECK (appeal_status IN ('none', 'pending', 'approved', 'denied', 'expired')),
  ADD COLUMN IF NOT EXISTS appeal_decided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS appeal_decided_by UUID REFERENCES users(id) ON DELETE SET NULL;

-- Backfill original_comment and original_rating from existing data so that
-- legacy reviews have immutable snapshots too.
UPDATE reviews
  SET original_comment = comment,
      original_rating  = rating
WHERE original_comment IS NULL;

-- Backfill moderation_state for existing reviews based on current flags.
UPDATE reviews SET moderation_state = 'reported' WHERE is_flagged = true AND moderation_state = 'none';
UPDATE reviews SET moderation_state = 'resolved' WHERE moderation_status = 'approved' AND moderation_state = 'none' AND is_flagged = false;

-- Index for moderation-state queries (open queue, under_review, etc.)
CREATE INDEX IF NOT EXISTS idx_reviews_moderation_state
  ON reviews (moderation_state)
  WHERE moderation_state NOT IN ('none', 'resolved');

-- Index for visibility-filtered aggregate queries.
-- Used by recalculateAggregateFromVisibleReviews() to compute averages
-- excluding hidden/removed reviews.
CREATE INDEX IF NOT EXISTS idx_reviews_target_visibility
  ON reviews (target_id, visibility)
  WHERE visibility = 'visible';

-- Index for appeal queries (pending appeals).
CREATE INDEX IF NOT EXISTS idx_reviews_appeal_status
  ON reviews (appeal_status)
  WHERE appeal_status NOT IN ('none');

-- ---------------------------------------------------------------------------
-- Canonical eligible-review predicate for rating aggregates.
--
-- A review contributes to a property's rating summary only when it is
-- publicly visible AND has not been rejected/removed by moderation.  Every
-- aggregate path (denormalized counters, cached summaries, rebuild jobs)
-- must read through this view so the displayed count/average always matches
-- the eligible set exactly.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW eligible_reviews AS
SELECT
  r.id,
  r.property_id,
  r.target_id,
  r.rating,
  r.comment,
  r.created_at,
  r.updated_at
FROM reviews r
WHERE r.visibility = 'visible'
  AND r.moderation_status = 'approved'
  AND r.moderation_state NOT IN ('reported', 'under_review', 'action_taken')
  AND r.rating IS NOT NULL;

-- Supporting indexes for the eligible-review predicate.  These allow the
-- aggregate query to be satisfied from an index-only scan on the
-- (property_id, rating) pair.
CREATE INDEX IF NOT EXISTS idx_reviews_eligible_property_rating
  ON reviews (property_id, rating)
  WHERE visibility = 'visible'
    AND moderation_status = 'approved'
    AND moderation_state NOT IN ('reported', 'under_review', 'action_taken');

CREATE INDEX IF NOT EXISTS idx_reviews_eligible_target_rating
  ON reviews (target_id, rating)
  WHERE visibility = 'visible'
    AND moderation_status = 'approved'
    AND moderation_state NOT IN ('reported', 'under_review', 'action_taken');

-- ---------------------------------------------------------------------------
-- Aggregate rebuild version tracking.
--
-- Each property carries a monotonically increasing rating_rebuild_version.
-- Any change to a review that can alter the eligible set (moderation state,
-- visibility, moderation status, rating, or property ownership) bumps the
-- version so cached summaries and queued rebuilds can detect drift and
-- recompute idempotently.
-- ---------------------------------------------------------------------------
ALTER TABLE properties
  ADD COLUMN IF NOT EXISTS rating_rebuild_version BIGINT NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION bump_property_rating_rebuild_version()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE properties
       SET rating_rebuild_version = rating_rebuild_version + 1
     WHERE id = OLD.property_id;
    RETURN OLD;
  END IF;

  -- INSERT or UPDATE: bump the current property, and if the review moved to a
  -- different property, bump the previous one as well so both aggregates are
  -- recalculated.
  IF TG_OP = 'UPDATE' AND OLD.property_id IS DISTINCT FROM NEW.property_id THEN
    UPDATE properties
       SET rating_rebuild_version = rating_rebuild_version + 1
     WHERE id = OLD.property_id;
  END IF;

  IF TG_OP = 'INSERT'
     OR OLD.moderation_state IS DISTINCT FROM NEW.moderation_state
     OR OLD.visibility IS DISTINCT FROM NEW.visibility
     OR OLD.moderation_status IS DISTINCT FROM NEW.moderation_status
     OR OLD.rating IS DISTINCT FROM NEW.rating
     OR OLD.property_id IS DISTINCT FROM NEW.property_id THEN
    UPDATE properties
       SET rating_rebuild_version = rating_rebuild_version + 1
     WHERE id = NEW.property_id;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_reviews_bump_rating_rebuild_version ON reviews;
CREATE TRIGGER trg_reviews_bump_rating_rebuild_version
  AFTER INSERT OR UPDATE OF moderation_state, visibility, moderation_status, rating, property_id
  OR DELETE
  ON reviews
  FOR EACH ROW
  EXECUTE FUNCTION bump_property_rating_rebuild_version();
