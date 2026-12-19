-- #63: Rate-limited contact-host messaging, scoped to a property inquiry.
-- #958: Participant-only access to booking messages (read state is per-user, never inferred from a thread ID).
-- #959: Durable per-user read markers/cursors and stable message event IDs so unread counts converge.

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  read_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  -- Stable identifier carried by realtime/notification events. Duplicate deliveries
  -- of the same event must be idempotent, so this value never changes once set.
  event_id UUID NOT NULL DEFAULT gen_random_uuid(),
  CHECK (sender_id != recipient_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_property_id ON messages(property_id);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(property_id, sender_id, recipient_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_recipient_unread ON messages(recipient_id) WHERE read_at IS NULL;

-- Stable event identity: one row per emitted message event, used to deduplicate
-- realtime deliveries and notification fan-out.
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_event_id ON messages(event_id);

-- Supports transactional read-state updates and unread computation per thread.
CREATE INDEX IF NOT EXISTS idx_messages_thread_created ON messages(property_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_messages_sender_created ON messages(sender_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_recipient_created ON messages(recipient_id, created_at);

-- #959: Durable per-user read markers. The source of truth for read state is the
-- (user_id, property_id) cursor below, not the legacy messages.read_at column.
-- A cursor is only ever advanced, so concurrent sends and reads converge.
CREATE TABLE IF NOT EXISTS message_read_cursors (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  -- Highest message created_at/id the user has acknowledged reading in this thread.
  last_read_message_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  last_read_at TIMESTAMP,
  -- Monotonic ordering key so a late-arriving read cannot move the cursor backwards.
  last_read_sequence BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, property_id)
);

CREATE INDEX IF NOT EXISTS idx_message_read_cursors_property ON message_read_cursors(property_id);
CREATE INDEX IF NOT EXISTS idx_message_read_cursors_user_updated ON message_read_cursors(user_id, updated_at);

-- Per-message, per-user read markers. Enables idempotent read acknowledgement
-- (INSERT ... ON CONFLICT DO NOTHING) and exact unread counts without relying on
-- a single shared read_at column.
CREATE TABLE IF NOT EXISTS message_read_markers (
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Event that caused the marker, for idempotent replay of realtime/notification events.
  source_event_id UUID,
  PRIMARY KEY (message_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_message_read_markers_user_read_at ON message_read_markers(user_id, read_at);
CREATE INDEX IF NOT EXISTS idx_message_read_markers_source_event ON message_read_markers(source_event_id) WHERE source_event_id IS NOT NULL;

-- Unread count computation: messages addressed to a user that have no read marker.
CREATE INDEX IF NOT EXISTS idx_messages_recipient_unmarked ON messages(recipient_id, property_id, created_at)
  WHERE read_at IS NULL;
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>