-- Add denormalized rating columns to properties table
ALTER TABLE properties
ADD COLUMN IF NOT EXISTS average_rating DECIMAL(3, 2) DEFAULT 0,
ADD COLUMN IF NOT EXISTS review_count INTEGER DEFAULT 0;

-- Create index for rating-based sorting
CREATE INDEX IF NOT EXISTS idx_properties_average_rating ON properties(average_rating DESC NULLS LAST);

-- Track rebuild checkpoints so drift can be detected and repaired idempotently
CREATE TABLE IF NOT EXISTS rating_rebuild_checkpoints (
  property_id INTEGER PRIMARY KEY,
  last_recalculated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_review_change_at TIMESTAMPTZ,
  review_count INTEGER NOT NULL DEFAULT 0,
  average_rating DECIMAL(3, 2) NOT NULL DEFAULT 0
);

-- Canonical eligibility policy for rating aggregates:
--   moderation_status = 'approved'
--   AND visibility = 'visible'
--   AND moderation_state NOT IN ('action_taken', 'resolved')
-- (removed/hidden/restored reviews are excluded until they are approved and visible again)

-- Canonical aggregate query + idempotent recalculation for a single property
CREATE OR REPLACE FUNCTION recalculate_property_rating(p_property_id INTEGER)
RETURNS VOID AS $$
DECLARE
  v_average_rating DECIMAL(3, 2);
  v_review_count INTEGER;
BEGIN
  IF p_property_id IS NULL THEN
    RETURN;
  END IF;

  SELECT
    COALESCE(ROUND(AVG(rating)::NUMERIC, 2), 0),
    COUNT(*)
  INTO v_average_rating, v_review_count
  FROM reviews
  WHERE property_id = p_property_id
    AND moderation_status = 'approved'
    AND visibility = 'visible'
    AND moderation_state NOT IN ('action_taken', 'resolved');

  UPDATE properties
  SET
    average_rating = v_average_rating,
    review_count = v_review_count
  WHERE id = p_property_id;

  INSERT INTO rating_rebuild_checkpoints (
    property_id,
    last_recalculated_at,
    review_count,
    average_rating
  )
  VALUES (
    p_property_id,
    NOW(),
    v_review_count,
    v_average_rating
  )
  ON CONFLICT (property_id) DO UPDATE
  SET
    last_recalculated_at = EXCLUDED.last_recalculated_at,
    review_count = EXCLUDED.review_count,
    average_rating = EXCLUDED.average_rating;
END;
$$ LANGUAGE plpgsql;

-- Backfill existing properties with aggregate data from eligible reviews
UPDATE properties
SET
  average_rating = COALESCE(
    (SELECT ROUND(AVG(rating)::NUMERIC, 2) FROM reviews
     WHERE reviews.property_id = properties.id
     AND reviews.moderation_status = 'approved'
     AND reviews.visibility = 'visible'
     AND reviews.moderation_state NOT IN ('action_taken', 'resolved')),
    0
  ),
  review_count = COALESCE(
    (SELECT COUNT(*) FROM reviews
     WHERE reviews.property_id = properties.id
     AND reviews.moderation_status = 'approved'
     AND reviews.visibility = 'visible'
     AND reviews.moderation_state NOT IN ('action_taken', 'resolved')),
    0
  )
WHERE id IN (SELECT DISTINCT property_id FROM reviews WHERE property_id IS NOT NULL);

-- Seed checkpoints for all properties that have reviews
INSERT INTO rating_rebuild_checkpoints (property_id, last_recalculated_at, review_count, average_rating)
SELECT
  p.id,
  NOW(),
  p.review_count,
  p.average_rating
FROM properties p
WHERE p.id IN (SELECT DISTINCT property_id FROM reviews WHERE property_id IS NOT NULL)
ON CONFLICT (property_id) DO UPDATE
SET
  last_recalculated_at = EXCLUDED.last_recalculated_at,
  review_count = EXCLUDED.review_count,
  average_rating = EXCLUDED.average_rating;

-- Create trigger to update average_rating and review_count when a review is created/updated/deleted
CREATE OR REPLACE FUNCTION update_property_rating_on_review_change()
RETURNS TRIGGER AS $$
DECLARE
  v_old_property_id INTEGER;
  v_new_property_id INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_old_property_id := OLD.property_id;
    v_new_property_id := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    v_old_property_id := NULL;
    v_new_property_id := NEW.property_id;
  ELSE
    v_old_property_id := OLD.property_id;
    v_new_property_id := NEW.property_id;
  END IF;

  -- Recalculate the old property when a review moves away or is deleted
  IF v_old_property_id IS NOT NULL
     AND (v_new_property_id IS NULL OR v_old_property_id <> v_new_property_id) THEN
    PERFORM recalculate_property_rating(v_old_property_id);
  END IF;

  -- Recalculate the new property when a review is inserted, updated, or moved in
  IF v_new_property_id IS NOT NULL THEN
    PERFORM recalculate_property_rating(v_new_property_id);
  END IF;

  -- Record the last contribution-changing transition for the affected properties
  UPDATE rating_rebuild_checkpoints
  SET last_review_change_at = NOW()
  WHERE property_id IN (
    SELECT DISTINCT pid FROM (VALUES (v_old_property_id), (v_new_property_id)) AS t(pid)
    WHERE pid IS NOT NULL
  );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Drop existing trigger if present, then create new one
DROP TRIGGER IF EXISTS trg_update_property_rating_on_review ON reviews;

CREATE TRIGGER trg_update_property_rating_on_review
AFTER INSERT OR UPDATE OR DELETE ON reviews
FOR EACH ROW
EXECUTE FUNCTION update_property_rating_on_review_change();
