-- Enforce single ownership per push endpoint and support lifecycle cleanup.
--
-- The previous UNIQUE(user_id, endpoint) constraint allowed the same browser
-- endpoint to be registered under multiple user_ids simultaneously (e.g. after
-- an account switch on the same device), so a previous account could keep
-- receiving push notifications meant for the new account. An endpoint must
-- belong to exactly one user at a time.
--
-- This migration also adds renewal tracking (updated_at / last_seen_at) so
-- stale subscriptions can be detected and cleaned up, and ensures subscriptions
-- are removed when the owning account is deleted.

-- Collapse any pre-existing duplicate endpoints across users, keeping the
-- most recently created row as the owner.
DELETE FROM push_subscriptions a
USING push_subscriptions b
WHERE a.endpoint = b.endpoint
  AND a.id <> b.id
  AND (a.created_at < b.created_at OR (a.created_at = b.created_at AND a.id < b.id));

ALTER TABLE push_subscriptions DROP CONSTRAINT IF EXISTS push_subscriptions_user_id_endpoint_key;

ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_endpoint_key UNIQUE (endpoint);

-- Renewal tracking columns. updated_at is bumped whenever a subscription is
-- (re)registered or refreshed; last_seen_at records the last successful
-- delivery/verification so stale endpoints can be pruned.
ALTER TABLE push_subscriptions
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE push_subscriptions
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;

-- Backfill updated_at from created_at for existing rows.
UPDATE push_subscriptions
SET updated_at = created_at
WHERE updated_at IS NULL OR updated_at < created_at;

-- Indexes to support per-user lookups and stale-subscription cleanup.
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id
  ON push_subscriptions (user_id);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_last_seen_at
  ON push_subscriptions (last_seen_at);

-- Ensure subscriptions are removed when the owning account is deleted.
-- Drop any existing FK on user_id first so the cascade can be (re)applied
-- regardless of its previous definition.
DO $$
DECLARE
  fk_name TEXT;
BEGIN
  SELECT con.conname INTO fk_name
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY (con.conkey)
  WHERE rel.relname = 'push_subscriptions'
    AND con.contype = 'f'
    AND att.attname = 'user_id'
  LIMIT 1;

  IF fk_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE push_subscriptions DROP CONSTRAINT %I', fk_name);
  END IF;
END $$;

ALTER TABLE push_subscriptions
  ADD CONSTRAINT push_subscriptions_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;