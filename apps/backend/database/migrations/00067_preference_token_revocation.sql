-- Migration 00067: Add preference token version/revocation support
-- Allows preference tokens to be rotated or revoked according to policy.

BEGIN;

-- Track a per-user token version so that all previously issued preference
-- tokens can be invalidated by incrementing the version.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS preference_token_version INTEGER NOT NULL DEFAULT 0;

-- Optional revocation table for fine-grained, per-token revocation
-- (e.g. single-token logout, compromised link, or policy expiry).
CREATE TABLE IF NOT EXISTS preference_token_revocations (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_id TEXT NOT NULL,
    revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reason TEXT,
    expires_at TIMESTAMPTZ,
    CONSTRAINT preference_token_revocations_user_token_unique UNIQUE (user_id, token_id)
);

CREATE INDEX IF NOT EXISTS idx_preference_token_revocations_user_id
    ON preference_token_revocations (user_id);

CREATE INDEX IF NOT EXISTS idx_preference_token_revocations_expires_at
    ON preference_token_revocations (expires_at)
    WHERE expires_at IS NOT NULL;

COMMIT;