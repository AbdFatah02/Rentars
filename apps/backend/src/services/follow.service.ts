/**
 * Host-follow service.
 *
 * Provides the business logic for the tenant → host follow graph stored in
 * the `host_follows` table (migration 00023).
 *
 * All functions return a ServiceResponse so controllers stay thin and error
 * handling is consistent with the rest of the codebase.
 */

import { supabase } from '@/config/supabase.js';
import type { ServiceResponse } from './index.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface HostFollow {
  id: string;
  follower_id: string;
  host_id: string;
  created_at: string;
  /** True when the follow already existed (idempotent repeat). */
  alreadyFollowing?: boolean;
}

/** Minimal host profile returned when listing followed hosts. */
export interface HostSummary {
  id: string;
  /** Display name sourced from the profiles table (may be null). */
  display_name: string | null;
  /** Avatar URL sourced from the profiles table (may be null). */
  avatar_url: string | null;
  /** ISO timestamp of when the current user followed this host. */
  followed_at: string;
}

/** Minimal follower profile returned when a host lists their followers. */
export interface FollowerSummary {
  id: string;
  display_name: string | null;
  avatar_url: string | null;
  followed_at: string;
}

/**
 * Privacy policy for the follow graph:
 *  - A user's "following" list is private and only readable by that user.
 *  - A host's "followers" list is private and only readable by that host.
 *  - Follower counts are exposed only to the owner of the list.
 *
 * Pagination options for list queries. Ordering is always stable
 * (`created_at DESC, id DESC`) so cursor/offset pagination never skips or
 * duplicates rows when follows happen concurrently.
 */
export interface ListPagination {
  /** Maximum number of rows to return (default 50, max 200). */
  limit?: number;
  /** Number of rows to skip (default 0). */
  offset?: number;
}

export interface PaginatedResult<T> {
  items: T[];
  /** Total number of rows available (for the owner only). */
  total: number;
  limit: number;
  offset: number;
  /** True when more rows exist beyond this page. */
  has_more: boolean;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function normalizePagination(pagination?: ListPagination): { limit: number; offset: number } {
  const rawLimit = pagination?.limit ?? DEFAULT_LIMIT;
  const rawOffset = pagination?.offset ?? 0;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), MAX_LIMIT)
    : DEFAULT_LIMIT;
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0;
  return { limit, offset };
}

/**
 * Determine whether a host account is active (not disabled/deleted).
 * Returns `false` when the profile is missing or marked disabled.
 */
async function isHostActive(hostId: string): Promise<ServiceResponse<boolean>> {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, is_disabled, deleted_at')
    .eq('id', hostId)
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: true, data: false };

  const row = data as Record<string, unknown>;
  const disabled = row.is_disabled === true;
  const deleted = row.deleted_at != null;
  if (disabled || deleted) return { success: true, data: false };

  // Admin suspension and account deletion are recorded on the users row. A
  // suspended or deleted host must not accept follows or receive fan-out.
  const { data: account, error: accountError } = await supabase
    .from('users')
    .select('status')
    .eq('id', hostId)
    .maybeSingle();

  if (accountError) return { success: false, error: accountError.message };
  const status = (account as { status?: string } | null)?.status;
  return { success: true, data: status !== 'suspended' && status !== 'deleted' };
}

// ─── Follow / Unfollow ────────────────────────────────────────────────────────

/**
 * Follow a host.
 *
 * Idempotent — if the follow already exists the function succeeds without
 * creating a duplicate row (uses INSERT … ON CONFLICT DO NOTHING).
 *
 * @param followerId - The authenticated user's id (must not equal hostId).
 * @param hostId     - The id of the host to follow.
 */
export async function followHost(
  followerId: string,
  hostId: string,
): Promise<ServiceResponse<HostFollow>> {
  const trimmedFollowerId = (followerId ?? '').trim();
  const trimmedHostId = (hostId ?? '').trim();

  if (!trimmedFollowerId || !trimmedHostId) {
    return { success: false, error: 'follower_id and host_id are required' };
  }
  if (trimmedFollowerId === trimmedHostId) {
    return { success: false, error: 'You cannot follow yourself' };
  }

  followerId = trimmedFollowerId;
  hostId = trimmedHostId;

  // Verify the target user exists and is active (prevents ghost follows and
  // follows of disabled/deleted hosts).
  const active = await isHostActive(hostId);
  if (!active.success) return { success: false, error: active.error };
  if (!active.data) return { success: false, error: 'Host not found' };

  // Upsert — ON CONFLICT DO NOTHING keeps the operation idempotent. The unique
  // constraint on (follower_id, host_id) guarantees no duplicate rows even
  // under concurrent requests.
  const { data, error } = await supabase
    .from('host_follows')
    .upsert(
      { follower_id: followerId, host_id: hostId },
      { onConflict: 'follower_id,host_id', ignoreDuplicates: true },
    )
    .select()
    .maybeSingle();

  if (error) {
    // 23505 = unique_violation: a concurrent request inserted the row first.
    // Treat as success and return the existing relationship.
    if ((error as { code?: string }).code === '23505') {
      const { data: existing, error: fetchErr } = await supabase
        .from('host_follows')
        .select('*')
        .eq('follower_id', followerId)
        .eq('host_id', hostId)
        .maybeSingle();

      if (fetchErr) return { success: false, error: fetchErr.message };
      if (existing) return { success: true, data: { ...(existing as HostFollow), alreadyFollowing: true } };
    }
    return { success: false, error: error.message };
  }

  // If the row already existed upsert returns null data with ignoreDuplicates
  if (!data) {
    // Re-fetch the existing row so the caller gets the full object
    const { data: existing, error: fetchErr } = await supabase
      .from('host_follows')
      .select('*')
      .eq('follower_id', followerId)
      .eq('host_id', hostId)
      .maybeSingle();

    if (fetchErr) return { success: false, error: fetchErr.message };
    if (!existing) return { success: false, error: 'Follow relationship not found' };
    return { success: true, data: { ...(existing as HostFollow), alreadyFollowing: true } };
  }

  return { success: true, data: data as HostFollow };
}

