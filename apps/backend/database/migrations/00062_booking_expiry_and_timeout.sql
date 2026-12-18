-- #601: Booking expiration and payment timeout handling
-- #957: Safe fallback behavior for escrow-provider outages
--
-- Adds an indexed expires_at column so the cleanup scheduler can efficiently
-- find stale Pending bookings. Extends the status constraint to include the
-- terminal 'Expired' state.
--
-- Also defines the unpaid hold expiry policy for reserved-but-unconfirmed
-- bookings: a booking reservation is separated from escrow confirmation, and
-- an unpaid hold is released automatically once its expiry window elapses.

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

-- When the hold was created (reservation time). Used together with the
-- configured hold TTL to derive expires_at for rows that predate this column.
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS hold_reserved_at TIMESTAMPTZ;

-- Whether the escrow provider has confirmed funds are held for this booking.
-- Defaults to false so a provider outage can never imply a paid/escrowed state.
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS escrow_confirmed BOOLEAN NOT NULL DEFAULT FALSE;

-- Timestamp of the last escrow confirmation attempt, for operator visibility
-- and reconciliation of timeouts-after-success.
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS escrow_confirmed_at TIMESTAMPTZ;

-- Backfill reservation timestamps for existing rows so the expiry policy can
-- be applied consistently to pre-existing Pending bookings.
UPDATE bookings
   SET hold_reserved_at = COALESCE(hold_reserved_at, created_at)
 WHERE hold_reserved_at IS NULL;

-- Backfill expires_at for Pending bookings that have no expiry yet, using the
-- default unpaid hold TTL (30 minutes) from the reservation time.
UPDATE bookings
   SET expires_at = hold_reserved_at + INTERVAL '30 minutes'
 WHERE status = 'Pending'
   AND expires_at IS NULL
   AND hold_reserved_at IS NOT NULL;

-- Partial index — only Pending bookings can expire, so the index stays small.
CREATE INDEX IF NOT EXISTS idx_bookings_expires_at_pending
  ON bookings (expires_at)
  WHERE status = 'Pending';

-- Supports the hold-release sweep: find reserved-but-unconfirmed Pending
-- bookings whose hold window has elapsed.
CREATE INDEX IF NOT EXISTS idx_bookings_unpaid_hold_release
  ON bookings (expires_at)
  WHERE status = 'Pending' AND escrow_confirmed = FALSE;

-- Supports operator reconciliation of escrow confirmation state.
CREATE INDEX IF NOT EXISTS idx_bookings_escrow_confirmed
  ON bookings (escrow_confirmed, escrow_confirmed_at)
  WHERE status IN ('Pending', 'Confirmed');

-- Extend the status constraint to include the new terminal state.
ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS bookings_status_check;

ALTER TABLE bookings
  ADD CONSTRAINT bookings_status_check
    CHECK (status IN (
      'Pending',
      'Confirmed',
      'Cancelled',
      'Completed',
      'Disputed',
      'Expired'
    ));

-- A booking can only be marked Confirmed/Completed when escrow confirmation
-- has been recorded; this prevents a provider outage from producing a false
-- paid/escrowed state.
ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS bookings_escrow_confirmed_required;

ALTER TABLE bookings
  ADD CONSTRAINT bookings_escrow_confirmed_required
    CHECK (
      status NOT IN ('Confirmed', 'Completed')
      OR escrow_confirmed = TRUE
    );

-- Expired bookings must not carry an escrow confirmation.
ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS bookings_expired_not_escrowed;

ALTER TABLE bookings
  ADD CONSTRAINT bookings_expired_not_escrowed
    CHECK (
      status <> 'Expired'
      OR escrow_confirmed = FALSE
    );