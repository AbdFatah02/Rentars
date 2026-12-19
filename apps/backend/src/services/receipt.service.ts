/**
 * Receipt service — generates a PDF receipt for a confirmed / completed
 * booking using the zero-dependency PdfBuilder utility (no npm installs).
 *
 * Included fields: property, stay dates, itemised price breakdown,
 * platform fee, total, booking id, and the on-chain escrow reference.
 */

import { supabase } from '@/config/supabase.js';
import { PdfBuilder } from '@/utils/pdf.js';
import type { ServiceResponse } from './index.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const PLATFORM_FEE_RATE = 0.05; // 5 % — must match PLATFORM_FEE_PCT in pricing.service.ts
const EXPLORER_BASE = 'https://stellar.expert/explorer/public/tx';

/** Booking/payment states in which a receipt may be issued. */
export const RECEIPT_ELIGIBLE_BOOKING_STATUSES = ['confirmed', 'completed'] as const;
export const RECEIPT_ELIGIBLE_PAYMENT_STATUSES = ['completed', 'paid', 'settled', 'refunded', 'partially_refunded'] as const;

/** Signed download URLs are short-lived. */
export const RECEIPT_URL_TTL_SECONDS = 300;

/** Storage bucket holding immutable receipt snapshots. */
export const RECEIPT_BUCKET = 'receipts';

/** Fields that must be present (non-empty) before a receipt can be generated. */
export const REQUIRED_RECEIPT_FIELDS = [
  'bookingId',
  'propertyTitle',
  'checkIn',
  'checkOut',
  'nights',
  'subtotal',
  'platformFee',
  'total',
  'status',
  'createdAt',
] as const;

// ─── Escaping ─────────────────────────────────────────────────────────────────

/**
 * Escape user-controlled text before it is embedded in PDF content streams.
 * PdfBuilder writes literal strings into content streams, so parentheses,
 * backslashes and control characters must be neutralised.
 */
export function escapePdfText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    // strip control characters (including CR/LF) that could break the stream
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .slice(0, 500);
}

// Layout (points, y measured from top of A4)
const ML = 60;
const W  = PdfBuilder.PAGE_WIDTH - ML - ML; // 475.28 pt

// Brand colours
const BLUE  = '#2563EB';
const WHITE = '#FFFFFF';
const DARK  = '#111827';
const MUTED = '#6B7280';
const LIGHT = '#F3F4F6';
const LINE  = '#E5E7EB';
const GREEN = '#059669';
const AMBER = '#D97706';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ReceiptData {
  bookingId:       string;
  propertyTitle:   string;
  propertyAddress: string;
  checkIn:         string;
  checkOut:        string;
  nights:          number;
  pricePerNight:   number;
  subtotal:        number;
  platformFee:     number;
  total:           number;
  guestCount:      number;
  status:          string;
  tenantName?:     string;
  tenantEmail?:    string;
  escrowId?:       string;
  onChainId?:      number;
  createdAt:       string;
  /**
   * Display-currency fields — informational only, never used for settlement.
   * See: docs/I18N_CURRENCY_POLICY.md §3
   */
  displayCurrency?: string;        // ISO 4217 code, e.g. "EUR"
  displayAmount?:   number | null; // converted amount at booking time
  rateTimestampMs?: number;        // Unix ms when rate was fetched
  rateStale?:       boolean;       // whether the rate was stale at booking time
  /** Stellar transaction hash from the settled payment — audit reference. */
  txHash?:          string;
  /** Refunded amount (partial or full), when applicable. */
  refundedAmount?:  number;
  /** Payment completion timestamp — part of the snapshot key. */
  paymentCompletedAt?: string;
  /** Snapshot schema version. */
  snapshotVersion?: number;
}

/** Immutable receipt snapshot keyed by booking + payment completion. */
export interface ReceiptSnapshot {
  key:             string; // `${bookingId}:${paymentCompletedAt}`
  bookingId:       string;
  paymentCompletedAt: string;
  snapshotVersion: number;
  data:            ReceiptData;
  generatedAt:     string;
  correctionOf?:   string; // previous snapshot key, for auditable corrections
  correctionReason?: string;
}

