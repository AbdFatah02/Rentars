/**
 * Follow routes — mounted at /api/v1/follows
 *
 * All routes require a valid JWT (authenticate middleware).
 */

import { Router } from 'express';
import { authenticate } from '@/middleware/auth.middleware.js';
import { followRateLimit, followTargetRateLimit } from '@/middleware/rateLimit.middleware.js';
import {
  followHostHandler,
  unfollowHostHandler,
  followStatusHandler,
  listFollowedHostsHandler,
  listFollowersHandler,
} from '@/controllers/follow.controller.js';

const router = Router();

// All follow routes require authentication
router.use(authenticate);

/**
 * Normalize pagination query params for private follow lists.
 * Defaults: page=1, limit=20; limit is clamped to [1, 100].
 */
function parsePagination(query: Record<string, unknown>): { page: number; limit: number } {
  const rawPage = Number.parseInt(String(query.page ?? '1'), 10);
  const rawLimit = Number.parseInt(String(query.limit ?? '20'), 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 20;
  return { page, limit };
}

/**
 * Follow lists are private: only the authenticated owner may read them.
 * The controller resolves the owner from the JWT; any explicit userId/ownerId
 * query param targeting another account is rejected here.
 */
function enforceListOwnership(req: { user?: { id?: string }; query: Record<string, unknown> }): void {
  const requestedOwner = req.query.userId ?? req.query.ownerId;
  if (requestedOwner !== undefined && String(requestedOwner) !== String(req.user?.id ?? '')) {
    const err = new Error('Forbidden: follow lists are private to their owner') as Error & { status?: number };
    err.status = 403;
    throw err;
  }
}

/**
 * @openapi
 * /api/v1/follows/hosts:
 *   get:
 *     tags: [Follows]
 *     summary: List hosts the current user follows
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
 *     responses:
 *       200:
 *         description: Paginated array of followed host summaries
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden (private list owned by another user)
 */
router.get('/hosts', (req, res, next) => {
  try {
    enforceListOwnership(req as never);
    const { page, limit } = parsePagination(req.query as Record<string, unknown>);
    (req as never as { pagination: { page: number; limit: number } }).pagination = { page, limit };
    return listFollowedHostsHandler(req, res, next);
  } catch (err) {
    return next(err);
  }
});

/**
 * @openapi
 * /api/v1/follows/followers:
 *   get:
 *     tags: [Follows]
 *     summary: List users following the current user (as host)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
 *     responses:
 *       200:
 *         description: Paginated array of follower summaries
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden (private list owned by another user)
 */
router.get('/followers', (req, res, next) => {
  try {
    enforceListOwnership(req as never);
    const { page, limit } = parsePagination(req.query as Record<string, unknown>);
    (req as never as { pagination: { page: number; limit: number } }).pagination = { page, limit };
    return listFollowersHandler(req, res, next);
  } catch (err) {
    return next(err);
  }
});

/**
 * @openapi
 * /api/v1/follows/hosts/{hostId}/status:
 *   get:
 *     tags: [Follows]
 *     summary: Check if the current user follows a specific host
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: hostId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: "{ following: boolean }"
 *       401:
 *         description: Unauthorized
 */
router.get('/hosts/:hostId/status', followStatusHandler);

/**
 * @openapi
 * /api/v1/follows/hosts/{hostId}:
 *   post:
 *     tags: [Follows]
 *     summary: Follow a host
 *     description: Idempotent and concurrency-safe — safe to call repeatedly if already following.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: hostId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       201:
 *         description: Follow created (or already existed)
 *       404:
 *         description: Host not found
 *       422:
 *         description: Cannot follow yourself
 *       401:
 *         description: Unauthorized
 */
router.post('/hosts/:hostId', followRateLimit, followTargetRateLimit, followHostHandler);

/**
 * @openapi
 * /api/v1/follows/hosts/{hostId}:
 *   delete:
 *     tags: [Follows]
 *     summary: Unfollow a host
 *     description: Idempotent and concurrency-safe — safe to call repeatedly if not following.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: hostId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       204:
 *         description: Unfollowed (or was never following)
 *       401:
 *         description: Unauthorized
 */
router.delete('/hosts/:hostId', followRateLimit, followTargetRateLimit, unfollowHostHandler);

export default router;
