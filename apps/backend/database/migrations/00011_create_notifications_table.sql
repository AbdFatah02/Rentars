-- Notifications table for in-app notifications
CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(50) NOT NULL,
  data JSONB DEFAULT '{}',
  read BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_notifications_user_id ON notifications(user_id);
CREATE INDEX idx_notifications_read ON notifications(user_id, read);

-- Stable event IDs and idempotency constraints so duplicate realtime/notification
-- events cannot be recorded (and therefore counted) more than once.
ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS event_id VARCHAR(255),
  ADD COLUMN IF NOT EXISTS message_id UUID,
  ADD COLUMN IF NOT EXISTS read_at TIMESTAMP;

-- A given event may only be recorded once per user; duplicate deliveries are ignored.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_user_event_id
  ON notifications(user_id, event_id)
  WHERE event_id IS NOT NULL;

-- A message may only produce one notification per user, keeping unread counts
-- convergent with the durable message state.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_user_message_id
  ON notifications(user_id, message_id)
  WHERE message_id IS NOT NULL;

-- Supports efficient unread counting per user.
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
  ON notifications(user_id)
  WHERE read = FALSE;