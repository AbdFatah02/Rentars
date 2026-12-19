-- Migration 00069: Review eligibility uniqueness and integrity constraints
--
-- Enforces, at the database level, that:
--   1. A reviewer may submit at most one review per eligible relationship
--      (booking_id, reviewer_id, target_id, property_id).
--   2. A reviewer cannot review themselves.
--   3. A review's property reference (when present) must be valid and must
--      match the booking's property when the review is tied to a booking.
--
-- Legacy rows are preserved: the unique index is partial and only applies to
-- rows that carry the full eligible relationship, and all new constraints are
-- added as NOT VALID where legacy data could otherwise block the migration.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Self-review prevention
-- ---------------------------------------------------------------------------

ALTER TABLE reviews
    ADD CONSTRAINT reviews_no_self_review
    CHECK (reviewer_id IS NULL OR target_id IS NULL OR reviewer_id <> target_id)
    NOT VALID;

-- ---------------------------------------------------------------------------
-- 2. Valid property reference
-- ---------------------------------------------------------------------------

ALTER TABLE reviews
    ADD CONSTRAINT reviews_property_id_positive
    CHECK (property_id IS NULL OR property_id > 0)
    NOT VALID;

-- ---------------------------------------------------------------------------
-- 3. One review per eligible relationship
--
-- Partial unique index: only rows that represent a complete eligible
-- relationship (booking + reviewer + target + property) are constrained.
-- Legacy rows missing any of these columns are left untouched.
-- ---------------------------------------------------------------------------

CREATE UNIQUE INDEX IF NOT EXISTS uq_reviews_eligible_relationship
    ON reviews (booking_id, reviewer_id, target_id, property_id)
    WHERE booking_id IS NOT NULL
      AND reviewer_id IS NOT NULL
      AND target_id IS NOT NULL
      AND property_id IS NOT NULL;

-- Fallback uniqueness for booking-scoped reviews that do not carry a
-- property_id (e.g. reviews of a counterparty rather than a property).
CREATE UNIQUE INDEX IF NOT EXISTS uq_reviews_booking_reviewer_target
    ON reviews (booking_id, reviewer_id, target_id)
    WHERE booking_id IS NOT NULL
      AND reviewer_id IS NOT NULL
      AND target_id IS NOT NULL
      AND property_id IS NULL;

-- ---------------------------------------------------------------------------
-- 4. Booking consistency: a review tied to a booking must reference the
--    booking's property when both are present.
--
-- Implemented as a trigger because CHECK constraints cannot reference other
-- tables. The trigger is created NOT VALID-equivalent: it only fires for new
-- or updated rows, so legacy rows are preserved.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION reviews_validate_booking_property()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    booking_property_id BIGINT;
BEGIN
    IF NEW.booking_id IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT property_id
      INTO booking_property_id
      FROM bookings
     WHERE id = NEW.booking_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'review references unknown booking %', NEW.booking_id
            USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF NEW.property_id IS NOT NULL
       AND booking_property_id IS NOT NULL
       AND NEW.property_id <> booking_property_id THEN
        RAISE EXCEPTION
            'review property % does not match booking % property %',
            NEW.property_id, NEW.booking_id, booking_property_id
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reviews_validate_booking_property ON reviews;

CREATE TRIGGER trg_reviews_validate_booking_property
    BEFORE INSERT OR UPDATE OF booking_id, property_id
    ON reviews
    FOR EACH ROW
    EXECUTE FUNCTION reviews_validate_booking_property();

-- ---------------------------------------------------------------------------
-- 5. Concurrency: the partial unique indexes above are enforced by the
--    database on INSERT/UPDATE, so concurrent duplicate submissions from
--    separate transactions will fail with a unique_violation (23505).
--    Services should catch 23505 and translate it into an "already reviewed"
--    ineligible state.
-- ---------------------------------------------------------------------------

COMMIT;