/** Result of an eligibility check. */
export interface ReceiptEligibility {
  eligible: boolean;
  reason?:  string;
}

/**
 * Determine whether a receipt may be issued for the given booking/payment state.
 * Receipts are only available once the transaction has reached a documented
 * settled state.
 */
export function checkReceiptEligibility(
  bookingStatus: string | null | undefined,
  paymentStatus: string | null | undefined,
): ReceiptEligibility {
  const b = (bookingStatus ?? '').toLowerCase();
  const p = (paymentStatus ?? '').toLowerCase();
  if (!RECEIPT_ELIGIBLE_BOOKING_STATUSES.includes(b as (typeof RECEIPT_ELIGIBLE_BOOKING_STATUSES)[number])) {
    return { eligible: false, reason: `Booking status "${bookingStatus ?? 'unknown'}" is not receipt-eligible` };
  }
  if (!RECEIPT_ELIGIBLE_PAYMENT_STATUSES.includes(p as (typeof RECEIPT_ELIGIBLE_PAYMENT_STATUSES)[number])) {
    return { eligible: false, reason: `Payment status "${paymentStatus ?? 'unknown'}" is not receipt-eligible` };
  }
  return { eligible: true };
}

/** Validate that all required receipt fields are present and sane. */
export function validateReceiptData(data: Partial<ReceiptData>): ServiceResponse<true> {
  for (const field of REQUIRED_RECEIPT_FIELDS) {
    const v = (data as Record<string, unknown>)[field];
    if (v === undefined || v === null || v === '') {
      return { success: false, error: `Missing required receipt field: ${field}` };
    }
  }
  if (typeof data.total !== 'number' || !Number.isFinite(data.total) || data.total < 0) {
    return { success: false, error: 'Invalid receipt total' };
  }
  if (typeof data.nights !== 'number' || data.nights < 1) {
    return { success: false, error: 'Invalid receipt nights' };
  }
  return { success: true, data: true };
}

/** Build the immutable snapshot key from booking id + payment completion time. */
export function buildSnapshotKey(bookingId: string, paymentCompletedAt: string): string {
  return `${bookingId}:${paymentCompletedAt}`;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Count the number of nights between two ISO date strings.
 *
 * Uses UTC-normalised date-only arithmetic so that DST transitions
 * (where a wall-clock day can be 23 or 25 hours long) never produce an
 * off-by-one result. Each "date" is treated as midnight UTC, regardless of
 * local timezone or DST rules.
 *
 * Returns at least 1 to handle same-day edge cases gracefully.
 */
export function calcNights(checkIn: string, checkOut: string): number {
  // Parse only the date portion (YYYY-MM-DD) and interpret it as UTC
  // midnight so DST offsets cannot inflate or deflate the difference.
  const parseUTCDate = (iso: string): number => {
    const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  const msPerDay = 86_400_000;
  const diff = parseUTCDate(checkOut) - parseUTCDate(checkIn);
  return Math.max(1, Math.round(diff / msPerDay));
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric',
  });
}

// ─── Data layer ───────────────────────────────────────────────────────────────