/**
 * Unfollow a host.
 *
 * Idempotent — if no follow row exists the function succeeds silently.
 *
 * @param followerId - The authenticated user's id.
 * @param hostId     - The id of the host to unfollow.
 */
export async function unfollowHost(
  followerId: string,
  hostId: string,
): Promise<ServiceResponse<void>> {
  const trimmedFollowerId = (followerId ?? '').trim();
  const trimmedHostId = (hostId ?? '').trim();

  if (!trimmedFollowerId || !trimmedHostId) {
    return { success: false, error: 'follower_id and host_id are required' };
  }

  // Deleting a non-existent row is a no-op, so repeated unfollows are safe.
  const { error } = await supabase
    .from('host_follows')
    .delete()
    .eq('follower_id', trimmedFollowerId)
    .eq('host_id', trimmedHostId);

  if (error) return { success: false, error: error.message };
  return { success: true };
}

/**
 * Remove all follow relationships involving a user.
 *
 * Called during account lifecycle cleanup (account deletion or host
 * deactivation) so no orphaned or inaccessible relationships remain.
 * Removes both rows where the user is the follower and rows where the user
 * is the followed host.
 *
 * @param userId - The account being removed or disabled.
 */
export async function removeAllFollowsForUser(
  userId: string,
): Promise<ServiceResponse<{ removed: number }>> {
  const trimmed = (userId ?? '').trim();
  if (!trimmed) {
    return { success: false, error: 'user_id is required' };
  }

  const { data, error } = await supabase
    .from('host_follows')
    .delete()
    .or(`follower_id.eq.${trimmed},host_id.eq.${trimmed}`)
    .select('id');

  if (error) return { success: false, error: error.message };
  return { success: true, data: { removed: (data ?? []).length } };
}

/**
 * Clean up follows pointing at a host that has been disabled.
 *
 * Disabled hosts must not retain follower relationships (they would be
 * inaccessible and skew counts). Idempotent.
 */
export async function removeFollowersForDisabledHost(
  hostId: string,
): Promise<ServiceResponse<{ removed: number }>> {
  const trimmed = (hostId ?? '').trim();
  if (!trimmed) {
    return { success: false, error: 'host_id is required' };
  }

  const { data, error } = await supabase
    .from('host_follows')
    .delete()
    .eq('host_id', trimmed)
    .select('id');

  if (error) return { success: false, error: error.message };
  return { success: true, data: { removed: (data ?? []).length } };
}

// ─── Queries ──────────────────────────────────────────────────────────────────

/**
 * List hosts that `followerId` is currently following.
 *
 * PRIVATE: only the owner (`requesterId === followerId`) may read this list.
 * Results are paginated with a stable ordering (`created_at DESC, id DESC`).
 */
export async function getFollowedHosts(
  followerId: string,
  requesterId: string,
  pagination?: ListPagination,
): Promise<ServiceResponse<PaginatedResult<HostSummary>>> {
  const trimmedFollowerId = (followerId ?? '').trim();
  const trimmedRequesterId = (requesterId ?? '').trim();

  if (!trimmedFollowerId) {
    return { success: false, error: 'follower_id is required' };
  }
  if (!trimmedRequesterId) {
    return { success: false, error: 'requester_id is required' };
  }
  if (trimmedRequesterId !== trimmedFollowerId) {
    return { success: false, error: 'Forbidden: follow lists are private' };
  }

  const { limit, offset } = normalizePagination(pagination);

  const { data, error, count } = await supabase
    .from('host_follows')
    .select(`
      id,
      host_id,
      created_at,
      profiles!host_follows_host_id_fkey (
        id,
        display_name,
        avatar_url
      )
    `, { count: 'exact' })
    .eq('follower_id', trimmedFollowerId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) return { success: false, error: error.message };

  const hosts: HostSummary[] = (data ?? []).map((row: Record<string, unknown>) => {
    const profile = row.profiles as Record<string, unknown> | null;
    return {
      id:           String(row.host_id),
      display_name: profile ? (profile.display_name as string | null) : null,
      avatar_url:   profile ? (profile.avatar_url as string | null) : null,
      followed_at:  String(row.created_at),
    };
  });

  const total = count ?? hosts.length;
  return {
    success: true,
    data: {
      items: hosts,
      total,
      limit,
      offset,
      has_more: offset + hosts.length < total,
    },
  };
}

