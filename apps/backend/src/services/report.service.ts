/**
 * Report service — abuse reports against listings (properties) and reviews.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { supabase } from '../config/supabase.js';
import { createNotification, shouldSendInApp } from './notification.service.js';
import type { ServiceResponse } from './index.js';

export type ReportTargetType = 'property' | 'review' | 'message';
export type ReportStatus = 'pending' | 'resolved' | 'dismissed' | 'escalated';
export type ReportSeverity = 'low' | 'medium' | 'high' | 'critical';
export type AppealStatus = 'none' | 'pending' | 'approved' | 'denied';
export const REPORT_REASONS = [
  'spam',
  'fraud',
  'inappropriate',
  'misleading',
  'harassment',
  'discrimination',
  'unsafe_property',
  'privacy',
  'retaliatory',
  'other',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export interface Report {
  id: string;
  target_type: ReportTargetType;
  target_id: string;
  reporter_id: string;
  reason: ReportReason;
  details: string | null;
  status: ReportStatus;
  resolved_by: string | null;
  resolution_note: string | null;
  resolved_at: string | null;
  assigned_to: string | null;
  evidence?: unknown[];
  appeal_status?: AppealStatus;
  appeal_reason?: string | null;
  severity?: ReportSeverity;
  hide_property?: boolean;
  host_notified?: boolean;
  notify_host?: boolean;
  created_at: string;
  updated_at: string;
}

const UNIQUE_VIOLATION = '23505';

/** Maximum length of an appeal reason, in characters. */
const MAX_APPEAL_REASON_LENGTH = 2_000;

/** Maximum length of a resolution note, in characters. */
const MAX_RESOLUTION_NOTE_LENGTH = 2_000;

/** Maximum length of report details, in characters. */
const MAX_REPORT_DETAILS_LENGTH = 4_000;

/**
 * Deduplication window (in milliseconds) per reporter + target. A repeat
 * submission inside this window is rejected as a conflict instead of creating
 * a new row.
 */
export const REPORT_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Default and maximum page sizes for the moderator queue. */
const QUEUE_DEFAULT_PAGE_SIZE = 20;
const QUEUE_MAX_PAGE_SIZE = 100;

/**
 * Explicit status workflow. Each status lists the statuses it may transition to.
 * Terminal states (resolved, dismissed) cannot be re-opened.
 */
export const REPORT_STATUS_TRANSITIONS: Record<ReportStatus, readonly ReportStatus[]> = {
  pending: ['escalated', 'resolved', 'dismissed'],
  escalated: ['resolved', 'dismissed'],
  resolved: [],
  dismissed: [],
};

/** True when a report may move from `from` to `to` under the workflow. */
export function canTransitionReportStatus(from: ReportStatus, to: ReportStatus): boolean {
  return (REPORT_STATUS_TRANSITIONS[from] ?? []).includes(to);
}

/**
 * Reporter-facing feedback policy. Reporters are told only that their report
 * was received and, once closed, that it was actioned or closed — never any
 * identifying details about the reported party or the moderator.
 */
export const REPORTER_FEEDBACK_POLICY = {
  onSubmission: 'received',
  onResolved: 'actioned',
  onDismissed: 'closed',
} as const;

/** A report row as shown to a moderator, including identifying details. */
export interface ModeratorReport extends Report {
  reporter_id: string;
}

/** A report row as shown to a reporter — identifying details stripped. */
export type ReporterReport = Omit<Report, 'reporter_id' | 'resolved_by' | 'assigned_to' | 'resolution_note'>;

/** Filters and pagination for the moderator queue. */
export interface ReportQueueFilters {
  status?: ReportStatus;
  targetType?: ReportTargetType;
  severity?: ReportSeverity;
  assignedTo?: string;
  reason?: ReportReason;
  page?: number;
  pageSize?: number;
}