export async function fetchReceiptData(
  bookingId: string,
): Promise<ServiceResponse<ReceiptData>> {
  if (!bookingId) return { success: false, error: 'Booking ID is required' };

  const { data: booking, error } = await supabase
    .from('bookings')
    .select(
      `id, property_id, tenant_id, check_in, check_out, guest_count,
       total_price, status, escrow_id, on_chain_id, created_at,
       display_currency, display_amount, rate_timestamp_ms, rate_stale,
       properties ( title, address, city, country, price_per_night )`,
    )
    .eq('id', bookingId)
    .single();

  if (error || !booking) return { success: false, error: 'Booking not found' };

  const b = booking as {
    id: string; property_id: string; tenant_id: string;
    check_in: string; check_out: string; guest_count: number;
    total_price: number; status: string; escrow_id?: string;
    on_chain_id?: number; created_at: string;
    display_currency?: string | null;
    display_amount?: number | null;
    rate_timestamp_ms?: number | null;
    rate_stale?: boolean | null;
    properties: { title: string; address?: string; city?: string; country?: string; price_per_night?: number } | null;
  };

  // Fetch the settled payment record — the authoritative ledger source.
  const { data: paymentRow } = await supabase
    .from('payments')
    .select('stellar_tx_hash, status, amount, refunded_amount, completed_at')
    .eq('booking_id', b.id)
    .maybeSingle();

  const payment = paymentRow as {
    stellar_tx_hash?: string | null;
    status?: string | null;
    amount?: number | null;
    refunded_amount?: number | null;
    completed_at?: string | null;
  } | null;

  // Receipts are only available once the transaction reaches a settled state.
  const eligibility = checkReceiptEligibility(b.status, payment?.status);
  if (!eligibility.eligible) {
    return { success: false, error: eligibility.reason ?? 'Receipt not available' };
  }

  const prop          = b.properties;
  const pricePerNight = prop?.price_per_night ?? 0;
  const nights        = calcNights(b.check_in, b.check_out);
  // Use the verified ledger total (payment amount when present, else booking total).
  const total        = typeof payment?.amount === 'number' ? payment.amount : b.total_price;
  const platformFee  = Math.round(total * PLATFORM_FEE_RATE / (1 + PLATFORM_FEE_RATE) * 100) / 100;
  const subtotal     = Math.round((total - platformFee) * 100) / 100;
  const address      = [prop?.address, prop?.city, prop?.country].filter(Boolean).join(', ');
  const txHash       = payment?.stellar_tx_hash ?? undefined;
  const refundedAmount = typeof payment?.refunded_amount === 'number' && payment.refunded_amount > 0
    ? payment.refunded_amount
    : undefined;

  // Only the guest's display name is included — no email or other personal data.
  let tenantName: string | undefined;
  if (b.tenant_id) {
    const profileResult = await supabase
      .from('profiles')
      .select('display_name')
      .eq('user_id', b.tenant_id)
      .maybeSingle();
    tenantName = (profileResult.data as { display_name?: string } | null)?.display_name ?? undefined;
  }

  const data: ReceiptData = {
    bookingId:       b.id,
    propertyTitle:   prop?.title ?? 'Rental Property',
    propertyAddress: address,
    checkIn:         b.check_in,
    checkOut:        b.check_out,
    nights,
    pricePerNight,
    subtotal,
    platformFee,
    total,
    guestCount:  b.guest_count,
    status:      b.status,
    tenantName,
    escrowId:    b.escrow_id,
    onChainId:   b.on_chain_id,
    txHash,
    refundedAmount,
    paymentCompletedAt: payment?.completed_at ?? undefined,
    createdAt:   b.created_at,
    displayCurrency: b.display_currency ?? undefined,
    displayAmount:   b.display_amount   ?? null,
    rateTimestampMs: b.rate_timestamp_ms ?? undefined,
    rateStale:       b.rate_stale        ?? undefined,
  };

  const validation = validateReceiptData(data);
  if (!validation.success) return { success: false, error: validation.error };

  return { success: true, data };
}

// ─── Snapshot persistence ─────────────────────────────────────────────────────

/**
 * Return the existing immutable snapshot for a booking, or create one from
 * verified ledger data. Snapshots are keyed by booking + payment completion so
 * repeated requests always yield the same document.
 */
