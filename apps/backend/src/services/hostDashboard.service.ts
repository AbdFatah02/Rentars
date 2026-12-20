import { supabase } from '@/config/supabase.js';
import type { ServiceResponse } from './index.js';
import { getHostLedgerBalanceBreakdown } from './ledger.service.js';
import { parseDateRange, type DateRangeMetadata } from './analytics/date-range.service.js';
import {
  EARNINGS_METRIC_DEFINITIONS,
  summarizeBookings,
  type BookingFact,
} from './analytics/host-metrics.js';

/** Requested dashboard window. Dates are calendar days in `timezone`. */
export interface HostDashboardPeriod {
  from?: string;
  to?: string;
  days?: number;
  timezone?: string;
}

export interface HostDashboardSummary {
  total_properties: number;
  active_bookings: number;
  upcoming_reservations: number;
  /** Booking basis: gross of counted bookings created in the window. */
  total_revenue: number;
  /** Booking basis: total_revenue minus the platform fee. */
  net_revenue: number;
  /** Ledger basis: net − paid_out − disputed for ledger activity in the window. Withdrawable. */
  available_balance?: number;
  /** Booking basis: net of bookings still in progress (Pending, Confirmed). Not withdrawable. */
  pending_payout?: number;
  /** Booking basis: net of bookings on hold in a dispute. Not withdrawable. */
  disputed_balance?: number;
  metadata?: HostDashboardMetadata;
}

export interface HostDashboardMetadata {
  window: DateRangeMetadata;
  currency: string;
  /** Which basis each figure uses, so widgets and exports are read the same way. */
  bases: {
    total_revenue: 'booking_created_at';
    net_revenue: 'booking_created_at';
    pending_payout: 'booking_created_at';
    disputed_balance: 'booking_created_at';
    available_balance: 'ledger_entry_created_at';
  };
  definitions: typeof EARNINGS_METRIC_DEFINITIONS;
}

export interface HostProperty {
  id: string;
  title: string;
  location: string;
  price_per_night: number;
  status: string;
  draft_status: string;
  moderation_state: string;
  active_bookings: number;
  total_bookings: number;
  average_rating: number;
  review_count: number;
  images: string[];
  created_at: string;
}

/**
 * Returns the host's dashboard summary over one calendar-day window.
 *
 * Every figure is computed from the same parsed window and the definitions in
 * analytics/host-metrics, so these numbers match the earnings view and export
 * for the same dates. The metadata states the window, timezone, currency, and
 * the basis of each figure.
 */
export async function getHostDashboardSummary(
  hostId: string,
  period: HostDashboardPeriod = {},
  currency: string = 'USDC',
): Promise<ServiceResponse<HostDashboardSummary>> {
  if (!hostId) return { success: false, error: 'hostId is required' };

  const parsed = parseDateRange({
    from: period.from,
    to: period.to,
    days: period.days,
    timezone: period.timezone,
  });
  if (!parsed.success) return { success: false, error: parsed.error };
  const meta = parsed.data.meta;

  const metadata: HostDashboardMetadata = {
    window: meta,
    currency,
    bases: {
      total_revenue: 'booking_created_at',
      net_revenue: 'booking_created_at',
      pending_payout: 'booking_created_at',
      disputed_balance: 'booking_created_at',
      available_balance: 'ledger_entry_created_at',
    },
    definitions: EARNINGS_METRIC_DEFINITIONS,
  };

  const { data: properties, error: propError } = await supabase
    .from('properties')
    .select('id')
    .eq('owner_id', hostId);

  if (propError) return { success: false, error: propError.message };

  const propertyIds = (properties ?? []).map((p: { id: string }) => p.id);
  const total_properties = propertyIds.length;

  if (total_properties === 0) {
    return {
      success: true,
      data: {
        total_properties: 0,
        active_bookings: 0,
        upcoming_reservations: 0,
        total_revenue: 0,
        net_revenue: 0,
        available_balance: 0,
        pending_payout: 0,
        disputed_balance: 0,
        metadata,
      },
    };
  }

  // Stays are calendar dates, so overlap is checked on YYYY-MM-DD strings.
  // Active: a Confirmed stay that overlaps [from, to] (check_out > from, check_in <= to).
  const { count: activeCount } = await supabase
    .from('bookings')
    .select('id', { count: 'exact', head: true })
    .in('property_id', propertyIds)
    .eq('status', 'Confirmed')
    .gt('check_out', meta.from)
    .lte('check_in', meta.to);

  // Upcoming: a Confirmed stay that starts inside [from, to].
  const { count: upcomingCount } = await supabase
    .from('bookings')
    .select('id', { count: 'exact', head: true })
    .in('property_id', propertyIds)
    .eq('status', 'Confirmed')
    .gte('check_in', meta.from)
    .lte('check_in', meta.to);

  // Booking basis: bookings created inside the window, via the shared aggregation.
  const { data: rows, error: rowsError } = await supabase
    .from('bookings')
    .select('total_price, status, created_at')
    .in('property_id', propertyIds)
    .gte('created_at', meta.start)
    .lt('created_at', meta.end);
  if (rowsError) return { success: false, error: rowsError.message };
  const aggregate = summarizeBookings((rows ?? []) as BookingFact[], meta);

  // Ledger basis: settled activity inside the same window, for the withdrawable figure.
  const breakdown = await getHostLedgerBalanceBreakdown(hostId, {
    from: meta.start,
    to: meta.toInclusive,
  });
  const ledger = breakdown.success && breakdown.data ? breakdown.data : null;
  const availableBalance = ledger
    ? Math.round((ledger.net - ledger.paid_out - aggregate.disputed) * 100) / 100
    : 0;

  return {
    success: true,
    data: {
      total_properties,
      active_bookings: activeCount ?? 0,
      upcoming_reservations: upcomingCount ?? 0,
      total_revenue: aggregate.gross,
      net_revenue: aggregate.net,
      available_balance: availableBalance,
      pending_payout: aggregate.pending,
      disputed_balance: aggregate.disputed,
      metadata,
    },
  };
}

