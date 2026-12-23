/**
 * Report and analytics exports (#1176).
 *
 * Guarantees:
 *   - Each dataset has an explicit per-role field projection. Fields outside
 *     the projection are never read into the export.
 *   - The role projection is entitled from the caller's stored role, not from
 *     the request body. A host cannot request the admin projection.
 *   - Downloads are short-lived (EXPORT_TTL_MS). Only a SHA-256 hash of the
 *     download token is stored, and every download re-checks ownership.
 *   - Rows are streamed in keyset-paged batches (EXPORT_PAGE_SIZE) so memory
 *     stays bounded regardless of dataset size. Exports over MAX_EXPORT_ROWS
 *     are refused up front rather than truncated silently.
 *   - Export actions are audited with metadata only (dataset, role, row count,
 *     export id). File contents are never written to the audit log.
 */

import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { supabase } from '@/config/supabase.js';
import { canPerform } from '@/config/adminPermissions.js';
import { auditLogger } from '@/services/auditLogger.service.js';
import type { ServiceResponse } from './index.js';

export const EXPORT_DATASETS = ['host_bookings', 'admin_bookings'] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];

export const EXPORT_ROLES = ['host', 'admin'] as const;
export type ExportRole = (typeof EXPORT_ROLES)[number];

/** Download links stop working after this long. */
export const EXPORT_TTL_MS = 15 * 60 * 1000;
/** Rows fetched per database round-trip while streaming. */
export const EXPORT_PAGE_SIZE = 500;
/** Hard ceiling on rows in a single export. */
export const MAX_EXPORT_ROWS = 10_000;

/**
 * Documented field sets. A field not listed here never leaves the server.
 * Contact details, wallet addresses, escrow hashes, and free text are excluded
 * from both projections.
 */
export const EXPORT_PROJECTIONS: Record<ExportDataset, readonly string[]> = {
  // A host sees only their own bookings, without tenant identifiers.
  host_bookings: ['id', 'property_id', 'check_in', 'check_out', 'status', 'total_price', 'currency', 'created_at'],
  // Administrators also see the parties' user ids (never contact details).
  admin_bookings: [
    'id',
    'property_id',
    'host_id',
    'tenant_id',
    'check_in',
    'check_out',
    'status',
    'total_price',
    'currency',
    'created_at',
  ],
};

/** The role projection each dataset is exported under. */
const DATASET_ROLE: Record<ExportDataset, ExportRole> = {
  host_bookings: 'host',
  admin_bookings: 'admin',
};

export function isExportDataset(value: unknown): value is ExportDataset {
  return typeof value === 'string' && (EXPORT_DATASETS as readonly string[]).includes(value);
}

export function isExportRole(value: unknown): value is ExportRole {
  return typeof value === 'string' && (EXPORT_ROLES as readonly string[]).includes(value);
}

/**
 * Whether a caller with `userRole` may export `dataset` under `role`. The
 * projection must match the dataset and the caller must hold the matching
 * authority.
 */
export function isEntitledToExport(
  userRole: string | null | undefined,
  dataset: ExportDataset,
  role: ExportRole,
): boolean {
  if (DATASET_ROLE[dataset] !== role) return false;
  if (role === 'host') return userRole === 'host';
  return canPerform(userRole, 'bookings:read');
}

/** Keeps only the fields in the dataset's projection, in documented order. */
export function projectRow(dataset: ExportDataset, row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of EXPORT_PROJECTIONS[dataset]) {
    out[field] = row[field] ?? null;
  }
  return out;
}

/** Flattens the joined property owner into `host_id`, then projects. */
export function normalizeBookingRow(
  dataset: ExportDataset,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const properties = raw.properties as { owner_id?: string | null } | null | undefined;
  return projectRow(dataset, { ...raw, host_id: properties?.owner_id ?? null });
}

/**
 * CSV cell escaping. Values that start with a spreadsheet formula trigger
 * (= + - @ tab CR) are prefixed with an apostrophe so they cannot execute when
 * the file is opened in a spreadsheet.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function toCsvLine(values: unknown[]): string {
  return `${values.map(escapeCsvCell).join(',')}\n`;
}

/** Tokens are random; only their SHA-256 digest is ever stored. */
export function hashDownloadToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function isExpired(expiresAt: string, now: Date): boolean {
  return new Date(expiresAt).getTime() <= now.getTime();
}