export async function getOrCreateReceiptSnapshot(
  bookingId: string,
): Promise<ServiceResponse<ReceiptSnapshot>> {
  const fetched = await fetchReceiptData(bookingId);
  if (!fetched.success || !fetched.data) {
    return { success: false, error: fetched.error ?? 'Receipt data unavailable' };
  }
  const data = fetched.data;
  const paymentCompletedAt = data.paymentCompletedAt ?? data.createdAt;
  const key = buildSnapshotKey(data.bookingId, paymentCompletedAt);

  const { data: existing } = await supabase
    .from('receipt_snapshots')
    .select('key, booking_id, payment_completed_at, snapshot_version, data, generated_at, correction_of, correction_reason')
    .eq('key', key)
    .maybeSingle();

  if (existing) {
    const row = existing as Record<string, unknown>;
    return {
      success: true,
      data: {
        key: row.key as string,
        bookingId: row.booking_id as string,
        paymentCompletedAt: row.payment_completed_at as string,
        snapshotVersion: (row.snapshot_version as number) ?? 1,
        data: row.data as ReceiptData,
        generatedAt: row.generated_at as string,
        correctionOf: (row.correction_of as string | undefined) ?? undefined,
        correctionReason: (row.correction_reason as string | undefined) ?? undefined,
      },
    };
  }

  const snapshot: ReceiptSnapshot = {
    key,
    bookingId: data.bookingId,
    paymentCompletedAt,
    snapshotVersion: 1,
    data,
    generatedAt: new Date().toISOString(),
  };

  const { error: insertError } = await supabase.from('receipt_snapshots').insert({
    key: snapshot.key,
    booking_id: snapshot.bookingId,
    payment_completed_at: snapshot.paymentCompletedAt,
    snapshot_version: snapshot.snapshotVersion,
    data: snapshot.data,
    generated_at: snapshot.generatedAt,
  });
  if (insertError) return { success: false, error: 'Failed to persist receipt snapshot' };

  return { success: true, data: snapshot };
}

/**
 * Auditable correction path — creates a new snapshot version referencing the
 * previous key and a mandatory reason. Never mutates the original snapshot.
 */
export async function regenerateReceiptSnapshot(
  bookingId: string,
  reason: string,
  actorId: string,
): Promise<ServiceResponse<ReceiptSnapshot>> {
  if (!reason || reason.trim().length < 5) {
    return { success: false, error: 'A correction reason is required' };
  }
  const fetched = await fetchReceiptData(bookingId);
  if (!fetched.success || !fetched.data) {
    return { success: false, error: fetched.error ?? 'Receipt data unavailable' };
  }
  const data = fetched.data;
  const paymentCompletedAt = data.paymentCompletedAt ?? data.createdAt;
  const baseKey = buildSnapshotKey(data.bookingId, paymentCompletedAt);

  const { data: previous } = await supabase
    .from('receipt_snapshots')
    .select('key, snapshot_version')
    .eq('booking_id', bookingId)
    .order('snapshot_version', { ascending: false })
    .limit(1)
    .maybeSingle();

  const prevVersion = (previous as { snapshot_version?: number } | null)?.snapshot_version ?? 0;
  const prevKey = (previous as { key?: string } | null)?.key ?? baseKey;
  const nextVersion = prevVersion + 1;
  const key = `${baseKey}:v${nextVersion}`;

  const snapshot: ReceiptSnapshot = {
    key,
    bookingId: data.bookingId,
    paymentCompletedAt,
    snapshotVersion: nextVersion,
    data,
    generatedAt: new Date().toISOString(),
    correctionOf: prevKey,
    correctionReason: reason.trim(),
  };

  const { error: insertError } = await supabase.from('receipt_snapshots').insert({
    key: snapshot.key,
    booking_id: snapshot.bookingId,
    payment_completed_at: snapshot.paymentCompletedAt,
    snapshot_version: snapshot.snapshotVersion,
    data: snapshot.data,
    generated_at: snapshot.generatedAt,
    correction_of: snapshot.correctionOf,
    correction_reason: snapshot.correctionReason,
    corrected_by: actorId,
  });
  if (insertError) return { success: false, error: 'Failed to persist corrected receipt snapshot' };

  return { success: true, data: snapshot };
}

