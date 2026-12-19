-- Add host responses and moderation fields to reviews table
ALTER TABLE reviews
  ADD COLUMN IF NOT EXISTS host_response TEXT,
  ADD COLUMN IF NOT EXISTS host_response_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_approved BOOLEAN NOT NULL DEFAULT TRUE;

CREATE INDEX IF NOT EXISTS idx_reviews_is_flagged ON reviews(is_flagged) WHERE is_flagged = TRUE;
CREATE INDEX IF NOT EXISTS idx_reviews_is_approved ON reviews(is_approved);

-- Host response lifecycle and revision history
ALTER TABLE reviews
  ADD COLUMN IF NOT EXISTS host_response_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS host_response_edit_deadline TIMESTAMP,
  ADD COLUMN IF NOT EXISTS host_response_mod_status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS host_response_removed_at TIMESTAMP;

ALTER TABLE reviews
  ADD CONSTRAINT chk_reviews_host_response_mod_status
  CHECK (host_response_mod_status IN ('pending', 'approved', 'rejected', 'removed'));

CREATE INDEX IF NOT EXISTS idx_reviews_host_response_mod_status
  ON reviews(host_response_mod_status);

-- At most one active (non-removed) response per review
CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_active_host_response
  ON reviews(id)
  WHERE host_response IS NOT NULL
    AND host_response_mod_status <> 'removed';

-- Revision history for host responses
CREATE TABLE IF NOT EXISTS review_response_history (
  id SERIAL PRIMARY KEY,
  review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL,
  body TEXT NOT NULL,
  version INTEGER NOT NULL,
  moderation_status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_review_response_history_moderation_status
    CHECK (moderation_status IN ('pending', 'approved', 'rejected', 'removed')),
  CONSTRAINT chk_review_response_history_body_not_empty
    CHECK (length(btrim(body)) > 0),
  CONSTRAINT uq_review_response_history_review_version
    UNIQUE (review_id, version)
);

CREATE INDEX IF NOT EXISTS idx_review_response_history_review_id
  ON review_response_history(review_id);

CREATE INDEX IF NOT EXISTS idx_review_response_history_author_id
  ON review_response_history(author_id);

CREATE INDEX IF NOT EXISTS idx_review_response_history_review_created_at
  ON review_response_history(review_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_review_response_history_moderation_status
  ON review_response_history(moderation_status);

-- Checkpointed, idempotent rating recalculation state per property
CREATE TABLE IF NOT EXISTS review_rating_rebuild_state (
  property_id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0,
  last_rebuilt_at TIMESTAMP,
  drift_detected BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_review_rating_rebuild_state_drift
  ON review_rating_rebuild_state(property_id)
  WHERE drift_detected = TRUE;