export interface ExportCreated {
  id: string;
  dataset: ExportDataset;
  role: ExportRole;
  row_count: number;
  expires_at: string;
  /** Shown once. Holding it is the only way to download, so treat it as a secret. */
  download_token: string;
}

export interface ExportListItem {
  id: string;
  dataset: string;
  role: string;
  status: string;
  row_count: number | null;
  requested_at: string;
  expires_at: string;
}

interface ExportRecordRow {
  id: string;
  owner_id: string;
  dataset: ExportDataset;
  role: ExportRole;
  expires_at: string;
  metadata: { row_count?: number } | null;
}

/** Builds the base query for a dataset, scoped to the owner's data. */
function baseQuery(dataset: ExportDataset, ownerId: string, count = false) {
  const columns =
    dataset === 'host_bookings'
      ? 'id, property_id, check_in, check_out, status, total_price, currency, created_at'
      : 'id, property_id, tenant_id, check_in, check_out, status, total_price, currency, created_at';
  const select = `${columns}, properties!inner(owner_id)`;
  const query = count
    ? supabase.from('bookings').select(select, { count: 'exact', head: true })
    : supabase.from('bookings').select(select);
  if (dataset === 'host_bookings') {
    return query.eq('properties.owner_id', ownerId);
  }
  return query;
}

/**
 * Creates an export record and returns a one-time download token. The dataset
 * is read at download time so the link always reflects the data as it is then
 * and remains within the documented projection.
 */
export async function createExport(input: {
  ownerId: string;
  dataset: unknown;
  role: unknown;
}): Promise<ServiceResponse<ExportCreated>> {
  const { ownerId } = input;
  if (!isExportDataset(input.dataset)) {
    return { success: false, error: 'Unsupported dataset', statusCode: 400 };
  }
  if (!isExportRole(input.role)) {
    return { success: false, error: 'Unsupported role projection', statusCode: 400 };
  }
  const dataset = input.dataset;
  const role = input.role;

  const userRole = await loadUserRole(ownerId);
  if (!isEntitledToExport(userRole, dataset, role)) {
    await auditLogger.log({
      actorId: ownerId,
      action: 'export.denied',
      resourceType: 'export',
      resourceId: dataset,
      success: false,
      error: 'not entitled',
      meta: { dataset, role, actor_role: userRole ?? null },
    });
    return { success: false, error: 'Not permitted to export this dataset', statusCode: 403 };
  }

  const { count, error: countError } = await baseQuery(dataset, ownerId, true);
  if (countError) {
    return { success: false, error: countError.message, statusCode: 500 };
  }
  const rowCount = count ?? 0;
  if (rowCount > MAX_EXPORT_ROWS) {
    return {
      success: false,
      error: `Export exceeds ${MAX_EXPORT_ROWS} rows; narrow the date range`,
      statusCode: 422,
    };
  }

  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + EXPORT_TTL_MS).toISOString();
  const { data, error } = await supabase
    .from('data_exports')
    .insert({
      user_id: ownerId,
      owner_id: ownerId,
      status: 'completed',
      dataset,
      role,
      token_hash: hashDownloadToken(token),
      requested_at: new Date().toISOString(),
      expires_at: expiresAt,
      metadata: { row_count: rowCount },
    })
    .select('id')
    .single();
  if (error || !data) {
    return { success: false, error: error?.message ?? 'Could not create export', statusCode: 500 };
  }

  const id = (data as { id: string }).id;
  await auditLogger.log({
    actorId: ownerId,
    action: 'export.generated',
    resourceType: 'export',
    resourceId: id,
    success: true,
    meta: { dataset, role, row_count: rowCount },
  });

  return {
    success: true,
    data: { id, dataset, role, row_count: rowCount, expires_at: expiresAt, download_token: token },
  };
}

/**
 * Resolves a download token to a CSV stream. Requires the requester to be the
 * owner, the link to be unexpired, and the requester to still hold authority.
 */