/** A page of the moderator queue. */
export interface ReportQueuePage {
  items: ModeratorReport[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

/** Strip identifying details from a report before returning it to a reporter. */
export function toReporterReport(report: Report): ReporterReport {
  const { reporter_id: _reporterId, resolved_by: _resolvedBy, assigned_to: _assignedTo, resolution_note: _note, ...rest } = report;
  return rest;
}

// ---------------------------------------------------------------------------
// Moderation evidence retention
// ---------------------------------------------------------------------------

/**
 * Approved retention policy for moderation evidence. Evidence is retained for
 * 180 days after the report is closed (or after creation while still open),
 * unless a legal hold is active.
 */
export const EVIDENCE_RETENTION_DAYS = 180;
const EVIDENCE_RETENTION_MS = EVIDENCE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** Evidence kinds that may be referenced. Full content is never copied. */
export const EVIDENCE_TYPES = ['image', 'screenshot', 'link', 'message_ref', 'audit_ref'] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

/**
 * A scoped evidence reference. Only a pointer to the source record plus minimal
 * metadata is stored; the underlying content stays in its owning table so it is
 * subject to that table's own access and deletion rules.
 */
export interface EvidenceReference {
  id: string;
  type: EvidenceType;
  /** Scoped pointer, e.g. `message:<id>` or `review:<id>`. Never raw content. */
  ref: string;
  description?: string;
  added_by: string;
  added_at: string;
  /** ISO timestamp after which the reference is no longer accessible. */
  expires_at: string;
  /** Set when a legal hold suspends expiry for this reference. */
  legal_hold?: boolean;
  legal_hold_reason?: string | null;
}

/** Result of a retention cleanup pass. */
export interface EvidenceCleanupResult {
  scanned: number;
  expired: number;
  retainedByLegalHold: number;
  purged: number;
  purgedRefs: string[];
}

function evidenceExpiryFrom(now: Date = new Date()): string {
  return new Date(now.getTime() + EVIDENCE_RETENTION_MS).toISOString();
}

function isEvidenceExpired(ref: EvidenceReference, now: number = Date.now()): boolean {
  if (ref.legal_hold) return false;
  const expiry = Date.parse(ref.expires_at);
  return Number.isFinite(expiry) && expiry <= now;
}

/** Normalize legacy evidence entries (which may hold raw URLs) into references. */
function normalizeEvidence(raw: unknown): EvidenceReference[] {
  if (!Array.isArray(raw)) return [];
  const out: EvidenceReference[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const type = EVIDENCE_TYPES.includes(entry.type as EvidenceType)
      ? (entry.type as EvidenceType)
      : 'link';
    const ref =
      typeof entry.ref === 'string'
        ? entry.ref
        : typeof entry.url === 'string'
          ? `url:${entry.url}`
          : null;
    if (!ref) continue;
    out.push({
      id: typeof entry.id === 'string' ? entry.id : randomBytes(8).toString('hex'),
      type,
      ref,
      description: typeof entry.description === 'string' ? entry.description : undefined,
      added_by: typeof entry.added_by === 'string' ? entry.added_by : 'system',
      added_at: typeof entry.added_at === 'string' ? entry.added_at : new Date().toISOString(),
      expires_at:
        typeof entry.expires_at === 'string' ? entry.expires_at : evidenceExpiryFrom(),
      legal_hold: entry.legal_hold === true,
      legal_hold_reason:
        typeof entry.legal_hold_reason === 'string' ? entry.legal_hold_reason : null,
    });
  }
  return out;
}

/**
 * Moderators may only view evidence for reports assigned to them. Admins may
 * view any report's evidence.
 */
async function canViewEvidence(
  report: Report,
  viewerId: string,
): Promise<ServiceResponse<true>> {
  if (!viewerId) {
    return { success: false, error: 'Viewer is required', statusCode: 401 };
  }
  if (report.assigned_to === viewerId) return { success: true, data: true };

  const { data } = await supabase
    .from('users')
    .select('role')
    .eq('id', viewerId)
    .maybeSingle();
  if ((data as { role?: string } | null)?.role === 'admin') {
    return { success: true, data: true };
  }
  return {
    success: false,
    error: 'You are not assigned to this report',
    statusCode: 403,
  };
}

/** True when an active legal hold exists for the given report or account. */
async function hasActiveLegalHold(
  reportId: string,
  accountId?: string | null,
): Promise<boolean> {
  let query = supabase
    .from('legal_holds')
    .select('id')
    .eq('report_id', reportId)
    .eq('active', true)
    .limit(1);
  const { data, error } = await query;
  if (!error && Array.isArray(data) && data.length > 0) return true;

  if (!accountId) return false;
  const { data: accountHolds, error: accountError } = await supabase
    .from('legal_holds')
    .select('id')
    .eq('account_id', accountId)
    .eq('active', true)
    .limit(1);
  return !accountError && Array.isArray(accountHolds) && accountHolds.length > 0;
}

// ---------------------------------------------------------------------------
// Report / analytics exports
// ---------------------------------------------------------------------------

/** Roles that may request an export. */
export type ExportRole = 'host' | 'admin';

/** Datasets that can be exported. */
export type ExportDataset = 'reports' | 'analytics';

/** A single row of an export, restricted to the projected fields. */
export type ExportRow = Record<string, string | number | boolean | null>;

/** A generated export, ready to be streamed to the requester. */
export interface ExportResult {
  dataset: ExportDataset;
  role: ExportRole;
  fields: readonly string[];
  rows: ExportRow[];
  rowCount: number;
  generatedAt: string;
}

/** A short-lived, ownership-bound download reference. */
export interface ExportDownload {
  token: string;
  expiresAt: string;
  dataset: ExportDataset;
  role: ExportRole;
  accountId: string;
}

/** Lifetime of a download reference, in milliseconds. */
const EXPORT_LINK_TTL_MS = 5 * 60 * 1000;

/** Maximum number of rows materialized per export (bounded memory). */
const EXPORT_MAX_ROWS = 5_000;

/** Page size used when streaming rows out of the database. */
const EXPORT_PAGE_SIZE = 500;

/**
 * Explicit per-role, per-dataset field allowlists. Anything not listed here is
 * never included in an export, regardless of what the underlying table holds.
 */
export const EXPORT_FIELDS: Record<ExportDataset, Record<ExportRole, readonly string[]>> = {
  reports: {
    host: ['id', 'target_type', 'reason', 'status', 'created_at'],
    admin: [
      'id',
      'target_type',
      'target_id',
      'reason',
      'status',
      'severity',
      'assigned_to',
      'created_at',
      'resolved_at',
    ],
  },
  analytics: {
    host: ['listing_id', 'views', 'bookings', 'revenue_total', 'period_start', 'period_end'],
    admin: [
      'listing_id',
      'owner_id',
      'views',
      'bookings',
      'revenue_total',
      'period_start',
      'period_end',
    ],
  },
};

/** Source table backing each export dataset. */
const EXPORT_SOURCES: Record<ExportDataset, string> = {
  reports: 'reports',
  analytics: 'listing_analytics',
};

function exportSigningSecret(): string {
  return process.env.EXPORT_SIGNING_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'dev-export-secret';
}

function signExportPayload(payload: string): string {
  return createHmac('sha256', exportSigningSecret()).update(payload).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Keep only the allowlisted fields for the requesting role. */
function projectRow(row: Record<string, unknown>, fields: readonly string[]): ExportRow {
  const projected: ExportRow = {};
  for (const field of fields) {
    const value = row[field];
    projected[field] =
      value === undefined || value === null
        ? null
        : typeof value === 'object'
          ? JSON.stringify(value)
          : (value as string | number | boolean);
  }
  return projected;
}

/**
 * Create an export for the given role and account. Only documented fields for
 * that role are included, rows are paged out of the database so memory stays
 * bounded, and the action is audited without any row contents.
 */
export async function createExport(
  role: ExportRole,
  accountId: string,
  dataset: ExportDataset,
): Promise<ServiceResponse<ExportResult>> {
  if (!accountId) {
    return { success: false, error: 'Account is required', statusCode: 401 };
  }
  if (role !== 'host' && role !== 'admin') {
    return { success: false, error: 'Unsupported export role', statusCode: 403 };
  }
  if (!(dataset in EXPORT_FIELDS)) {
    return { success: false, error: 'Unsupported export dataset', statusCode: 400 };
  }

  const fields = EXPORT_FIELDS[dataset][role];
  const source = EXPORT_SOURCES[dataset];
  const rows: ExportRow[] = [];

  for (let offset = 0; offset < EXPORT_MAX_ROWS; offset += EXPORT_PAGE_SIZE) {
    const limit = Math.min(EXPORT_PAGE_SIZE, EXPORT_MAX_ROWS - offset);
    let query = supabase.from(source).select(fields.join(', '));

    // Hosts only ever see their own data.
    if (role === 'host') {
      query = query.eq(dataset === 'reports' ? 'reporter_id' : 'owner_id', accountId);
    }

    const { data, error } = await query.range(offset, offset + limit - 1);
    if (error) return { success: false, error: error.message };

    const page = (data ?? []) as unknown as Record<string, unknown>[];
    for (const row of page) rows.push(projectRow(row, fields));
    if (page.length < limit) break;
  }

  const result: ExportResult = {
    dataset,
    role,
    fields,
    rows,
    rowCount: rows.length,
    generatedAt: new Date().toISOString(),
  };

  const { record } = await import('./auditLog.service.js');
  await record(accountId, 'export.generated', 'export', `${dataset}:${role}`, {
    dataset,
    role,
    rowCount: rows.length,
    fields: [...fields],
  });

  return { success: true, data: result };
}

/**
 * Issue a short-lived, ownership-bound download reference for an export.
 * The token encodes the dataset, role, account, and expiry, and is signed so
 * it cannot be forged or extended.
 */
export function createExportDownload(
  role: ExportRole,
  accountId: string,
  dataset: ExportDataset,
): ExportDownload {
  const expiresAt = new Date(Date.now() + EXPORT_LINK_TTL_MS).toISOString();
  const nonce = randomBytes(8).toString('hex');
  const payload = Buffer.from(
    JSON.stringify({ dataset, role, accountId, expiresAt, nonce }),
  ).toString('base64url');
  const token = `${payload}.${signExportPayload(payload)}`;
  return { token, expiresAt, dataset, role, accountId };
}

/**
 * Validate a download reference: signature, expiry, and ownership. A host can
 * only redeem a link issued to their own account, and expired links stop working.
 */
export function getExportDownload(
  token: string,
  requesterId: string,
  requesterRole: ExportRole,
): ServiceResponse<ExportDownload> {
  if (!token || typeof token !== 'string') {
    return { success: false, error: 'Download token is required', statusCode: 400 };
  }

  const [payload, signature] = token.split('.');
  if (!payload || !signature || !safeEqual(signature, signExportPayload(payload))) {
    return { success: false, error: 'Invalid download token', statusCode: 403 };
  }

  let parsed: ExportDownload;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as ExportDownload;
  } catch {
    return { success: false, error: 'Invalid download token', statusCode: 403 };
  }

  if (Date.parse(parsed.expiresAt) <= Date.now()) {
    return { success: false, error: 'Download link has expired', statusCode: 410 };
  }

  if (parsed.accountId !== requesterId) {
    return { success: false, error: 'This download belongs to another account', statusCode: 403 };
  }
  if (requesterRole !== 'admin' && parsed.role !== requesterRole) {
    return { success: false, error: 'This download is not available for your role', statusCode: 403 };
  }

  return { success: true, data: parsed };
}

/**
 * Confirm a report target exists and is still live. For listings, also return the
 * owner so callers can enforce self-report rules and route host notices.
 *
 * Private or removed records are reported with the same generic 404 as missing
 * ones so a reporter cannot probe for the existence of private records.
 */
async function loadReportTarget(
  targetType: ReportTargetType,
  targetId: string,
): Promise<ServiceResponse<{ ownerId: string | null }>> {
  if (!targetId || typeof targetId !== 'string') {
    return { success: false, error: 'Reported item not found', statusCode: 404 };
  }

  if (targetType === 'property') {
    const { data, error } = await supabase
      .from('properties')
      .select('owner_id, deleted_at, moderation_state')
      .eq('id', targetId)
      .maybeSingle();

    const row = data as { owner_id: string; deleted_at: string | null; moderation_state?: string | null } | null;
    if (error || !row || row.deleted_at || row.moderation_state === 'hidden') {
      return { success: false, error: 'Reported item not found', statusCode: 404 };
    }
    return { success: true, data: { ownerId: row.owner_id } };
  }

  if (targetType === 'message') {
    const { data, error } = await supabase
      .from('messages')
      .select('id, sender_id, deleted_at')
      .eq('id', targetId)
      .maybeSingle();

    if (error || !data || (data as { deleted_at: string | null }).deleted_at) {
      return { success: false, error: 'Reported message not found', statusCode: 404 };
    }
    return { success: true, data: { ownerId: (data as { sender_id: string }).sender_id } };
  }

  const { data, error } = await supabase
    .from('reviews')
    .select('id')
    .eq('id', targetId)
    .maybeSingle();

  if (error || !data) {
    return { success: false, error: 'Reported item not found', statusCode: 404 };
  }
  return { success: true, data: { ownerId: null } };
}

/**
 * True when the reporter already has a report for this target inside the
 * deduplication window. Used to enforce the cooldown before inserting.
 */
async function hasRecentReport(
  reporterId: string,
  targetType: ReportTargetType,
  targetId: string,
): Promise<ServiceResponse<boolean>> {
  const since = new Date(Date.now() - REPORT_DEDUP_WINDOW_MS).toISOString();
  const { data, error } = await supabase
    .from('reports')
    .select('id')
    .eq('reporter_id', reporterId)
    .eq('target_type', targetType)
    .eq('target_id', targetId)
    .gte('created_at', since)
    .limit(1);

  // Fail closed: if the cooldown lookup itself fails we cannot prove the
  // reporter is not a duplicate, so the submission must not be persisted.
  if (error) return { success: false, error: error.message, statusCode: 503 };
  return { success: true, data: Array.isArray(data) && data.length > 0 };
}

/**
 * Set a listing's moderation visibility. This never touches `deleted_at`, so a
 * host's own removal is not reversed by a moderation decision.
 */
async function setListingModerationState(
  propertyId: string,
  state: 'visible' | 'hidden',
): Promise<ServiceResponse<null>> {
  const { error } = await supabase
    .from('properties')
    .update({ moderation_state: state, moderation_updated_at: new Date().toISOString() })
    .eq('id', propertyId);

  if (error) return { success: false, error: error.message };
  return { success: true, data: null };
}

/**
 * True when another report still has an active hide on this listing. A listing
 * stays hidden until every hide decision has been lifted.
 */
async function hasOtherActiveHide(propertyId: string, exceptReportId: string): Promise<boolean> {
  const { data } = await supabase
    .from('reports')
    .select('id')
    .eq('target_type', 'property')
    .eq('target_id', propertyId)
    .eq('hide_property', true)
    .neq('id', exceptReportId)
    .limit(1);

  return Array.isArray(data) && data.length > 0;
}

/**
 * Submit an abuse report for a property listing or review.
 * Duplicate reports (same reporter + target) are rejected as a conflict.
 */
export async function submitReport(
  reporterId: string,
  targetType: ReportTargetType,
  targetId: string,
  reason: ReportReason,
  details?: string,
): Promise<ServiceResponse<Report>> {
  if (!reporterId) {
    return { success: false, error: 'Reporter is required', statusCode: 401 };
  }
  if (!['property', 'review'].includes(targetType)) {
    return { success: false, error: 'target_type must be "property" or "review"', statusCode: 400 };
  }
  if (!REPORT_REASONS.includes(reason)) {
    return { success: false, error: `reason must be one of: ${REPORT_REASONS.join(', ')}`, statusCode: 400 };
  }
  if (details && details.length > MAX_REPORT_DETAILS_LENGTH) {
    return {
      success: false,
      error: `details must be at most ${MAX_REPORT_DETAILS_LENGTH} characters`,
      statusCode: 400,
    };
  }

  // Validate the target exists and that the reporter is not reporting their own listing.
  const target = await loadReportTarget(targetType, targetId);
  if (!target.success) {
    return { success: false, error: target.error, statusCode: target.statusCode };
  }
  if (targetType === 'property' && target.data?.ownerId === reporterId) {
    return { success: false, error: 'You cannot report your own listing', statusCode: 422 };
  }
  if (targetType === 'message' && target.data?.ownerId === reporterId) {
    return { success: false, error: 'You cannot report your own message', statusCode: 422 };
  }

  // Deduplication / cooldown: one report per reporter + target per window.
  const recent = await hasRecentReport(reporterId, targetType, targetId);
  if (!recent.success) {
    return { success: false, error: 'Could not verify report cooldown; please retry', statusCode: 503 };
  }
  if (recent.data) {
    return {
      success: false,
      error: 'You have already reported this item recently',
      conflict: true,
      statusCode: 409,
    };
  }

  const { data, error } = await supabase
    .from('reports')
    .insert({
      target_type: targetType,
      target_id: targetId,
      reporter_id: reporterId,
      reason,
      details: details || null,
      status: 'pending',
    })
    .select()
    .single();

  if (error) {
    if (error.code === UNIQUE_VIOLATION) {
      return {
        success: false,
        error: 'You have already reported this item recently',
        conflict: true,
        statusCode: 409,
      };
    }
    return { success: false, error: error.message };
  }

  const report = data as Report;
  await notifyModerators(report);

  // Reporter feedback: acknowledge receipt only, never identifying details.
  try {
    await createNotification(reporterId, 'report_received', {
      reportId: report.id,
      status: REPORTER_FEEDBACK_POLICY.onSubmission,
    });
  } catch (err) {
    console.error('[submitReport] Failed to notify reporter:', err);
  }

  return { success: true, data: report };
}

/**
 * List reports, optionally filtered by status and/or target type.
 * Moderator-only. Returns identifying details (reporter_id) and is therefore
 * only safe to call from authorized moderator routes.
 */
export async function listReports(filters?: {
  status?: ReportStatus;
  targetType?: ReportTargetType;
}): Promise<ServiceResponse<Report[]>> {
  let query = supabase.from('reports').select('*');

  if (filters?.status) {
    query = query.eq('status', filters.status);
  }
  if (filters?.targetType) {
    query = query.eq('target_type', filters.targetType);
  }

  const { data, error } = await query.order('created_at', { ascending: false });

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as Report[] };
}

/**
 * Paginated, filterable moderator queue. Moderator-only; includes identifying
 * details because it is intended for authorized moderators.
 */
export async function getReportQueue(
  filters?: ReportQueueFilters,
): Promise<ServiceResponse<ReportQueuePage>> {
  const page = Math.max(1, Math.floor(filters?.page ?? 1));
  const requestedSize = Math.floor(filters?.pageSize ?? QUEUE_DEFAULT_PAGE_SIZE);
  const pageSize = Math.min(QUEUE_MAX_PAGE_SIZE, Math.max(1, requestedSize));

  let query = supabase.from('reports').select('*', { count: 'exact' });

  if (filters?.status) query = query.eq('status', filters.status);
  if (filters?.targetType) query = query.eq('target_type', filters.targetType);
  if (filters?.severity) query = query.eq('severity', filters.severity);
  if (filters?.assignedTo) query = query.eq('assigned_to', filters.assignedTo);
  if (filters?.reason) query = query.eq('reason', filters.reason);

  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  const { data, error, count } = await query
    .order('created_at', { ascending: false })
    .range(from, to);

  if (error) return { success: false, error: error.message };

  const total = count ?? 0;
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

  return {
    success: true,
    data: {
      items: (data ?? []) as ModeratorReport[],
      page,
      pageSize,
      total,
      totalPages,
      hasMore: page < totalPages,
    },
  };
}

/**
 * Resolve or dismiss a report. Moderator-only.
 *
 * Enforces the explicit status workflow, requires a resolution note for
 * auditing, records the decision in the audit log, and sends the reporter a
 * policy-compliant outcome notification without identifying details.
 */
export async function resolveReport(
  reportId: string,
  resolverId: string,
  status: Extract<ReportStatus, 'resolved' | 'dismissed'>,
  resolutionNote?: string,
): Promise<ServiceResponse<Report>> {
  if (status !== 'resolved' && status !== 'dismissed') {
    return { success: false, error: 'status must be "resolved" or "dismissed"', statusCode: 400 };
  }

  const note = (resolutionNote ?? '').trim();
  if (note.length === 0) {
    return { success: false, error: 'A resolution note is required', statusCode: 400 };
  }
  if (note.length > MAX_RESOLUTION_NOTE_LENGTH) {
    return {
      success: false,
      error: `resolutionNote must be at most ${MAX_RESOLUTION_NOTE_LENGTH} characters`,
      statusCode: 400,
    };
  }

  const loaded = await loadReport(reportId);
  if (!loaded.success || !loaded.data) return loaded;
  const report = loaded.data;

  if (!canTransitionReportStatus(report.status, status)) {
    return {
      success: false,
      error: `Cannot move a report from "${report.status}" to "${status}"`,
      statusCode: 409,
    };
  }

  // Compare-and-set on the observed status so concurrent decisions cannot both land.
  const { data, error } = await supabase
    .from('reports')
    .update({
      status,
      resolved_by: resolverId,
      resolution_note: note,
      resolved_at: new Date().toISOString(),
    })
    .eq('id', reportId)
    .eq('status', report.status)
    .select()
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!data) {
    return { success: false, error: 'Report status changed; please retry', statusCode: 409 };
  }

