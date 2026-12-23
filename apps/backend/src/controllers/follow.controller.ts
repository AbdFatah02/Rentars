/**
 * Follow controller — thin HTTP adapter over follow.service.ts.
 *
 * All routes are auth-guarded (see follow.routes.ts).
 */

import type { Response } from 'express';
import type { AuthRequest } from '@/middleware/auth.middleware.js';
import {
  followHost,
  unfollowHost,
  getFollowedHosts,
  getHostFollowers,
  isFollowing,
} from '@/services/follow.service.js';

// ─── Pagination helpers ───────────────────────────────────────────────────────

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

interface PaginationParams {
  limit: number;
  offset: number;
}

/**
 * Parse and clamp `limit` / `offset` query parameters.
 * Invalid or missing values fall back to safe defaults.
 */
function parsePagination(query: Record<string, unknown>): PaginationParams {
  const rawLimit = Number(query.limit);
  const rawOffset = Number(query.offset);

  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), MAX_LIMIT)
    : DEFAULT_LIMIT;

  const offset = Number.isFinite(rawOffset) && rawOffset > 0
    ? Math.floor(rawOffset)
    : 0;

  return { limit, offset };
}

// ─── Follow / Unfollow ────────────────────────────────────────────────────────

/**
 * POST /api/v1/follows/hosts/:hostId
 *
 * Follow a host.  Idempotent — safe to call multiple times.
 *
 * Response 201 on first follow, 200 on duplicate (already following).
 */
export async function followHostHandler(req: AuthRequest, res: Response): Promise<void> {
  const followerId = req.userId;
  if (!followerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { hostId } = req.params;
  const result = await followHost(followerId, hostId);

  if (!result.success) {
    const status = result.error === 'Host not found' ? 404
      : result.error === 'You cannot follow yourself' ? 422
      : 400;
    res.status(status).json({ error: result.error });
    return;
  }

  // Idempotent: 201 on first follow, 200 when already following.
  const alreadyFollowing = (result.data as { alreadyFollowing?: boolean } | undefined)
    ?.alreadyFollowing === true;
  res.status(alreadyFollowing ? 200 : 201).json({ data: result.data });
}

/**
 * DELETE /api/v1/follows/hosts/:hostId
 *
 * Unfollow a host.  Idempotent — safe to call even if not currently following.
 *
 * Response 204 always on success.
 */
export async function unfollowHostHandler(req: AuthRequest, res: Response): Promise<void> {
  const followerId = req.userId;
  if (!followerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { hostId } = req.params;
  const result = await unfollowHost(followerId, hostId);

  if (!result.success) {
    const status = result.error === 'Host not found' ? 404 : 400;
    res.status(status).json({ error: result.error });
    return;
  }

  // Idempotent: 204 whether or not a relationship existed.
  res.status(204).send();
}

// ─── Status check ─────────────────────────────────────────────────────────────

/**
 * GET /api/v1/follows/hosts/:hostId/status
 *
 * Returns whether the authenticated user is currently following the given host.
 *
 * Response: { following: boolean }
 */
export async function followStatusHandler(req: AuthRequest, res: Response): Promise<void> {
  const followerId = req.userId;
  if (!followerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { hostId } = req.params;
  const result = await isFollowing(followerId, hostId);

  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  res.json({ following: result.data });
}

// ─── Listings ─────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/follows/hosts
 *
 * List all hosts that the authenticated user is currently following.
 *
 * Response: { data: HostSummary[] }
 */
export async function listFollowedHostsHandler(req: AuthRequest, res: Response): Promise<void> {
  const followerId = req.userId;
  if (!followerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { limit, offset } = parsePagination(req.query as Record<string, unknown>);
  // Owner-only list: the caller is both the subject and the requester.
  const result = await getFollowedHosts(followerId, followerId, { limit, offset });

  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  res.json({ data: result.data, pagination: { limit, offset } });
}

/**
 * GET /api/v1/follows/followers
 *
 * List users who follow the authenticated user (as a host).
 *
 * Follower lists are private: only the host themselves may read their own
 * follower list.  Requests targeting another host are rejected with 403 so
 * follower identities are never exposed to unauthorized users.
 *
 * Response: { data: FollowerSummary[], pagination: { limit, offset } }
 */
export async function listFollowersHandler(req: AuthRequest, res: Response): Promise<void> {
  const hostId = req.userId;
  if (!hostId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  // Ownership check: a caller may only read their own follower list.
  const requestedHostId = typeof req.query.hostId === 'string' && req.query.hostId.length > 0
    ? req.query.hostId
    : hostId;
  if (requestedHostId !== hostId) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  const { limit, offset } = parsePagination(req.query as Record<string, unknown>);
  // Owner-only list: the caller is both the subject and the requester.
  const result = await getHostFollowers(hostId, hostId, { limit, offset });

  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  res.json({ data: result.data, pagination: { limit, offset } });
}