/**
 * List followers of a given host.
 *
 * PRIVATE: only the host themselves (`requesterId === hostId`) may read this
 * list. Results are paginated with a stable ordering (`created_at DESC, id DESC`).
 */
export async function getHostFollowers(
  hostId: string,
  requesterId: string,
  pagination?: ListPagination,
): Promise<ServiceResponse<PaginatedResult<FollowerSummary>>> {
  const trimmedHostId = (hostId ?? '').trim();
  const trimmedRequesterId = (requesterId ?? '').trim();

  if (!trimmedHostId) {
    return { success: false, error: 'host_id is required' };
  }
  if (!trimmedRequesterId) {
    return { success: false, error: 'requester_id is required' };
  }
  if (trimmedRequesterId !== trimmedHostId) {
    return { success: false, error: 'Forbidden: follower lists are private' };
  }

  const { limit, offset } = normalizePagination(pagination);

  const { data, error, count } = await supabase
    .from('host_follows')
    .select(`
      id,
      follower_id,
      created_at,
      profiles!host_follows_follower_id_fkey (
        id,
        display_name,
        avatar_url
      )
    `, { count: 'exact' })
    .eq('host_id', trimmedHostId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) return { success: false, error: error.message };

  const followers: FollowerSummary[] = (data ?? []).map((row: Record<string, unknown>) => {
    const profile = row.profiles as Record<string, unknown> | null;
    return {
      id:           String(row.follower_id),
      display_name: profile ? (profile.display_name as string | null) : null,
      avatar_url:   profile ? (profile.avatar_url as string | null) : null,
      followed_at:  String(row.created_at),
    };
  });

  const total = count ?? followers.length;
  return {
    success: true,
    data: {
      items: followers,
      total,
      limit,
      offset,
      has_more: offset + followers.length < total,
    },
  };
}

/**
 * Return the follower count for a host.
 *
 * PRIVATE: only the host themselves may read their follower count.
 * Counts are computed from the authoritative `host_follows` table so they
 * stay accurate after concurrent follow/unfollow actions.
 */
export async function getHostFollowerCount(
  hostId: string,
  requesterId: string,
): Promise<ServiceResponse<number>> {
  const trimmedHostId = (hostId ?? '').trim();
  const trimmedRequesterId = (requesterId ?? '').trim();

  if (!trimmedHostId) {
    return { success: false, error: 'host_id is required' };
  }
  if (!trimmedRequesterId) {
    return { success: false, error: 'requester_id is required' };
  }
  if (trimmedRequesterId !== trimmedHostId) {
    return { success: false, error: 'Forbidden: follower counts are private' };
  }

  const { count, error } = await supabase
    .from('host_follows')
    .select('id', { count: 'exact', head: true })
    .eq('host_id', trimmedHostId);

  if (error) return { success: false, error: error.message };
  return { success: true, data: count ?? 0 };
}

/**
 * Check whether `followerId` is currently following `hostId`.
 *
 * @returns `{ success: true, data: true }` if following, `{ success: true, data: false }` if not.
 */
export async function isFollowing(
  followerId: string,
  hostId: string,
): Promise<ServiceResponse<boolean>> {
  if (!followerId || !hostId) {
    return { success: false, error: 'follower_id and host_id are required' };
  }

  const { data, error } = await supabase
    .from('host_follows')
    .select('id')
    .eq('follower_id', followerId)
    .eq('host_id', hostId)
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  return { success: true, data: data !== null };
}

/**
 * Return the ids of all followers for a host.
 *
 * Used internally by the notification fan-out — returns raw UUIDs only,
 * no profile joins, for maximum throughput.
 *
 * @param hostId - The host whose follower ids to retrieve.
 */
export async function getHostFollowerIds(
  hostId: string,
): Promise<ServiceResponse<string[]>> {
  const trimmedHostId = (hostId ?? '').trim();
  if (!trimmedHostId) {
    return { success: false, error: 'host_id is required' };
  }

  // Internal fan-out helper: only active hosts should have followers notified.
  const active = await isHostActive(trimmedHostId);
  if (!active.success) return { success: false, error: active.error };
  if (!active.data) return { success: true, data: [] };

  const { data, error } = await supabase
    .from('host_follows')
    .select('follower_id')
    .eq('host_id', trimmedHostId)
    .order('id', { ascending: true });

  if (error) return { success: false, error: error.message };

  const ids = (data ?? []).map((row: { follower_id: string }) => row.follower_id);
  return { success: true, data: ids };
}