// ─── Authorized download ──────────────────────────────────────────────────────

/**
 * Verify that the requesting user is an authorized participant of the booking
 * (guest or host). Returns false for any other user.
 */
export async function isAuthorizedParticipant(
  bookingId: string,
  userId: string,
): Promise<boolean> {
  if (!bookingId || !userId) return false;
  const { data: booking } = await supabase
    .from('bookings')
    .select('tenant_id, property_id')
    .eq('id', bookingId)
    .maybeSingle();
  if (!booking) return false;
  const b = booking as { tenant_id?: string; property_id?: string };
  if (b.tenant_id === userId) return true;
  if (b.property_id) {
    const { data: prop } = await supabase
      .from('properties')
      .select('host_id')
      .eq('id', b.property_id)
      .maybeSingle();
    const hostId = (prop as { host_id?: string } | null)?.host_id;
    if (hostId && hostId === userId) return true;
  }
  return false;
}

/**
 * Generate a short-lived signed download URL for the booking's receipt.
 * Access is restricted to authorized booking participants.
 */
export async function getReceiptDownloadUrl(
  bookingId: string,
  userId: string,
): Promise<ServiceResponse<{ url: string; expiresIn: number }>> {
  const authorized = await isAuthorizedParticipant(bookingId, userId);
  if (!authorized) return { success: false, error: 'Access denied' };

  const snapshotResult = await getOrCreateReceiptSnapshot(bookingId);
  if (!snapshotResult.success || !snapshotResult.data) {
    return { success: false, error: snapshotResult.error ?? 'Receipt unavailable' };
  }
  const snapshot = snapshotResult.data;
  const pdf = generateReceiptPdf(snapshot.data);
  const path = `${snapshot.bookingId}/${snapshot.key}.pdf`;

  const { error: uploadError } = await supabase.storage
    .from(RECEIPT_BUCKET)
    .upload(path, pdf, { contentType: 'application/pdf', upsert: true });
  if (uploadError) return { success: false, error: 'Failed to store receipt PDF' };

  const { data: signed, error: signError } = await supabase.storage
    .from(RECEIPT_BUCKET)
    .createSignedUrl(path, RECEIPT_URL_TTL_SECONDS);
  if (signError || !signed?.signedUrl) {
    return { success: false, error: 'Failed to create signed download URL' };
  }

  return { success: true, data: { url: signed.signedUrl, expiresIn: RECEIPT_URL_TTL_SECONDS } };
}

// ─── PDF generation ───────────────────────────────────────────────────────────

