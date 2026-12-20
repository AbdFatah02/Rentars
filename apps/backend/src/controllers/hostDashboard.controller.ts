import type { Response } from 'express';
import type { AuthRequest } from '@/middleware/auth.middleware.js';
import {
  getHostDashboardSummary,
  getHostProperties,
  updatePropertyStatus,
} from '@/services/hostDashboard.service.js';
import { parseDateRange } from '@/services/analytics/date-range.service.js';

/** Currencies the ledger and host metrics support. Amounts are never converted implicitly. */
const METRIC_CURRENCIES = ['USDC'] as const;

/**
 * Parses the shared metric window query (`from`, `to`, `timezone`, `currency`)
 * used by host analytics endpoints. Returns either the period and currency, or
 * an error message for a 422 response.
 */
function resolveMetricWindow(query: Record<string, unknown>):
  | { ok: true; period: { from: string; to: string; timezone: string }; currency: string }
  | { ok: false; error: string } {
  const range = parseDateRange({ from: query.from, to: query.to, timezone: query.timezone });
  if (!range.success) {
    return { ok: false, error: range.error };
  }

  const requested = query.currency === undefined ? 'USDC' : String(query.currency);
  if (!(METRIC_CURRENCIES as readonly string[]).includes(requested)) {
    return { ok: false, error: `currency must be one of: ${METRIC_CURRENCIES.join(', ')}` };
  }

  return {
    ok: true,
    period: { from: range.data.meta.from, to: range.data.meta.to, timezone: range.data.meta.timezone },
    currency: requested,
  };
}

/**
 * GET /api/v1/host/dashboard
 *
 * Returns a summary of the authenticated host's properties, bookings,
 * upcoming reservations, and revenue metrics.
 */
export async function getHostDashboard(req: AuthRequest, res: Response): Promise<void> {
  const hostId = req.userId;
  if (!hostId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const window = resolveMetricWindow(req.query as Record<string, unknown>);
  if (!window.ok) {
    res.status(422).json({ error: window.error });
    return;
  }

  const result = await getHostDashboardSummary(hostId, window.period, window.currency);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * GET /api/v1/host/properties
 *
 * Returns the authenticated host's properties with booking counts and ratings.
 * Supports pagination via ?page=&limit= query params.
 */
export async function listHostProperties(req: AuthRequest, res: Response): Promise<void> {
  const hostId = req.userId;
  if (!hostId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const window = resolveMetricWindow(req.query as Record<string, unknown>);
  if (!window.ok) {
    res.status(422).json({ error: window.error });
    return;
  }

  const page = req.query.page ? Number(req.query.page) : 1;
  const limit = req.query.limit ? Number(req.query.limit) : 20;
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const search = typeof req.query.q === 'string' ? req.query.q : '';

  if (Number.isNaN(page) || page < 1) {
    res.status(422).json({ error: 'page must be a positive integer' });
    return;
  }
  if (Number.isNaN(limit) || limit < 1 || limit > 100) {
    res.status(422).json({ error: 'limit must be between 1 and 100' });
    return;
  }

  const result = await getHostProperties(hostId, page, limit, status, search);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * PATCH /api/v1/host/properties/:id/status
 *
 * Updates the status (draft / published / unpublished) of a property.
 * Only the authenticated owner may change their property status.
 */
export async function patchPropertyStatus(req: AuthRequest, res: Response): Promise<void> {
  const hostId = req.userId;
  if (!hostId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const propertyId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const { status } = req.body as { status?: string };

  if (!status || !['draft', 'published', 'unpublished'].includes(status)) {
    res.status(422).json({
      error: "status must be one of: 'draft', 'published', 'unpublished'",
    });
    return;
  }

  const result = await updatePropertyStatus(
    propertyId,
    hostId,
    status as 'draft' | 'published' | 'unpublished',
  );

  if (!result.success) {
    const isForbidden = result.error?.includes('Forbidden');
    res.status(isForbidden ? 403 : 400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}