  const { record } = await import('./auditLog.service.js');
  await record(resolverId, `report.${status}`, 'report', reportId, {
    fromStatus: report.status,
    toStatus: status,
    resolutionNote: note,
  });

  // Reporter feedback follows policy: outcome only, no identifying details.
  try {
    await createNotification(report.reporter_id, 'report_outcome', {
      reportId,
      outcome: status === 'resolved' ? REPORTER_FEEDBACK_POLICY.onResolved : REPORTER_FEEDBACK_POLICY.onDismissed,
    });
  } catch (err) {
    console.error('[resolveReport] Failed to notify reporter:', err);
  }

  return { success: true, data: data as Report };
}

/**
 * Fan out an in-app notification to every admin user when a new report comes in.
 * One recipient's failure never aborts notifying the rest.
 */
async function notifyModerators(report: Report): Promise<void> {
  const { data: admins, error } = await supabase.from('users').select('id').eq('role', 'admin');
  if (error || !admins) return;

  for (const admin of admins as Array<{ id: string }>) {
    try {
      const send = await shouldSendInApp(admin.id, 'report_created');
      if (!send) continue;
      await createNotification(admin.id, 'report_created', {
        reportId: report.id,
        targetType: report.target_type,
        targetId: report.target_id,
        reason: report.reason,
      });
    } catch (err) {
      console.error(`[notifyModerators] Failed to notify admin ${admin.id}:`, err);
    }
  }
}

