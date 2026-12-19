import type { Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.js';
import {
  submitReview,
  getReviewsForProperty,
  getReviewsForUser,
  getAverageRating,
  addHostResponse,
  flagReview,
  reportReview as serviceReportReview,
  startModeration,
  takeModerationAction,
  submitAppeal,
  resolveAppeal,
  moderateReview,
  getFlaggedReviews,
  approveReview,
  rejectReview,
  getPendingReviews,
  moderateHostResponse,
  getResponseHistory,
  getModerationQueue,
  getPendingAppeals,
  editHostResponse,
  deleteHostResponse,
} from '../services/review.service.js';
import {
  getReviewRepairQueue,
  reconcileAllReviews,
  resolveRepairTask,
  getRatingReconciliationStatus,
} from '../services/reviewSync.service.js';
import {
  getReviewOnChainStatus,
  retryOnChainSubmission,
} from '../services/reviewOnChain.service.js';

const ELIGIBILITY_ERROR_CODES = new Set([
  'BOOKING_NOT_FOUND',
  'NOT_A_PARTICIPANT',
  'BOOKING_NOT_COMPLETED',
  'REVIEW_WINDOW_CLOSED',
  'REVIEW_WINDOW_NOT_OPEN',
  'REVIEW_ALREADY_EXISTS',
  'INVALID_REVIEW_TARGET',
  'WRONG_PROPERTY',
  'SELF_REVIEW_NOT_ALLOWED',
]);

function isEligibilityError(error?: string): boolean {
  if (!error) return false;
  return ELIGIBILITY_ERROR_CODES.has(error);
}

export async function createReview(req: AuthRequest, res: Response): Promise<void> {
  const { bookingId, targetId, rating, comment, propertyId } = req.body;
  const reviewerId = req.userId;

  if (!reviewerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  if (!bookingId || typeof bookingId !== 'string') {
    res.status(400).json({ error: 'bookingId is required', code: 'BOOKING_NOT_FOUND' });
    return;
  }

  if (!targetId || typeof targetId !== 'string') {
    res.status(400).json({ error: 'targetId is required', code: 'INVALID_REVIEW_TARGET' });
    return;
  }

  if (typeof rating !== 'number' || Number.isNaN(rating) || rating < 1 || rating > 5) {
    res.status(400).json({ error: 'rating must be a number between 1 and 5' });
    return;
  }

  // Eligibility is derived server-side from the booking; any client-supplied
  // propertyId is only used as a consistency check, never as authority.
  const eligibility = await getReviewEligibility(bookingId, reviewerId, targetId);
  if (!eligibility.success) {
    res.status(400).json({ error: eligibility.error });
    return;
  }

  if (!eligibility.data.eligible) {
    const code = eligibility.data.reasonCode ?? 'NOT_ELIGIBLE';
    const status = code === 'REVIEW_ALREADY_EXISTS' ? 409 : 403;
    res.status(status).json({
      error: eligibility.data.reason ?? 'You are not eligible to review this booking',
      code,
      eligibility: eligibility.data,
    });
    return;
  }

  if (propertyId && eligibility.data.propertyId && propertyId !== eligibility.data.propertyId) {
    res.status(403).json({
      error: 'Review property does not match the booking property',
      code: 'WRONG_PROPERTY',
      eligibility: eligibility.data,
    });
    return;
  }

  const result = await submitReview(
    bookingId,
    reviewerId,
    targetId,
    rating,
    comment,
    eligibility.data.propertyId ?? propertyId,
  );
  if (!result.success) {
    if (isEligibilityError(result.error)) {
      const code = result.error as string;
      const status = code === 'REVIEW_ALREADY_EXISTS' ? 409 : 403;
      res.status(status).json({ error: result.error, code });
      return;
    }
    res.status(400).json({ error: result.error });
    return;
  }
  res.status(201).json(result.data);
}

/**
 * GET /api/v1/reviews/eligibility/:bookingId
 * Returns whether the authenticated user may review the given booking, and why not.
 * Ownership-scoped: only booking participants can query eligibility.
 */
export async function getBookingReviewEligibility(req: AuthRequest, res: Response): Promise<void> {
  const reviewerId = req.userId;
  if (!reviewerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const bookingId = req.params.bookingId;
  if (!bookingId) {
    res.status(400).json({ error: 'bookingId is required' });
    return;
  }

  const targetId = typeof req.query.targetId === 'string' ? req.query.targetId : undefined;

  const result = await getReviewEligibilityForBooking(bookingId, reviewerId, targetId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function getPropertyReviews(req: Request, res: Response): Promise<void> {
  const pagination = (req as Request & { parsedPagination?: { page: number; pageSize: number } }).parsedPagination;
  const result = await getReviewsForProperty(req.params.id, pagination?.page ?? 1, pagination?.pageSize ?? 20);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function getUserReviews(req: Request, res: Response): Promise<void> {
  const pagination = (req as Request & { parsedPagination?: { page: number; pageSize: number } }).parsedPagination;
  const result = await getReviewsForUser(req.params.id, pagination?.page ?? 1, pagination?.pageSize ?? 20);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function getUserAverageRating(req: Request, res: Response): Promise<void> {
  const result = await getAverageRating(req.params.id);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ average: result.data });
}

const MAX_HOST_RESPONSE_LENGTH = 1000;

function classifyHostResponseError(error?: string): number {
  const message = (error ?? '').toLowerCase();
  if (
    message.includes('only the property owner') ||
    message.includes('only the reviewed host') ||
    message.includes('not authorized') ||
    message.includes('forbidden')
  ) {
    return 403;
  }
  if (
    message.includes('already exists') ||
    message.includes('conflict') ||
    message.includes('cannot be edited') ||
    message.includes('not editable')
  ) {
    return 409;
  }
  if (
    message.includes('edit') ||
    message.includes('removed') ||
    message.includes('moderation') ||
    message.includes('deleted') ||
    message.includes('lifecycle')
  ) {
    return 422;
  }
  return 400;
}

function validateHostResponseContent(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'response is required' };
  }
  const value = raw.trim();
  if (value.length > MAX_HOST_RESPONSE_LENGTH) {
    return { ok: false, error: `Response must be at most ${MAX_HOST_RESPONSE_LENGTH} characters` };
  }
  return { ok: true, value };
}

export async function respondToReview(req: AuthRequest, res: Response): Promise<void> {
  const hostId = req.userId;
  if (!hostId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const validated = validateHostResponseContent(req.body?.response);
  if (!validated.ok) {
    res.status(400).json({ error: validated.error });
    return;
  }
  const result = await addHostResponse(req.params.id, hostId, validated.value);
  if (!result.success) {
    res.status(classifyHostResponseError(result.error)).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/** PATCH /api/reviews/:id/response — host: edit an existing response (owner only) */
export async function editReviewResponse(req: AuthRequest, res: Response): Promise<void> {
  const hostId = req.userId;
  if (!hostId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const validated = validateHostResponseContent(req.body?.response);
  if (!validated.ok) {
    res.status(400).json({ error: validated.error });
    return;
  }
  const result = await editHostResponse(req.params.id, hostId, validated.value);
  if (!result.success) {
    res.status(classifyHostResponseError(result.error)).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/** DELETE /api/reviews/:id/response — host: delete a response (owner only) */
export async function deleteReviewResponse(req: AuthRequest, res: Response): Promise<void> {
  const hostId = req.userId;
  if (!hostId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const result = await deleteHostResponse(req.params.id, hostId);
  if (!result.success) {
    res.status(classifyHostResponseError(result.error)).json({ error: result.error });
    return;
  }
  res.json(result.data ?? { message: 'Host response deleted' });
}

/** GET /api/reviews/:id/response/history — admin: full edit history for a response */
export async function getReviewResponseHistory(req: AuthRequest, res: Response): Promise<void> {
  const result = await getResponseHistory(req.params.id);
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }
  res.json({ data: result.data });
}

/** PATCH /api/reviews/:id/response/moderate — admin: approve/reject/remove a host response */
export async function moderateHostResponseHandler(req: AuthRequest, res: Response): Promise<void> {
  const moderatorId = req.userId;
  if (!moderatorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { status, note } = req.body as { status?: string; note?: string };
  if (!status || !['approved', 'rejected', 'removed'].includes(status)) {
    res.status(400).json({ error: 'status must be one of: approved, rejected, removed' });
    return;
  }

  const result = await moderateHostResponse(
    req.params.id,
    status as 'approved' | 'rejected' | 'removed',
    moderatorId,
    note,
  );

  if (!result.success) {
    res.status(classifyHostResponseError(result.error)).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function reportReview(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const { reason } = req.body;
  if (!reason || typeof reason !== 'string' || !reason.trim()) {
    res.status(400).json({ error: 'Flag reason is required' });
    return;
  }
  const result = await flagReview(req.params.id, userId, reason);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ message: 'Review reported for moderation' });
}

/**
 * POST /api/v1/reviews/:id/report
 * Structured report with a policy reason code.
 */
export async function reportReviewStructured(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const { reasonCode, details } = req.body;
  if (!reasonCode || typeof reasonCode !== 'string') {
    res.status(400).json({ error: 'reasonCode is required' });
    return;
  }
  const result = await serviceReportReview(req.params.id, userId, reasonCode, details);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.status(201).json({ message: 'Review reported', review: result.data });
}

/**
 * PATCH /api/v1/reviews/:id/moderation/start
 * Start moderation review on a reported review.  Admin-only.
 */
export async function startModerationHandler(req: AuthRequest, res: Response): Promise<void> {
  const moderatorId = req.userId;
  if (!moderatorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const result = await startModeration(req.params.id, moderatorId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/**
 * POST /api/v1/reviews/:id/moderation-action
 * Take a moderation action (hide/remove/keep) with a policy code.  Admin-only.
 */
export async function moderationActionHandler(req: AuthRequest, res: Response): Promise<void> {
  const moderatorId = req.userId;
  if (!moderatorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const { action, policyVersion, policyCode, explanation } = req.body;
  const result = await takeModerationAction(
    req.params.id,
    moderatorId,
    action,
    policyVersion,
    policyCode,
    explanation,
  );
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/**
 * POST /api/v1/reviews/:id/appeal
 * Submit an appeal for a moderation decision.  Only the review author can appeal.
 */
export async function submitAppealHandler(req: AuthRequest, res: Response): Promise<void> {
  const appellantId = req.userId;
  if (!appellantId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const { reason } = req.body;
  if (!reason || typeof reason !== 'string' || !reason.trim()) {
    res.status(400).json({ error: 'reason is required' });
    return;
  }
  const result = await submitAppeal(req.params.id, appellantId, reason);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/**
 * PATCH /api/v1/reviews/:id/appeal/resolve
 * Resolve a pending appeal.  Admin-only.
 */
export async function resolveAppealHandler(req: AuthRequest, res: Response): Promise<void> {
  const moderatorId = req.userId;
  if (!moderatorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const { approved } = req.body;
  if (typeof approved !== 'boolean') {
    res.status(400).json({ error: 'approved (boolean) is required' });
    return;
  }
  const result = await resolveAppeal(req.params.id, moderatorId, approved);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function moderateReviewHandler(req: AuthRequest, res: Response): Promise<void> {
  const { approve } = req.body;
  if (typeof approve !== 'boolean') {
    res.status(400).json({ error: 'approve (boolean) is required' });
    return;
  }
  const result = await moderateReview(req.params.id, approve, req.userId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function listFlaggedReviews(_req: Request, res: Response): Promise<void> {
  const result = await getFlaggedReviews();
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function listPendingReviews(_req: Request, res: Response): Promise<void> {
  const result = await getPendingReviews();
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/**
 * GET /api/v1/reviews/moderation/queue
 * List reviews in the moderation queue (reported, under_review, appealed, action_taken).
 */
export async function listModerationQueue(_req: Request, res: Response): Promise<void> {
  const result = await getModerationQueue();
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/**
 * GET /api/v1/reviews/moderation/appeals
 * List reviews with pending appeals.
 */
export async function listPendingAppeals(_req: Request, res: Response): Promise<void> {
  const result = await getPendingAppeals();
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function approveReviewHandler(req: AuthRequest, res: Response): Promise<void> {
  const result = await approveReview(req.params.id, req.userId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

export async function rejectReviewHandler(req: AuthRequest, res: Response): Promise<void> {
  const { reason, policyVersion, policyCode, explanation } = req.body;
  if (!reason || typeof reason !== 'string') {
    res.status(400).json({ error: 'reason (string) is required' });
    return;
  }
  const result = await rejectReview(req.params.id, reason, req.userId, policyVersion, policyCode, explanation);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

// ─── Review sync / repair queue ──────────────────────────────────────────────

/**
 * GET /api/v1/reviews/sync/repair-queue
 * List repair queue tasks.  Admin-only.
 */
export async function getRepairQueueHandler(req: AuthRequest, res: Response): Promise<void> {
  const statusParam = typeof req.query.status === 'string' ? req.query.status : undefined;
  const result = await getReviewRepairQueue(
    statusParam as 'open' | 'in_progress' | 'resolved' | 'wont_fix' | undefined,
  );
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/**
 * POST /api/v1/reviews/sync/reconcile
 * Trigger reconciliation of all reviews needing attention.  Admin-only.
 */
export async function reconcileReviewsHandler(_req: AuthRequest, res: Response): Promise<void> {
  const result = await reconcileAllReviews();
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/**
 * GET /api/v1/reviews/sync/rating-status
 * Read the current rating reconciliation status/checkpoint.  Admin-only.
 */
export async function getRatingReconciliationStatusHandler(_req: AuthRequest, res: Response): Promise<void> {
  const result = await getRatingReconciliationStatus();
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }
  res.json(result.data);
}

/**
 * POST /api/v1/reviews/sync/repair/:id/resolve
 * Resolve a repair queue task.  Admin-only.
 */
export async function resolveRepairTaskHandler(req: AuthRequest, res: Response): Promise<void> {
  const moderatorId = req.userId;
  if (!moderatorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const { resolutionNote, wontFix } = req.body;
  if (!resolutionNote || typeof resolutionNote !== 'string' || !resolutionNote.trim()) {
    res.status(400).json({ error: 'resolutionNote is required' });
    return;
  }
  const result = await resolveRepairTask(req.params.id, moderatorId, resolutionNote, wontFix);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result.data);
}
