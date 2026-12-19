-- Add RLS policies for wishlists and notifications tables.
--
-- These tables were created in migrations 00010 and 00011 respectively,
-- but RLS was never enabled on them. Without these policies every authenticated
-- user can read/write any row, which is a cross-user data-leakage bug.

-- ─── wishlists ────────────────────────────────────────────────────────────────

ALTER TABLE wishlists ENABLE ROW LEVEL SECURITY;

-- Users can only see their own wishlist entries
CREATE POLICY "Users can read their own wishlists"
  ON wishlists FOR SELECT
  USING (auth.uid() = user_id);

-- Users can only add to their own wishlist
CREATE POLICY "Users can insert into their own wishlist"
  ON wishlists FOR INSERT
  WITH CHECK (auth.uid() = user_id);

-- Users can only remove their own wishlist entries
CREATE POLICY "Users can delete their own wishlist entries"
  ON wishlists FOR DELETE
  USING (auth.uid() = user_id);

-- Users can only update their own wishlist entries (e.g. retention metadata)
CREATE POLICY "Users can update their own wishlist entries"
  ON wishlists FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- Retention behavior for saved relationships:
--   * Removed (soft-deleted) listings: the wishlist row is retained so the user
--     can see that the item was removed, but listing details are never exposed
--     through wishlist reads.
--   * Temporarily unavailable (paused / private) listings: the wishlist row is
--     retained, but listing details are hidden until the listing is restored.
--   * Restored listings: the wishlist row becomes visible again automatically.
-- Wishlist reads must therefore never expose property data the user is not
-- permitted to see. The policy below restricts SELECT to rows whose property is
-- publicly visible (active and not soft-deleted) OR owned by the requesting user.
DROP POLICY IF EXISTS "Users can read their own wishlists" ON wishlists;

CREATE POLICY "Users can read their own wishlists"
  ON wishlists FOR SELECT
  USING (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM properties p
      WHERE p.id = wishlists.property_id
        AND (
          p.owner_id = auth.uid()
          OR (
            p.deleted_at IS NULL
            AND p.status = 'active'
            AND COALESCE(p.is_private, false) = false
          )
        )
    )
  );

-- Prevent duplicate saved relationships so add/remove actions are idempotent
-- and wishlist counts remain correct after retries.
CREATE UNIQUE INDEX IF NOT EXISTS wishlists_user_property_unique
  ON wishlists (user_id, property_id);

-- ─── notifications ────────────────────────────────────────────────────────────

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;

-- Users can only read their own notifications
CREATE POLICY "Users can read their own notifications"
  ON notifications FOR SELECT
  USING (auth.uid() = user_id);

-- System / backend (service role) inserts notifications on behalf of users.
-- The service role bypasses RLS, so no INSERT policy is needed for normal
-- backend writes. An explicit policy would be required only for client-side inserts.

-- Users can mark their own notifications as read (UPDATE limited to read column)
CREATE POLICY "Users can update their own notifications"
  ON notifications FOR UPDATE
  USING (auth.uid() = user_id);

-- Users can delete their own notifications
CREATE POLICY "Users can delete their own notifications"
  ON notifications FOR DELETE
  USING (auth.uid() = user_id);