export function generateReceiptPdf(data: ReceiptData): Buffer {
  const pdf = new PdfBuilder();
  let y = 50; // current y from top of page

  // Escape all user-controlled text before embedding in the PDF stream.
  const safe = {
    bookingId:       escapePdfText(data.bookingId),
    propertyTitle:   escapePdfText(data.propertyTitle),
    propertyAddress: escapePdfText(data.propertyAddress),
    status:          escapePdfText(data.status),
    tenantName:      escapePdfText(data.tenantName),
    escrowId:        escapePdfText(data.escrowId),
    txHash:          escapePdfText(data.txHash),
    displayCurrency: escapePdfText(data.displayCurrency),
  };

  // ── Header bar ────────────────────────────────────────────────────────────
  // PdfBuilder.rect uses bottom-origin PDF coords; we convert here.
  // y=50 from top → PDF y = PAGE_HEIGHT - 50 - 60 (height) = 731.89
  const headerPdfY = PdfBuilder.PAGE_HEIGHT - y - 60;
  pdf.rect(ML, headerPdfY, W, 60, { fill: BLUE });

  pdf.text('Rentars',          ML + 14, y + 12, { size: 22, bold: true, colour: WHITE });
  pdf.text('Booking Receipt',  ML + 14, y + 38, { size: 10, colour: WHITE });
  pdf.text('RECEIPT',          ML + W - 80, y + 12, { size: 10, bold: true, colour: WHITE, align: 'right', width: 80 });
  pdf.text(fmtDate(data.createdAt), ML + W - 80, y + 28, { size: 8, colour: WHITE, align: 'right', width: 80 });

  y += 76;

  // ── Booking ID banner ────────────────────────────────────────────────────
  const bannerPdfY = PdfBuilder.PAGE_HEIGHT - y - 30;
  pdf.rect(ML, bannerPdfY, W, 30, { fill: LIGHT });
  pdf.text('BOOKING ID', ML + 10, y + 6,  { size: 7, colour: MUTED });
  pdf.text(safe.bookingId, ML + 10, y + 16, { size: 8, bold: true, colour: DARK });
  pdf.text('STATUS',      ML + W - 90, y + 6,  { size: 7, colour: MUTED, align: 'right', width: 90 });
  const statusColour = ['Confirmed', 'confirmed', 'Completed', 'completed'].includes(data.status) ? GREEN : AMBER;
  pdf.text(safe.status.toUpperCase(), ML + W - 90, y + 16, { size: 8, bold: true, colour: statusColour, align: 'right', width: 90 });

  y += 46;

  // ── Property ─────────────────────────────────────────────────────────────
  pdf.text(safe.propertyTitle, ML, y, { size: 13, bold: true, colour: DARK });
  y += 18;
  if (safe.propertyAddress) {
    pdf.text(safe.propertyAddress, ML, y, { size: 9, colour: MUTED });
    y += 14;
  }
  y += 4;

  // ── Tenant info (display name only — no email or other personal data) ────
  if (safe.tenantName) {
    pdf.text('Guest', ML, y, { size: 7, colour: MUTED });
    y += 11;
    pdf.text(safe.tenantName, ML, y, { size: 10, bold: true, colour: DARK });
    y += 14;
  }
  y += 8;

  // ── Divider ──────────────────────────────────────────────────────────────
  pdf.hline(ML, PdfBuilder.PAGE_HEIGHT - y, W, LINE);
  y += 12;

  // ── Stay dates ────────────────────────────────────────────────────────────
  const col = W / 3;
  const dateFields: [string, string][] = [
    ['Check-in',  fmtDate(data.checkIn)],
    ['Check-out', fmtDate(data.checkOut)],
    ['Guests',    String(data.guestCount)],
  ];
  dateFields.forEach(([label, val], i) => {
    const x = ML + i * col;
    pdf.text(label, x, y,      { size: 8,  colour: MUTED });
    pdf.text(val,   x, y + 12, { size: 10, bold: true, colour: DARK });
  });
  y += 36;

  // ── Divider ──────────────────────────────────────────────────────────────
  pdf.hline(ML, PdfBuilder.PAGE_HEIGHT - y, W, LINE);
  y += 16;

  // ── Price breakdown heading ───────────────────────────────────────────────
  pdf.text('Price Breakdown', ML, y, { size: 11, bold: true, colour: DARK });
  y += 18;

  // Line-item helper
  const item = (label: string, value: string, bold = false, colour = MUTED) => {
    pdf.text(label, ML,        y, { size: bold ? 10 : 9, bold, colour: bold ? DARK : colour });
    pdf.text(value, ML + W - 120, y, { size: bold ? 10 : 9, bold, colour, width: 120, align: 'right' });
    y += bold ? 16 : 14;
  };

  item(
    `${data.pricePerNight} USDC x ${data.nights} night${data.nights !== 1 ? 's' : ''}`,
    `${data.subtotal.toFixed(2)} USDC`,
  );
  item('Platform fee (5%)', `${data.platformFee.toFixed(2)} USDC`);

  y += 4;
  pdf.hline(ML, PdfBuilder.PAGE_HEIGHT - y, W, LINE);
  y += 10;

  item('Total', `${data.total.toFixed(2)} USDC`, true, BLUE);
  if (data.refundedAmount && data.refundedAmount > 0) {
    item('Refunded', `-${data.refundedAmount.toFixed(2)} USDC`, false, AMBER);
    const net = Math.max(0, Math.round((data.total - data.refundedAmount) * 100) / 100);
    item('Net charged', `${net.toFixed(2)} USDC`, true, DARK);
  }
  y += 12;

  // ── Display currency conversion note (informational only) ────────────────
  if (data.displayCurrency && data.displayCurrency !== 'USD' && data.displayAmount != null) {
    const rateLabel = data.rateTimestampMs
      ? new Date(data.rateTimestampMs).toUTCString()
      : 'unknown';
    const staleNote = data.rateStale ? ' (rate may be outdated)' : '';
    pdf.hline(ML, PdfBuilder.PAGE_HEIGHT - y, W, LINE);
    y += 10;
    pdf.text('Display Currency (informational only)', ML, y, { size: 9, bold: true, colour: DARK });
    y += 14;
    pdf.text('Settlement amount', ML, y,           { size: 7, colour: MUTED });
    pdf.text(`${data.total.toFixed(2)} USDC`,   ML + W - 120, y, { size: 8, colour: DARK, width: 120, align: 'right' });
    y += 12;
    let dispFormatted: string;
    try {
      dispFormatted = new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: data.displayCurrency,
      }).format(data.displayAmount);
    } catch {
      dispFormatted = `${data.displayAmount.toFixed(2)} ${safe.displayCurrency}`;
    }
    pdf.text(`Approx. ${safe.displayCurrency} amount`, ML, y,           { size: 7, colour: MUTED });
    pdf.text(`${escapePdfText(dispFormatted)}${staleNote}`, ML + W - 120, y, { size: 8, colour: AMBER, width: 120, align: 'right' });
    y += 12;
    pdf.text('Rate timestamp', ML, y,       { size: 7, colour: MUTED });
    pdf.text(rateLabel,        ML, y + 10,  { size: 7, colour: MUTED });
    y += 22;
    pdf.text(
      'Prices shown in a local currency are estimates only. "USD $" is not guaranteed.',
      ML, y, { size: 7, colour: MUTED },
    );
    y += 12;
  }

  // ── Blockchain reference ─────────────────────────────────────────────────
  if (data.escrowId || data.onChainId !== undefined || data.txHash) {
    pdf.hline(ML, PdfBuilder.PAGE_HEIGHT - y, W, LINE);
    y += 14;
    pdf.text('Blockchain Reference', ML, y, { size: 11, bold: true, colour: DARK });
    y += 16;

    if (safe.escrowId) {
      pdf.text('Escrow ID',    ML, y,      { size: 7, colour: MUTED });
      pdf.text(safe.escrowId, ML, y + 10,  { size: 8, colour: DARK });
      y += 26;
    }

    if (safe.txHash) {
      pdf.text('Settlement Tx Hash', ML, y,      { size: 7, colour: MUTED });
      pdf.text(safe.txHash,          ML, y + 10, { size: 8, colour: DARK });
      y += 26;
    }

    if (data.onChainId !== undefined && data.onChainId !== null) {
      pdf.text('On-chain Booking ID',      ML, y,      { size: 7, colour: MUTED });
      pdf.text(String(data.onChainId),     ML, y + 10, { size: 8, colour: DARK });
      y += 26;
      pdf.text('Stellar Explorer',                    ML, y,      { size: 7, colour: MUTED });
      pdf.text(`${EXPLORER_BASE}/${data.onChainId}`,  ML, y + 10, { size: 8, colour: BLUE });
      y += 26;
    }
  }

  // ── Footer ────────────────────────────────────────────────────────────────
  const footerY = PdfBuilder.PAGE_HEIGHT - 60;
  pdf.hline(ML, footerY, W, LINE);
  pdf.text(
    'Automatically generated receipt — questions? support@rentars.app',
    ML, PdfBuilder.PAGE_HEIGHT - footerY + 8,
    { size: 7, colour: MUTED, align: 'center', width: W },
  );

  return pdf.build();
}
