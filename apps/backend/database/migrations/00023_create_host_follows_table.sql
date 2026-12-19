-- Migration: 00023_create_host_follows_table.sql
--
-- Tracks which tenants follow which hosts.
-- A row (follower_id, host_id) means "follower_id follows host_id".
--
-- Privacy policy:
--   • Follow relationships are PRIVATE. There is no public read access to
--     follower lists or counts. Only the follower and the followed host may
--     read a row (see RLS policies below).
--
-- Constraints:
--   • follower_id ≠ host_id  — you cannot follow yourself
--   • UNIQUE(follower_id, host_id) — prevents duplicate follows (insert
--     on conflict is idempotent for the service layer)
--
-- Lifecycle:
--   • Both columns reference auth.users with ON DELETE CASCADE, so removing
--     either account removes the relationship (no orphaned rows).
--   • When a host is disabled (profiles.is_disabled = TRUE), their follows
--     are removed by the trigger at the bottom of this migration.
--
-- Both columns reference auth.users so Supabase RLS can query them directly.
=======

-- ── Table ─────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS host_follows (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  follower_id  UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  host_id      UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Prevent duplicate follows
  CONSTRAINT host_follows_unique UNIQUE (follower_id, host_id),

  -- Prevent self-follows
  CONSTRAINT host_follows_no_self_follow CHECK (follower_id <> host_id)
);

-- ── Indexes ───────────────────────────────────────────────────────────────────

-- "Give me everyone I follow" (used by GET /follows/hosts)
-- (follower_id, created_at DESC, id) supports keyset pagination.
CREATE INDEX IF NOT EXISTS idx_host_follows_follower
  ON host_follows (follower_id, created_at DESC, id DESC);

-- "Give me everyone who follows this host" (used by notification fan-out)
-- (host_id, created_at DESC, id) supports keyset pagination.
CREATE INDEX IF NOT EXISTS idx_host_follows_host
  ON host_follows (host_id, created_at DESC, id DESC);

-- ── Row-Level Security ────────────────────────────────────────────────────────

ALTER TABLE host_follows ENABLE ROW LEVEL SECURITY;

-- PRIVATE lists: a user may only see follow rows where they are the
-- follower or the followed host. There is intentionally no public read
-- policy, so anonymous/other users cannot enumerate relationships.
CREATE POLICY host_follows_select ON host_follows
  FOR SELECT USING (
    auth.uid() = follower_id OR auth.uid() = host_id
  );

-- A user may only create follows where they are the follower.
CREATE POLICY host_follows_insert ON host_follows
  FOR INSERT WITH CHECK (auth.uid() = follower_id);

-- A user may only delete their own follows (unfollow).
CREATE POLICY host_follows_delete ON host_follows
  FOR DELETE USING (auth.uid() = follower_id);

-- No UPDATE policy: follow rows are immutable; unfollow is a DELETE.

-- ── Comments ──────────────────────────────────────────────────────────────────

COMMENT ON TABLE host_follows IS
  'Tracks tenant → host follow relationships. '
  'A row exists while the follow is active; deleting the row is an unfollow.';

COMMENT ON COLUMN host_follows.follower_id IS
  'The user who chose to follow the host.';

COMMENT ON COLUMN host_follows.host_id IS
  'The host being followed. Must differ from follower_id.';

-- ── Lifecycle cleanup: host disabled ──────────────────────────────────────────

-- When a host is disabled (profiles.is_disabled flips to TRUE), remove all
-- follow relationships pointing at that host so disabled hosts do not retain
-- followers or leak relationship data.
CREATE OR REPLACE FUNCTION cleanup_host_follows_on_disable()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.is_disabled IS TRUE AND (OLD.is_disabled IS DISTINCT FROM TRUE) THEN
    DELETE FROM host_follows WHERE host_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_cleanup_host_follows_on_disable ON profiles;

CREATE TRIGGER trg_cleanup_host_follows_on_disable
  AFTER UPDATE OF is_disabled ON profiles
  FOR EACH ROW
  EXECUTE FUNCTION cleanup_host_follows_on_disable();