export async function getExportDownload(
  token: string,
  requesterId: string,
  now: Date = new Date(),
): Promise<
  ServiceResponse<{ contentType: string; filename: string; stream: Readable }>
> {
  const { data, error } = await supabase
    .from('data_exports')
    .select('id, owner_id, dataset, role, expires_at, metadata')
    .eq('token_hash', hashDownloadToken(token))
    .maybeSingle();
  if (error) {
    return { success: false, error: error.message, statusCode: 500 };
  }
  // Same response for "unknown token" and "not yours" would hide existence;
  // a token that resolves to another owner is reported as forbidden, and is
  // audited, so probing is visible.
  if (!data) {
    return { success: false, error: 'Export not found or link is invalid', statusCode: 404 };
  }
  const record = data as ExportRecordRow;

  if (record.owner_id !== requesterId) {
    await auditLogger.log({
      actorId: requesterId,
      action: 'export.denied',
      resourceType: 'export',
      resourceId: record.id,
      success: false,
      error: 'not owner',
      meta: { dataset: record.dataset, role: record.role },
    });
    return { success: false, error: 'Forbidden', statusCode: 403 };
  }

  if (isExpired(record.expires_at, now)) {
    return { success: false, error: 'This export link has expired', statusCode: 410 };
  }

  const userRole = await loadUserRole(requesterId);
  if (!isEntitledToExport(userRole, record.dataset, record.role)) {
    return { success: false, error: 'Not permitted to download this export', statusCode: 403 };
  }

  await auditLogger.log({
    actorId: requesterId,
    action: 'export.downloaded',
    resourceType: 'export',
    resourceId: record.id,
    success: true,
    meta: { dataset: record.dataset, role: record.role, row_count: record.metadata?.row_count ?? null },
  });

  const stream = Readable.from(streamCsv(record.dataset, requesterId));
  return {
    success: true,
    data: {
      contentType: 'text/csv; charset=utf-8',
      filename: `${record.dataset}-${record.id}.csv`,
      stream,
    },
  };
}

/** Lists the caller's own exports. Tokens and token hashes are never returned. */
export async function listExportsForOwner(ownerId: string): Promise<ServiceResponse<ExportListItem[]>> {
  const { data, error } = await supabase
    .from('data_exports')
    .select('id, dataset, role, status, requested_at, expires_at, metadata')
    .eq('owner_id', ownerId)
    .order('requested_at', { ascending: false })
    .limit(50);
  if (error) {
    return { success: false, error: error.message, statusCode: 500 };
  }
  const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;
  return {
    success: true,
    data: rows.map((r) => ({
      id: String(r.id),
      dataset: String(r.dataset),
      role: String(r.role),
      status: String(r.status),
      row_count: (r.metadata as { row_count?: number } | null)?.row_count ?? null,
      requested_at: String(r.requested_at),
      expires_at: String(r.expires_at),
    })),
  };
}

async function loadUserRole(userId: string): Promise<string | null> {
  const { data } = await supabase.from('users').select('role').eq('id', userId).maybeSingle();
  return ((data as { role?: string } | null)?.role ?? null) || null;
}

/**
 * Yields CSV text one page at a time. Keyset pagination on `id` keeps each
 * database call bounded, and the stream applies backpressure to the client.
 */
async function* streamCsv(dataset: ExportDataset, ownerId: string): AsyncGenerator<string> {
  yield toCsvLine([...EXPORT_PROJECTIONS[dataset]]);

  let cursor: string | null = null;
  let emitted = 0;
  while (emitted < MAX_EXPORT_ROWS) {
    let query = baseQuery(dataset, ownerId).order('id', { ascending: true }).limit(EXPORT_PAGE_SIZE);
    if (cursor) {
      query = query.gt('id', cursor);
    }
    const { data, error } = await query;
    if (error) {
      throw new Error(`export page failed: ${error.message}`);
    }
    const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;
    if (rows.length === 0) break;

    for (const raw of rows) {
      const projected = normalizeBookingRow(dataset, raw);
      yield toCsvLine(EXPORT_PROJECTIONS[dataset].map((field) => projected[field]));
      emitted += 1;
    }
    cursor = String(rows[rows.length - 1].id);
    if (rows.length < EXPORT_PAGE_SIZE) break;
  }
}