/**
 * Returns the host's properties enriched with booking counts and ratings.
 * Supports optional `status` filter and `search` (title ilike) query.
 */
export async function getHostProperties(
  hostId: string,
  page = 1,
  limit = 20,
  status = '',
  search = '',
): Promise<ServiceResponse<{ properties: HostProperty[]; total: number }>> {
  const offset = (page - 1) * limit;

  let query = supabase
    .from('properties')
    .select(
      'id, title, city, country, price_per_night, status, draft_status, moderation_state, images, average_rating, review_count, created_at',
      { count: 'exact' },
    )
    .eq('owner_id', hostId)
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (status) {
    query = query.eq('status', status);
  }
  if (search) {
    query = query.ilike('title', `%${search}%`);
  }

  const { data, error, count } = await query;

  if (error) return { success: false, error: error.message };

  const propertyRows = (data ?? []) as Array<{
    id: string;
    title: string;
    city: string | null;
    country: string | null;
    price_per_night: number;
    status: string;
    draft_status: string | null;
    moderation_state: string | null;
    images: string[] | null;
    average_rating: number | null;
    review_count: number | null;
    created_at: string;
  }>;

  if (propertyRows.length === 0) {
    return { success: true, data: { properties: [], total: count ?? 0 } };
  }

  const propertyIds = propertyRows.map((p) => p.id);

  // Active booking counts per property
  const { data: bookingData } = await supabase
    .from('bookings')
    .select('property_id, status')
    .in('property_id', propertyIds)
    .not('status', 'eq', 'Cancelled');

  const bookingsByProp: Record<string, { total: number; active: number }> = {};
  for (const b of (bookingData ?? []) as Array<{ property_id: string; status: string }>) {
    if (!bookingsByProp[b.property_id]) {
      bookingsByProp[b.property_id] = { total: 0, active: 0 };
    }
    bookingsByProp[b.property_id].total++;
    if (b.status === 'Confirmed') bookingsByProp[b.property_id].active++;
  }

  const properties: HostProperty[] = propertyRows.map((p) => ({
    id: p.id,
    title: p.title,
    location: [p.city, p.country].filter(Boolean).join(', '),
    price_per_night: p.price_per_night ?? 0,
    status: p.status ?? 'draft',
    draft_status: p.draft_status ?? '',
    moderation_state: p.moderation_state ?? '',
    active_bookings: bookingsByProp[p.id]?.active ?? 0,
    total_bookings: bookingsByProp[p.id]?.total ?? 0,
    average_rating: p.average_rating ?? 0,
    review_count: p.review_count ?? 0,
    images: p.images ?? [],
    created_at: p.created_at,
  }));

  return { success: true, data: { properties, total: count ?? 0 } };
}

/**
 * Update the published/unpublished/draft status of a property.
 * Only the owner can update their property status.
 */
export async function updatePropertyStatus(
  propertyId: string,
  ownerId: string,
  status: 'draft' | 'published' | 'unpublished',
): Promise<ServiceResponse<{ id: string; status: string }>> {
  // Verify ownership
  const { data: property, error: propError } = await supabase
    .from('properties')
    .select('owner_id')
    .eq('id', propertyId)
    .single();

  if (propError || !property) return { success: false, error: 'Property not found' };
  if ((property as { owner_id: string }).owner_id !== ownerId) {
    return { success: false, error: 'Forbidden: you do not own this property' };
  }

  const { data, error } = await supabase
    .from('properties')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('id', propertyId)
    .select('id, status')
    .single();

  if (error) return { success: false, error: error.message };
  return { success: true, data: data as { id: string; status: string } };
}