/**
 * Assign a report to a moderator for handling.
 */
export async function assignReport(
  reportId: string,
  moderatorId: string,
): Promise<ServiceResponse<Report>> {
  const { data, error } = await supabase
    .from('reports')
    .update({ assigned_to: moderatorId })
    .eq('id', reportId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: false, error: 'Report not found' };

  return { success: true, data: data as Report };
}

/**
 * Set report severity (for triage prioritization).
 */
export async function setSeverity(
  reportId: string,
  severity: ReportSeverity,
): Promise<ServiceResponse<Report>> {
  if (!['low', 'medium', 'high', 'critical'].includes(severity)) {
    return { success: false, error: 'Invalid severity level' };
  }

  const { data, error } = await supabase
    .from('reports')
    .update({ severity })
    .eq('id', reportId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };
  return { success: true, data: data as Report };
}

/**
 * Add a scoped evidence reference to a report. Only a pointer to the source
 * record is stored — never a copy of the message or personal data — and the
 * reference carries an explicit retention expiry.
 */
export async function addEvidence(
  reportId: string,
  evidence: { type: EvidenceType; ref: string; description?: string },
  actorId?: string,
): Promise<ServiceResponse<Report>> {
  if (!EVIDENCE_TYPES.includes(evidence?.type)) {
    return {
      success: false,
      error: `type must be one of: ${EVIDENCE_TYPES.join(', ')}`,
      statusCode: 400,
    };
  }
  if (!evidence.ref || typeof evidence.ref !== 'string') {
    return { success: false, error: 'ref is required', statusCode: 400 };
  }

  const { data: report } = await supabase
    .from('reports')
    .select('evidence')
    .eq('id', reportId)
    .single();

  if (!report) {
    return { success: false, error: 'Report not found', statusCode: 404 };
  }

  const currentEvidence = normalizeEvidence(report.evidence);
  const reference: EvidenceReference = {
    id: randomBytes(8).toString('hex'),
    type: evidence.type,
    ref: evidence.ref,
    description: evidence.description,
    added_by: actorId ?? 'system',
    added_at: new Date().toISOString(),
    expires_at: evidenceExpiryFrom(),
    legal_hold: false,
    legal_hold_reason: null,
  };
  const updatedEvidence = [...currentEvidence, reference];

  const { data, error } = await supabase
    .from('reports')
    .update({ evidence: updatedEvidence })
    .eq('id', reportId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  const { record } = await import('./auditLog.service.js');
  await record(actorId ?? 'system', 'evidence.added', 'report', reportId, {
    evidenceId: reference.id,
    type: reference.type,
    expiresAt: reference.expires_at,
  });

  return { success: true, data: data as Report };
}

/**
 * Retrieve a report's evidence for a moderator. Enforces assignment-based
 * authorization, hides expired references, and audits every access.
 */
export async function getReportEvidence(
  reportId: string,
  viewerId: string,
): Promise<ServiceResponse<EvidenceReference[]>> {
  const loaded = await loadReport(reportId);
  if (!loaded.success || !loaded.data) return loaded;
  const report = loaded.data;

  const allowed = await canViewEvidence(report, viewerId);
  if (!allowed.success) {
    return { success: false, error: allowed.error, statusCode: allowed.statusCode };
  }

  const now = Date.now();
  const all = normalizeEvidence(report.evidence);
  const visible = all.filter((ref) => !isEvidenceExpired(ref, now));

  const { record } = await import('./auditLog.service.js');
  await record(viewerId, 'evidence.viewed', 'report', reportId, {
    visibleCount: visible.length,
    expiredCount: all.length - visible.length,
  });

  return { success: true, data: visible };
}

/**
 * Place or lift a legal hold on a report's evidence. While held, evidence is
 * exempt from retention cleanup and from account-deletion purges.
 */
export async function setEvidenceLegalHold(
  reportId: string,
  actorId: string,
  hold: boolean,
  reason?: string,
): Promise<ServiceResponse<Report>> {
  const loaded = await loadReport(reportId);
  if (!loaded.success || !loaded.data) return loaded;
  const report = loaded.data;

  const updated = normalizeEvidence(report.evidence).map((ref) => ({
    ...ref,
    legal_hold: hold,
    legal_hold_reason: hold ? reason ?? null : null,
  }));

  const { data, error } = await supabase
    .from('reports')
    .update({ evidence: updated })
    .eq('id', reportId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  const { record } = await import('./auditLog.service.js');
  await record(actorId, hold ? 'evidence.legal_hold_applied' : 'evidence.legal_hold_lifted', 'report', reportId, {
    reason: reason ?? null,
  });

  return { success: true, data: data as Report };
}

/**
 * Purge expired evidence references across reports. References under a legal
 * hold (per-reference or via an active report/account hold) are retained. Every
 * cleanup outcome is audited.
 */
export async function cleanupExpiredEvidence(
  actorId = 'system',
): Promise<ServiceResponse<EvidenceCleanupResult>> {
  const { data, error } = await supabase
    .from('reports')
    .select('id, evidence, reporter_id, assigned_to')
    .not('evidence', 'is', null);

  if (error) return { success: false, error: error.message };

  const now = Date.now();
  const result: EvidenceCleanupResult = {
    scanned: 0,
    expired: 0,
    retainedByLegalHold: 0,
    purged: 0,
    purgedRefs: [],
  };

  const { record } = await import('./auditLog.service.js');

  for (const row of (data ?? []) as Array<{
    id: string;
    evidence: unknown;
    reporter_id?: string | null;
  }>) {
    const refs = normalizeEvidence(row.evidence);
    if (refs.length === 0) continue;
    result.scanned += refs.length;

    const reportHold = await hasActiveLegalHold(row.id, row.reporter_id ?? null);
    const kept: EvidenceReference[] = [];
    let changed = false;

    for (const ref of refs) {
      if (!isEvidenceExpired(ref, now)) {
        kept.push(ref);
        continue;
      }
      result.expired += 1;
      if (ref.legal_hold || reportHold) {
        result.retainedByLegalHold += 1;
        kept.push(ref);
        continue;
      }
      result.purged += 1;
      result.purgedRefs.push(ref.id);
      changed = true;
    }

    if (!changed) continue;

    const { error: updateError } = await supabase
      .from('reports')
      .update({ evidence: kept })
      .eq('id', row.id);
    if (updateError) {
      await record(actorId, 'evidence.cleanup_failed', 'report', row.id, {
        error: updateError.message,
      });
      continue;
    }

    await record(actorId, 'evidence.cleanup', 'report', row.id, {
      purged: refs.length - kept.length,
      retained: kept.length,
    });
  }

  await record(actorId, 'evidence.cleanup_summary', 'report', 'batch', {
    scanned: result.scanned,
    expired: result.expired,
    retainedByLegalHold: result.retainedByLegalHold,
    purged: result.purged,
  });

  return { success: true, data: result };
}

/**
 * Purge a user's evidence references during account deletion. References under
 * an active legal hold are retained and reported so the deletion workflow can
 * record the documented exception.
 */
export async function purgeEvidenceForAccountDeletion(
  accountId: string,
  actorId = 'system',
): Promise<ServiceResponse<{ purged: number; retainedByLegalHold: number }>> {
  const { data, error } = await supabase
    .from('reports')
    .select('id, evidence, reporter_id')
    .not('evidence', 'is', null);

  if (error) return { success: false, error: error.message };

  let purged = 0;
  let retainedByLegalHold = 0;
  const { record } = await import('./auditLog.service.js');

  for (const row of (data ?? []) as Array<{
    id: string;
    evidence: unknown;
    reporter_id?: string | null;
  }>) {
    const refs = normalizeEvidence(row.evidence);
    const matching = refs.filter((ref) => ref.added_by === accountId);
    if (matching.length === 0) continue;

    const reportHold = await hasActiveLegalHold(row.id, accountId);
    const kept: EvidenceReference[] = [];
    let changed = false;

    for (const ref of refs) {
      if (ref.added_by !== accountId) {
        kept.push(ref);
        continue;
      }
      if (ref.legal_hold || reportHold) {
        retainedByLegalHold += 1;
        kept.push(ref);
        continue;
      }
      purged += 1;
      changed = true;
    }

    if (!changed) continue;

    const { error: updateError } = await supabase
      .from('reports')
      .update({ evidence: kept })
      .eq('id', row.id);
    if (updateError) {
      await record(actorId, 'evidence.account_deletion_failed', 'report', row.id, {
        accountId,
        error: updateError.message,
      });
      continue;
    }

    await record(actorId, 'evidence.account_deletion', 'report', row.id, {
      accountId,
      purged: matching.length - kept.filter((r) => r.added_by === accountId).length,
    });
  }

  await record(actorId, 'evidence.account_deletion_summary', 'account', accountId, {
    purged,
    retainedByLegalHold,
  });

  return { success: true, data: { purged, retainedByLegalHold } };
}

/** Fetch a report row, or a 404 result when it does not exist. */
async function loadReport(reportId: string): Promise<ServiceResponse<Report>> {
  const { data, error } = await supabase.from('reports').select('*').eq('id', reportId).maybeSingle();
  if (error || !data) return { success: false, error: 'Report not found', statusCode: 404 };
  return { success: true, data: data as Report };
}

/** Owner of a listing, or null when the listing does not exist. */
async function getListingOwnerId(propertyId: string): Promise<string | null> {
  const { data } = await supabase
    .from('properties')
    .select('owner_id')
    .eq('id', propertyId)
    .maybeSingle();
  return (data as { owner_id: string } | null)?.owner_id ?? null;
}

/**
 * Clear a report's hide decision. The listing becomes visible again only when no
 * other report still hides it, so one lifted hide cannot undo another.
 */
async function clearHide(report: Report, actorId: string, auditAction: string): Promise<ServiceResponse<Report>> {
  const { data, error } = await supabase
    .from('reports')
    .update({ hide_property: false })
    .eq('id', report.id)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  if (report.target_type === 'property' && !(await hasOtherActiveHide(report.target_id, report.id))) {
    const visibility = await setListingModerationState(report.target_id, 'visible');
    if (!visibility.success) return { success: false, error: visibility.error };
  }

  const { record } = await import('./auditLog.service.js');
  await record(actorId, auditAction, 'report', report.id, { listingId: report.target_id });

  return { success: true, data: data as Report };
}

/**
 * Hide a listing from discovery pending review. Records the decision on the
 * report, audits the moderator, and notifies the host without revealing the reporter.
 * Existing bookings are not changed; the listing only stops accepting new ones.
 */
export async function hideProperty(
  reportId: string,
  moderatorId: string,
): Promise<ServiceResponse<Report>> {
  const loaded = await loadReport(reportId);
  if (!loaded.success || !loaded.data) return loaded;
  const report = loaded.data;

  if (report.target_type !== 'property') {
    return { success: false, error: 'Only listings can be hidden', statusCode: 400 };
  }

  const { data, error } = await supabase
    .from('reports')
    .update({ hide_property: true })
    .eq('id', reportId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  const visibility = await setListingModerationState(report.target_id, 'hidden');
  if (!visibility.success) return { success: false, error: visibility.error };

  const { record } = await import('./auditLog.service.js');
  await record(moderatorId, 'listing.hidden', 'report', reportId, { listingId: report.target_id });

  const ownerId = await getListingOwnerId(report.target_id);
  if (ownerId && report.notify_host !== false) {
    await notifyHost(
      reportId,
      ownerId,
      'One of your listings has been hidden from search while it is reviewed. You can submit an appeal.',
    );
  }

  return { success: true, data: data as Report };
}

/**
 * Lift a moderator's hide on a listing. The listing is restored only once no other
 * active hide remains on it.
 */
export async function unhideProperty(
  reportId: string,
  moderatorId: string,
): Promise<ServiceResponse<Report>> {
  const loaded = await loadReport(reportId);
  if (!loaded.success || !loaded.data) return loaded;
  return clearHide(loaded.data, moderatorId, 'listing.unhidden');
}

/**
 * Escalate a pending report to a senior moderator. Records the decision in the audit log.
 */
export async function escalateReport(
  reportId: string,
  moderatorId: string,
  note?: string,
): Promise<ServiceResponse<Report>> {
  const trimmedNote = (note ?? '').trim();
  if (trimmedNote.length > MAX_RESOLUTION_NOTE_LENGTH) {
    return {
      success: false,
      error: `note must be at most ${MAX_RESOLUTION_NOTE_LENGTH} characters`,
      statusCode: 400,
    };
  }

  if (!canTransitionReportStatus('pending', 'escalated')) {
    return { success: false, error: 'Escalation is not allowed from this state', statusCode: 409 };
  }

  const { data, error } = await supabase
    .from('reports')
    .update({ status: 'escalated', resolution_note: trimmedNote || null })
    .eq('id', reportId)
    .eq('status', 'pending')
    .select()
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!data) {
    return { success: false, error: 'Only pending reports can be escalated', statusCode: 409 };
  }

  const { record } = await import('./auditLog.service.js');
  await record(moderatorId, 'report.escalated', 'report', reportId, {
    fromStatus: 'pending',
    toStatus: 'escalated',
    resolutionNote: trimmedNote || null,
  });

  return { success: true, data: data as Report };
}

/**
 * Record host notification when report is escalated/resolved.
 */
export async function notifyHost(
  reportId: string,
  hostId: string,
  message: string,
): Promise<ServiceResponse<Report>> {
  // Update report to mark host as notified
  const { data, error } = await supabase
    .from('reports')
    .update({ host_notified: true })
    .eq('id', reportId)
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  // Send notification
  try {
    await createNotification(hostId, 'report_notification', {
      reportId,
      message,
    });
  } catch (err) {
    console.error('[notifyHost] Failed to notify host:', err);
  }

  return { success: true, data: data as Report };
}

/**
 * Submit an appeal for a hidden property. Only the listing's owner may appeal,
 * only while the listing is hidden by this report, and only one appeal may be
 * pending at a time.
 */
export async function submitAppeal(
  reportId: string,
  hostId: string,
  appealReason: string,
): Promise<ServiceResponse<Report>> {
  const reason = appealReason.trim();
  if (reason.length === 0 || reason.length > MAX_APPEAL_REASON_LENGTH) {
    return {
      success: false,
      error: `appealReason must be between 1 and ${MAX_APPEAL_REASON_LENGTH} characters`,
      statusCode: 400,
    };
  }

  const loaded = await loadReport(reportId);
  if (!loaded.success || !loaded.data) return loaded;
  const report = loaded.data;

  if (report.target_type !== 'property' || !report.hide_property) {
    return { success: false, error: 'This report is not hiding a listing', statusCode: 409 };
  }

  const ownerId = await getListingOwnerId(report.target_id);
  if (ownerId !== hostId) {
    return { success: false, error: 'Only the listing owner can appeal', statusCode: 403 };
  }

  if (report.appeal_status === 'pending') {
    return { success: false, error: 'An appeal is already pending', statusCode: 409 };
  }
  if (report.appeal_status === 'approved') {
    return { success: false, error: 'This listing has already been restored', statusCode: 409 };
  }

  // Compare-and-set: only move from 'none' or 'denied' so concurrent appeals cannot both land.
  const { data, error } = await supabase
    .from('reports')
    .update({
      appeal_status: 'pending',
      appeal_reason: reason,
    })
    .eq('id', reportId)
    .in('appeal_status', ['none', 'denied'])
    .select()
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: false, error: 'An appeal is already pending', statusCode: 409 };

  // Notify moderators of appeal
  const { data: admins } = await supabase.from('users').select('id').eq('role', 'admin');
  if (admins) {
    for (const admin of admins as Array<{ id: string }>) {
      try {
        await createNotification(admin.id, 'appeal_submitted', {
          reportId,
          hostId,
          appealReason,
        });
      } catch {
        // Ignore notification failures
      }
    }
  }

  return { success: true, data: data as Report };
}

/**
 * Approve or deny a pending appeal. Approval restores the listing (subject to other
 * active hides); denial leaves it hidden. The host is told the outcome.
 */
export async function reviewAppeal(
  reportId: string,
  moderatorId: string,
  approved: boolean,
): Promise<ServiceResponse<Report>> {
  const status = approved ? 'approved' : 'denied';

  const loaded = await loadReport(reportId);
  if (!loaded.success || !loaded.data) return loaded;
  const report = loaded.data;

  if (report.appeal_status !== 'pending') {
    return { success: false, error: 'No pending appeal to review', statusCode: 409 };
  }

  // Compare-and-set on 'pending' so a decision is recorded exactly once.
  const { data, error } = await supabase
    .from('reports')
    .update({ appeal_status: status })
    .eq('id', reportId)
    .eq('appeal_status', 'pending')
    .select()
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: false, error: 'No pending appeal to review', statusCode: 409 };

  let result = data as Report;
  if (approved && report.hide_property) {
    const lifted = await clearHide(report, moderatorId, 'listing.unhidden');
    if (!lifted.success) return lifted;
    result = lifted.data ?? result;
  }

  // Log the decision
  const { record } = await import('./auditLog.service.js');
  await record(moderatorId, `appeal.${status}`, 'report', reportId, {});

  if (report.target_type === 'property') {
    const ownerId = await getListingOwnerId(report.target_id);
    if (ownerId) {
      await notifyHost(
        reportId,
        ownerId,
        approved
          ? 'Your appeal was approved and your listing is visible again.'
          : 'Your appeal was reviewed and the listing remains hidden.',
      );
    }
  }

  return { success: true, data: result };
}

