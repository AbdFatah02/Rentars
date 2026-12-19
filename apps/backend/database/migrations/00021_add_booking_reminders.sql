-- Migration: 00021_add_booking_reminders
-- Tracks which reminder notifications have already been sent for each booking
-- so the scheduler never sends a duplicate even across repeated runs.
--
-- Timezone-aware, duplicate-safe delivery:
--   * scheduled_utc     - the instant (UTC) at which the reminder should be sent,
--                         computed from the documented source timezone.
--   * source_timezone   - the IANA timezone name used to compute scheduled_utc
--                         (property timezone, falling back to participant timezone).
--   * schedule_version  - monotonically increasing version of the reminder schedule
--                         for a booking; bumped whenever the booking is modified so
--                         superseded reminders are never delivered.
--   * status            - lifecycle of the reminder record so cancelled/superseded
--                         bookings can be excluded or invalidated without deleting
--                         delivery history.
--   * idempotency_key   - deterministic key (booking, reminder type, schedule version)
--                         enforced by a unique constraint so worker retries cannot
--                         create duplicate messages.

CREATE TABLE IF NOT EXISTS booking_reminders (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id       UUID        NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  -- 'checkin_tenant' | 'checkin_host' | 'checkout_tenant' | 'checkout_host'
  reminder_type    TEXT        NOT NULL,
  sent_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Timezone-aware scheduling context
  scheduled_utc    TIMESTAMPTZ,
  source_timezone  TEXT,
  schedule_version INTEGER     NOT NULL DEFAULT 1,

  -- Delivery lifecycle: 'scheduled' | 'sent' | 'cancelled' | 'superseded' | 'failed'
  status           TEXT        NOT NULL DEFAULT 'sent',

  -- Deterministic idempotency key: '<booking_id>:<reminder_type>:<schedule_version>'
  idempotency_key  TEXT,

  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- One reminder of each type per booking — prevents duplicates at DB level
  CONSTRAINT uix_booking_reminder_type UNIQUE (booking_id, reminder_type),

  -- Idempotent delivery keyed by booking, reminder type and schedule version
  CONSTRAINT uix_booking_reminder_idempotency
    UNIQUE (booking_id, reminder_type, schedule_version),

  CONSTRAINT chk_booking_reminder_status
    CHECK (status IN ('scheduled', 'sent', 'cancelled', 'superseded', 'failed'))
);

-- Backfill idempotency keys for any pre-existing rows.
UPDATE booking_reminders
SET idempotency_key = booking_id::text || ':' || reminder_type || ':' || schedule_version::text
WHERE idempotency_key IS NULL;

CREATE INDEX IF NOT EXISTS idx_booking_reminders_booking_id
  ON booking_reminders (booking_id);

-- Scheduler query: due reminders that are still pending delivery.
CREATE INDEX IF NOT EXISTS idx_booking_reminders_due
  ON booking_reminders (scheduled_utc)
  WHERE status = 'scheduled';

-- Scheduler query: pending reminders for a specific booking (recalculation / invalidation).
CREATE INDEX IF NOT EXISTS idx_booking_reminders_booking_status
  ON booking_reminders (booking_id, status);

-- Lookup by idempotency key for retry-safe inserts.
CREATE INDEX IF NOT EXISTS idx_booking_reminders_idempotency_key
  ON booking_reminders (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Lookup by reminder type and schedule version for superseding old schedules.
CREATE INDEX IF NOT EXISTS idx_booking_reminders_type_version
  ON booking_reminders (booking_id, reminder_type, schedule_version);
</｜｜DSML｜｜ parameter>