/**
 * Fetch the reported evidence for a message report. Access is restricted to
 * authorized reviewers and delegated to the message evidence access path, which
 * enforces participant/reviewer policy. Every access is audited.
 */
export async function getMessageReportEvidence(
  reportId: string,
  reviewerId: string,
): Promise<ServiceResponse<{ reportId: string; messageId: string; evidence: unknown }>> {
  const loaded = await loadReport(reportId);
  if (!loaded.success || !loaded.data) return loaded;
  const report = loaded.data;

  if (report.target_type !== 'message') {
    return { success: false, error: 'This report is not a message report', statusCode: 400 };
  }

  const { getMessageEvidenceForReviewer } = await import('./message.service.js');
  const evidence = await getMessageEvidenceForReviewer(report.target_id, reviewerId);
  if (!evidence.success) {
    return { success: false, error: evidence.error, statusCode: evidence.statusCode };
  }

  const { record } = await import('./auditLog.service.js');
  await record(reviewerId, 'report.evidence.viewed', 'report', reportId, {
    messageId: report.target_id,
  });

  return {
    success: true,
    data: { reportId, messageId: report.target_id, evidence: evidence.data },
  };
}

/**
 * Get reports by severity for triage.
 */
export async function getReportsBySeverity(
  severity: ReportSeverity,
): Promise<ServiceResponse<Report[]>> {
  const { data, error } = await supabase
    .from('reports')
    .select('*')
    .eq('severity', severity)
    .eq('status', 'pending')
    .order('created_at', { ascending: true });

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as Report[] };
}

/**
 * Get a report's impact — how many reports on this target from different reporters.
 */
export async function getReportImpact(
  targetType: ReportTargetType,
  targetId: string,
): Promise<ServiceResponse<{ count: number; unique_reporters: number }>> {
  const { data, error, count } = await supabase
    .from('reports')
    .select('reporter_id', { count: 'exact' })
    .eq('target_type', targetType)
    .eq('target_id', targetId)
    .eq('status', 'pending');

  if (error) return { success: false, error: error.message };

  const uniqueReporters = data ? new Set((data as { reporter_id: string }[]).map((r) => r.reporter_id)).size : 0;

  return {
    success: true,
    data: {
      count: count ?? 0,
      unique_reporters: uniqueReporters,
    },
  };
}
