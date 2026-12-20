/**
 * Property service — business logic layer between the property controller
 * and Supabase / blockchain clients.
 *
 * All functions return a ServiceResponse so controllers stay thin and
 * error handling is consistent.
 */

import { randomUUID } from 'node:crypto';
import { supabase } from '@/config/supabase.js';
import * as cache from './cache.service.js';
import type { ServiceResponse } from './index.js';
import type { PaginatedResult } from '../types/pagination.js';
import { buildSearchOrderClauses } from '../utils/searchSort.js';
import { executePaginatedQuery } from '../utils/pagination.js';
import { CANONICAL_AMENITIES } from '@/types/amenities.js';
import { sanitizeLongText, sanitizeShortText } from '@/utils/sanitize.js';
import { generateSlug } from '@/utils/slug.js';
import { ACTIVE_BOOKING_STATUSES } from '@/utils/bookingStatus.js';

export interface PropertyImage {
  id: string;
  url: string;
  is_primary?: boolean;
  display_order?: number;
}

const TTL_ALL = 60;
const TTL_ONE = 300;
const TTL_FEATURED = 120;

/** Postgres unique_violation: the slug unique index rejected an insert. */
const UNIQUE_VIOLATION = '23505';
/** Fresh ids to try when a generated slug collides before giving up. */
const SLUG_INSERT_ATTEMPTS = 3;

// ─── Guest capacity rules ─────────────────────────────────────────────────────

/**
 * Guest-count bounds shared by listing creation, listing updates, search
 * filters, quote calculation, and booking creation (#944).
 *
 * A listing's `max_guests` must be an integer within [MIN_GUESTS, MAX_GUESTS].
 * A booking's guest count must be an integer within [MIN_GUESTS, listing.max_guests].
 * Keeping these in one place guarantees search and booking agree on the maximum
 * for every listing.
 */
export const MIN_GUESTS = 1;
export const MAX_GUESTS = 50;

/**
 * Validate a stored/requested listing capacity (`max_guests`).
 *
 * @returns An error message for the first violation, or null when valid.
 */
export function validateMaxGuests(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return 'max_guests must be an integer';
  }
  if (value < MIN_GUESTS) {
    return `max_guests must be at least ${MIN_GUESTS}`;
  }
  if (value > MAX_GUESTS) {
    return `max_guests must be at most ${MAX_GUESTS}`;
  }
  return null;
}

/**
 * Validate a requested guest count against a listing's current capacity.
 *
 * Used by search filters, quote calculation, and booking creation so that all
 * three agree on the maximum for a given listing. A missing/invalid stored
 * capacity fails explicitly rather than defaulting to an unsafe value.
 *
 * @param guests      - Requested number of guests.
 * @param maxGuests   - The selected property's current `max_guests`.
 * @returns An error message for the first violation, or null when valid.
 */
export function validateGuestCount(
  guests: unknown,
  maxGuests: unknown,
): string | null {
  if (typeof guests !== 'number' || !Number.isInteger(guests)) {
    return 'guests must be an integer';
  }
  if (guests < MIN_GUESTS) {
    return `guests must be at least ${MIN_GUESTS}`;
  }
  // A listing with a missing or invalid stored capacity cannot be booked safely.
  const capacityError = validateMaxGuests(maxGuests);
  if (capacityError) {
    return `Listing capacity is invalid: ${capacityError}`;
  }
  if (guests > (maxGuests as number)) {
    return `guests must not exceed the listing capacity of ${maxGuests}`;
  }
  return null;
}

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Shape of a property row as stored in Supabase.
 * Extend this interface as columns are added to the `properties` table.
 */
export interface Property {
  id: string;
  owner_id?: string;
  title: string;
  /** Optimistic-concurrency token for moderation writes (see moderateProperty). */
  version?: number;
  description?: string;
  price_per_night?: number;
  status?: string;
  city?: string;
  country?: string;
  address?: string;
  bedrooms?: number;
  bathrooms?: number;
  max_guests?: number;
  amenities?: string[];
  images?: PropertyImage[];
  on_chain_id?: number;
  // Exact coordinates — redacted on public responses (see locationPrivacy.ts)
  latitude?: number | null;
  longitude?: number | null;
  // Property classification (migration 00028)
  property_type?: string;

  // House rules
  pets_allowed?: boolean;
  smoking_allowed?: boolean;
  events_allowed?: boolean;
  quiet_hours_start?: string | null;
  quiet_hours_end?: string | null;
  additional_rules?: string | null;
  // Denormalized rating aggregates
  average_rating?: number;
  review_count?: number;
  // Featured listing window (migration 00022)
  // A property is currently featured when featured_until > NOW()
  featured_until?: string | null;
  featured_weight?: number;
  // Human-readable URL slug (migration 00024)
  slug?: string;
  created_at?: string;
  updated_at?: string;
  // Soft-delete tombstone (migration 00032).
  // NULL = active listing. Non-null = removed by host.
  deleted_at?: string | null;
  // Draft status (migration 00060) — 'draft', 'active', 'archived'
  draft_status?: string;
  publish_at?: string | null;
  // Moderation visibility (migration 00065) — independent of deleted_at
  moderation_state?: 'visible' | 'hidden';
  moderation_updated_at?: string | null;
  moderation_reason?: string | null;
  moderation_updated_by?: string | null;
  // Stay rules that bookings are priced and validated against
  min_nights?: number;
  max_nights?: number | null;
  check_in_time?: string;
  check_out_time?: string;
}

/**
 * Public visibility rule shared by every discovery path (listing, slug, featured,
 * and search). A row is public only when it is not a host draft and is not hidden
 * by moderation. Soft-deleted rows are excluded separately by each caller.
 */
export function applyPublicVisibility<Q>(query: Q): Q {
  const filterable = query as unknown as PublicVisibilityFilterable;
  return filterable
    .or('draft_status.is.null,draft_status.neq.draft')
    .eq('moderation_state', 'visible') as unknown as Q;
}

/** Structural type for the chainable filter methods used by applyPublicVisibility. */
interface PublicVisibilityFilterable {
  or(filters: string): PublicVisibilityFilterable;
  eq(column: string, value: string): PublicVisibilityFilterable;
}

/**
 * In-memory counterpart of applyPublicVisibility, for rows already loaded.
 * Covers both the legacy `status = 'draft'` marker and the draft workflow column.
 */
export function isPubliclyReadable(property: Pick<Property, 'status' | 'draft_status' | 'moderation_state'>): boolean {
  return (
    property.status !== 'draft' &&
    property.draft_status !== 'draft' &&
    property.moderation_state !== 'hidden'
  );
}

/**
 * Maximum number of featured listings surfaced in a single response.
 * Enforced by getFeaturedProperties and searchPropertiesWithFeatured.
 */
export const FEATURED_CAP = 6;

/**
 * Returns true when a property is currently within its feature window.
 *
 * Delegates to the centralized {@link isFeaturedEligible} predicate so that
 * expiry, soft-delete, draft, and moderation-hidden rules are applied
 * consistently across every featured code path.  Accepts a minimal row that
 * only carries `featured_until` (and optionally the visibility fields), so the
 * pure-timestamp call sites in tests continue to work.
 */
export function isFeaturedNow(property: Pick<Property, 'featured_until' | 'status' | 'deleted_at' | 'draft_status' | 'moderation_state'>): boolean {
  return isFeaturedEligible(property);
}

/** Fields that are copied when duplicating a property. */
const DUPLICATE_FIELDS = [
  'title',
  'description',
  'price_per_night',
  'city',
  'country',
  'address',
  'bedrooms',
  'bathrooms',
  'max_guests',
  'amenities',
  'property_type',
  'pets_allowed',
  'smoking_allowed',
  'events_allowed',
  'quiet_hours_start',
  'quiet_hours_end',
  'additional_rules',
] as const;

/** Filters accepted by searchProperties. */
export interface PropertySearchFilters {
  city?: string;
  country?: string;
  min_price?: number;
  max_price?: number;
  bedrooms?: number;
  /** Minimum number of bathrooms (≥ filter). */
  min_bathrooms?: number;
  /** Filter by a single property type (exact match). */
  property_type?: string;
  status?: string;
  page?: number;
  pageSize?: number;
  limit?: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function validateAmenities(amenities: string[]): string | null {
  const invalid = amenities.filter(
    (a) => !(CANONICAL_AMENITIES as readonly string[]).includes(a),
  );
  if (invalid.length > 0) {
    return `Unknown amenities: ${invalid.join(', ')}. Allowed: ${CANONICAL_AMENITIES.join(', ')}`;
  }
  return null;
}

// ─── Service functions ────────────────────────────────────────────────────────

/**
 * Retrieve all active (non-soft-deleted) properties.
 */
export async function getAllProperties(page = 1, pageSize = 20): Promise<ServiceResponse<PaginatedResult<Property>>> {
  const query = applyPublicVisibility(
    supabase
      .from('properties')
      .select('*', { count: 'exact' })
      .is('deleted_at', null),
  ).order('created_at', { ascending: false });
  const response = await executePaginatedQuery(query, page, pageSize);
  if (response.error) return { success: false, error: response.error };
  return { success: true, data: response.result };
}

/**
 * Retrieve a single property by its Supabase row ID.
 *
 * Soft-deleted properties (deleted_at IS NOT NULL) are hidden from public reads.
 * Owners can still retrieve their own soft-deleted listings by passing their
 * user ID as `requesterId` and setting `includeDeleted: true`.
 *
 * Responses are cached in Redis with a TTL of {@link TTL_ONE} seconds.
 * Cache is bypassed when the requesting user is the owner of a draft/unpublished
 * listing so they always see their latest edits. Draft properties are never
 * written to the cache.
 *
 * @param id              - UUID of the property row.
 * @param requesterId     - Optional ID of the authenticated caller.
 * @param includeDeleted  - When true and the requester is the owner, soft-deleted
 *                          rows are returned. Defaults to false.
 */
export async function getPropertyById(
  id: string,
  requesterId?: string,
  includeDeleted = false,
): Promise<ServiceResponse<Property>> {
  if (!id) {
    return { success: false, error: 'Property ID is required' };
  }

  const cacheKey = `property:${id}`;
  // Only public rows are ever cached, so a cached hit is always safe to serve
  // to anyone. Owner-only rows (drafts, hidden listings) fall through to the DB.
  const cached = await cache.get<Property>(cacheKey);
  if (cached && isPubliclyReadable(cached)) {
    return { success: true, data: cached };
  }

  const { data, error } = await supabase
    .from('properties')
    .select('*')
    .eq('id', id)
    .single();

  if (error) {
    return { success: false, error: 'Property not found' };
  }

  const property = data as Property;
  const isOwner = !!requesterId && property.owner_id === requesterId;

  // Enforce soft-delete visibility: hide from anyone who isn't the owner
  // requesting their own deleted history.
  if (property.deleted_at && (!includeDeleted || !isOwner)) {
    return { success: false, error: 'Property not found' };
  }

  // Drafts and moderation-hidden listings are owner-only.
  if (!isOwner && !isPubliclyReadable(property)) {
    return { success: false, error: 'Property not found' };
  }

  const { data: imageRows, error: imageError } = await supabase
    .from('property_images')
    .select('id, url, is_primary, display_order')
    .eq('property_id', id)
    // Public and cacheable: only moderator-approved images are served here (#922).
    .eq('moderation_status', 'approved')
    .order('display_order', { ascending: true });

  if (!imageError && Array.isArray(imageRows)) {
    property.images = imageRows.map((row) => ({
      id: row.id,
      url: row.url,
      is_primary: row.is_primary,
      display_order: row.display_order,
    }));
  }

  // Drafts change frequently and are owner-only, and hidden or deleted listings
  // must not be served from the public cache key, so only public rows are cached.
  if (isPubliclyReadable(property) && !property.deleted_at) {
    await cache.set(cacheKey, property, TTL_ONE);
  }

  return { success: true, data: property };
}

/**
 * Create a new property record.
 *
 * @param payload - Property fields to insert. `title` is required.
 */
export async function createProperty(
  payload: Partial<Property>,
): Promise<ServiceResponse<Property>> {
  // Trim first so whitespace-only titles are caught by the truthiness guard (#419)
  const trimmedTitle = payload.title?.trim();
  if (!trimmedTitle) {
    return { success: false, error: 'Property title is required' };
  }

  if (payload.amenities && payload.amenities.length > 0) {
    const amenityError = validateAmenities(payload.amenities);
    if (amenityError) return { success: false, error: amenityError };
  }

  // Enforce the shared guest-capacity range at creation (#944).
  if (payload.max_guests !== undefined) {
    const guestError = validateMaxGuests(payload.max_guests);
    if (guestError) {
      return { success: false, error: guestError, statusCode: 400, field: 'max_guests' };
    }
  }

  // Sanitize user-generated text fields before storing
  const sanitized: Partial<Property> = {
    ...payload,
    title: sanitizeShortText(trimmedTitle, 255),
    description: payload.description ? sanitizeLongText(payload.description, 10_000) : undefined,
    additional_rules: payload.additional_rules
      ? sanitizeLongText(payload.additional_rules, 2_000)
      : undefined,
  };

  // Guard against titles that produce no valid slug (#418).
  // generateSlug falls back to "property-<suffix>" for empty bases, but a title
  // with no letters or digits at all is invalid. Non-Latin titles are allowed:
  // they get the "property" base plus the id suffix, which stays unique.
  if (!/[\p{L}\p{N}]/u.test(trimmedTitle)) {
    return { success: false, error: 'Property title must contain at least one letter or digit' };
  }

  // The slug is derived from the id, so choose the id first and write the row
  // once, with its slug. A separate follow-up UPDATE could fail and leave a
  // listing with no URL. If the slug collides with the unique index, draw a
  // fresh id and try again.
  let property: Property | null = null;
  let lastError: string | null = null;
  for (let attempt = 0; attempt < SLUG_INSERT_ATTEMPTS && !property; attempt++) {
    const id = randomUUID();
    const slug = generateSlug(trimmedTitle, payload.city, id);
    const { data, error } = await supabase
      .from('properties')
      .insert({ ...sanitized, id, slug })
      .select()
      .single();

    if (!error) {
      property = data as Property;
    } else if ((error as { code?: string }).code === UNIQUE_VIOLATION) {
      lastError = error.message;
    } else {
      return { success: false, error: error.message };
    }
  }

  if (!property) {
    return { success: false, error: lastError ?? 'Could not allocate a unique listing slug' };
  }

  await Promise.all([
    cache.del('properties:all'),
    cache.del('properties:featured'),
  ]);

  // Fan-out new-property notifications to the host's followers when the
  // property is published (status === 'available').  Fire-and-forget so
  // a notification failure never blocks the create response.
  if (property.status === 'available' && property.owner_id) {
    import('./notification.service.js').then(({ notifyHostFollowers }) => {
      notifyHostFollowers({
        propertyId:    property.id,
        propertyTitle: property.title,
        propertySlug:  property.slug ?? property.id,
        hostId:        property.owner_id!,
        hostName:      property.owner_id!, // caller may enrich via profile lookup
      }).catch((err) =>
        console.error('[createProperty] notifyHostFollowers failed:', err),
      );
    });

    // Notify tenants whose saved searches match this new listing.
    import('./savedSearch.service.js').then(({ notifyMatchingSavedSearches }) => {
      notifyMatchingSavedSearches(property).catch((err) =>
        console.error('[createProperty] notifyMatchingSavedSearches failed:', err),
      );
    });
  }

  return { success: true, data: property };
}

/**
 * Update an existing property record.
 *
 * @param id - UUID of the property row to update.
 * @param payload - Fields to update. At least one field must be provided.
 */
export async function updateProperty(
  id: string,
  payload: Partial<Property>,
  changedBy?: string,
  changeSource = 'host_edit',
  changeNotes?: string,
): Promise<ServiceResponse<Property>> {
  if (!id) {
    return { success: false, error: 'Property ID is required' };
  }

  if (Object.keys(payload).length === 0) {
    return { success: false, error: 'No fields provided for update' };
  }

  if (payload.amenities && payload.amenities.length > 0) {
    const amenityError = validateAmenities(payload.amenities);
    if (amenityError) return { success: false, error: amenityError };
  }

  // Enforce the shared guest-capacity range on update (#944).
  if (payload.max_guests !== undefined) {
    const guestError = validateMaxGuests(payload.max_guests);
    if (guestError) {
      return { success: false, error: guestError, statusCode: 400, field: 'max_guests' };
    }
  }

  // Sanitize user-generated text fields before storing
  // The slug is server-owned and immutable once set (migration 00072). Drop any
  // client-supplied value rather than letting the write fail.
  const { slug: _clientSlug, ...payloadWithoutSlug } = payload;
  const sanitized: Partial<Property> = { ...payloadWithoutSlug };
  if (payload.title !== undefined) {
    sanitized.title = sanitizeShortText(payload.title, 255);
  }
  if (payload.description !== undefined) {
    sanitized.description = sanitizeLongText(payload.description, 10_000);
  }
  if (payload.additional_rules !== undefined) {
    sanitized.additional_rules = sanitizeLongText(payload.additional_rules, 2_000);
  }

  // Fetch the current state before updating so we can diff for the version snapshot.
  const { data: beforeData } = await supabase
    .from('properties')
    .select('*')
    .eq('id', id)
    .single();

  const before = (beforeData as Property | null) ?? {};

  const { data, error } = await supabase
    .from('properties')
    .update(sanitized)
    .eq('id', id)
    .select()
    .single();

  if (error) {
    return { success: false, error: error.message };
  }

  const updated = data as Property;

  // If the property has no slug yet (legacy row), generate one now
  if (!updated.slug) {
    const slug = generateSlug(updated.title, updated.city, updated.id);
    const { error: slugErr } = await supabase
      .from('properties')
      .update({ slug })
      .eq('id', id);
    if (!slugErr) updated.slug = slug;
  }

  await Promise.all([
    cache.del(`property:${id}`),
    cache.del('properties:all'),
    cache.del('properties:featured'),
    // Status/visibility may have changed (pause, publish, hide, etc.); saved
    // wishlists must not keep serving stale listing details or actions (#972).
    invalidateWishlistCachesForProperty(id),
  ]);

  // Fan-out new-property notifications when a draft is published
  // (status transitions to 'available' in this update).
  const wasJustPublished =
    payload.status === 'available' && updated.status === 'available' && updated.owner_id;

  if (wasJustPublished) {
    import('./notification.service.js').then(({ notifyHostFollowers }) => {
      notifyHostFollowers({
        propertyId:    updated.id,
        propertyTitle: updated.title,
        propertySlug:  updated.slug ?? updated.id,
        hostId:        updated.owner_id!,
        hostName:      updated.owner_id!,
      }).catch((err) =>
        console.error('[updateProperty] notifyHostFollowers failed:', err),
      );
    });
  }

  // Re-run saved-search matching when a listing becomes available or changes in a
  // way a saved search can match on. Delivery rows keep each (search, listing)
  // pair to a single alert, so repeated edits do not resend.
  const becameAvailable =
    (before as Partial<Property>).status !== 'available' && updated.status === 'available';
  const matchFieldChanged = SAVED_SEARCH_MATCH_FIELDS.some((field) => payload[field] !== undefined);
  if (updated.status === 'available' && (becameAvailable || matchFieldChanged)) {
    import('./savedSearch.service.js').then(({ notifyMatchingSavedSearches }) => {
      notifyMatchingSavedSearches(updated).catch((err) =>
        console.error('[updateProperty] notifyMatchingSavedSearches failed:', err),
      );
    });
  }

  // Notify tenants with upcoming bookings when material fields changed.
  const materialChanges = buildPropertyChangeSummary(before as Partial<Property>, updated);
  if (materialChanges.length > 0) {
    import('./notification.service.js').then(({ notifyBookedTenantsOfPropertyChange }) => {
      notifyBookedTenantsOfPropertyChange({
        propertyId:    updated.id,
        propertyTitle: updated.title,
        propertySlug:  updated.slug ?? updated.id,
        bookingId:     '', // fan-out uses all upcoming bookings; individual IDs set inside
        checkIn:       '',
        checkOut:      '',
        changeSummary: materialChanges,
      }).catch((err) =>
        console.error('[updateProperty] notifyBookedTenantsOfPropertyChange failed:', err),
      );
    });
  }

  // Record a version snapshot when tracked fields changed.
  recordPropertyVersion(id, before, updated, changedBy, changeSource, changeNotes).catch((err) =>
    console.warn('[updateProperty] version record failed:', err),
  );

  return { success: true, data: updated };
}

// ─── Material-change detection ────────────────────────────────────────────────

/**
 * Fields whose change is material to an upcoming stay and should trigger a
 * tenant notification.  Cosmetic or administrative fields (e.g. slug, images,
 * average_rating, featured_until) are intentionally excluded.
 */
export const MATERIAL_PROPERTY_FIELDS = [
  // Location / access
  'address',
  'city',
  'country',
  // Stay policy
  'check_in_time',
  'check_out_time',
  'min_nights',
  'max_nights',
  'max_guests',
  // House rules
  'pets_allowed',
  'smoking_allowed',
  'events_allowed',
  'quiet_hours_start',
  'quiet_hours_end',
  'additional_rules',
  // Core offering
  'amenities',
] as const satisfies readonly (keyof Property)[];

export type MaterialPropertyField = (typeof MATERIAL_PROPERTY_FIELDS)[number];

/**
 * Compare `before` and `after` property snapshots and return a sanitised
 * summary of every material field that changed.
 *
 * The summary omits all private/internal fields (owner_id, on_chain_id, etc.)
 * so it is safe to embed directly in a notification payload.
 *
 * @returns An array of `{ field, before, after }` objects, empty when nothing material changed.
 */
export function buildPropertyChangeSummary(
  before: Partial<Property>,
  after: Partial<Property>,
): Array<{ field: MaterialPropertyField; before: unknown; after: unknown }> {
  const changes: Array<{ field: MaterialPropertyField; before: unknown; after: unknown }> = [];

  for (const field of MATERIAL_PROPERTY_FIELDS) {
    const a = JSON.stringify(before[field] ?? null);
    const b = JSON.stringify(after[field] ?? null);
    if (a !== b) {
      changes.push({ field, before: before[field] ?? null, after: after[field] ?? null });
    }
  }

  return changes;
}

/** Listing fields a saved search can match on. */
const SAVED_SEARCH_MATCH_FIELDS = [
  'title',
  'city',
  'country',
  'price_per_night',
  'bedrooms',
  'bathrooms',
  'max_guests',
  'amenities',
  'property_type',
] as const satisfies readonly (keyof Property)[];

/**
 * Soft-delete a property record by setting `deleted_at` to the current
 * timestamp. The row is preserved so historical bookings, reviews and on-chain
 * references continue to resolve. Lifecycle rules: docs/listing-lifecycle.md.
 *
 * Rules enforced here:
 *  - When `actor` is supplied (every HTTP caller), only the listing owner or an
 *    administrator may delete it.
 *  - A listing with reservations that still have unfinished obligations
 *    (Pending, Confirmed or Disputed, with check-out not yet passed) cannot be
 *    deleted. Returns code PROPERTY_HAS_ACTIVE_BOOKINGS (409).
 *  - Deletion is idempotent: deleting an already-deleted listing succeeds.
 *
 * The active-booking check runs again after the tombstone is written. If a
 * booking slipped in between the check and the write, the tombstone is rolled
 * back so the guest's reservation is never left on a hidden listing.
 *
 * @param id    - UUID of the property row to soft-delete.
 * @param actor - Authenticated caller. Omit only for trusted internal callers.
 */
export async function deleteProperty(
  id: string,
  actor?: { id: string; role?: string },
): Promise<ServiceResponse<void>> {
  if (!id) {
    return { success: false, error: 'Property ID is required' };
  }

  const { data: current, error: readError } = await supabase
    .from('properties')
    .select('id, owner_id, deleted_at')
    .eq('id', id)
    .maybeSingle();

  if (readError) {
    return { success: false, error: readError.message };
  }
  if (!current) {
    return { success: false, error: 'Property not found', statusCode: 404 };
  }

  const row = current as { owner_id: string; deleted_at: string | null };
  if (row.deleted_at) {
    return { success: true };
  }

  if (actor && actor.id !== row.owner_id && actor.role !== 'admin') {
    return {
      success: false,
      error: 'Forbidden: only the property owner or an administrator can delete this listing',
      statusCode: 403,
    };
  }

  const before = await findActiveReservations(id);
  if (!before.success) return { success: false, error: before.error };
  if (before.data!.length > 0) return activeBookingsRefusal();

  const deletedAt = new Date().toISOString();
  const { error } = await supabase
    .from('properties')
    .update({ deleted_at: deletedAt })
    .eq('id', id)
    .is('deleted_at', null);

  if (error) {
    return { success: false, error: error.message };
  }

  // Re-check now that the tombstone is visible to booking writes. A reservation
  // created in the gap is rolled back rather than left on a hidden listing.
  const after = await findActiveReservations(id);
  if (!after.success || after.data!.length > 0) {
    await supabase
      .from('properties')
      .update({ deleted_at: null })
      .eq('id', id)
      .eq('deleted_at', deletedAt);
    if (!after.success) return { success: false, error: after.error };
    return activeBookingsRefusal();
  }

  await invalidatePropertyCaches(id);
  return { success: true };
}

/** Bookings on a listing that still have unfinished obligations. */
async function findActiveReservations(
  propertyId: string,
): Promise<ServiceResponse<Array<{ id: string }>>> {
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from('bookings')
    .select('id')
    .eq('property_id', propertyId)
    .in('status', [...ACTIVE_BOOKING_STATUSES])
    .gte('check_out', today)
    .limit(1);

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as Array<{ id: string }> };
}

function activeBookingsRefusal(): ServiceResponse<void> {
  return {
    success: false,
    error: 'Cannot delete a listing with active bookings. Cancel or complete them first.',
    statusCode: 409,
    conflict: true,
    code: 'PROPERTY_HAS_ACTIVE_BOOKINGS',
  };
}

/**
 * Clear every cache entry that can still serve a deleted listing, including
 * the wishlist caches of every user who saved it (#972). Wishlist pages must
 * not keep serving stale listing details or actions after a status change.
 */
async function invalidatePropertyCaches(propertyId: string): Promise<void> {
  await Promise.all([
    cache.del(`property:${propertyId}`),
    cache.del('properties:all'),
    cache.del('properties:featured'),
    // Featured results are cached per cap (properties:featured:<n>), which the
    // bare key above does not reach. Without this a deleted listing can stay
    // featured until the TTL expires.
    ...Array.from({ length: FEATURED_CAP }, (_, i) =>
      cache.del(`properties:featured:${i + 1}`),
    ),
    invalidateWishlistCachesForProperty(propertyId),
  ]);
}

/**
 * Invalidate the wishlist cache of every user who has saved the given property.
 *
 * Called after any status transition that can change whether a saved listing
 * is still accessible (soft delete, pause, moderation hide/unhide, restore,
 * visibility change). Failures are logged and swallowed so cache hygiene never
 * blocks the underlying status write.
 */
async function invalidateWishlistCachesForProperty(propertyId: string): Promise<void> {
  try {
    const { data, error } = await supabase
      .from('wishlists')
      .select('user_id')
      .eq('property_id', propertyId);

    if (error) {
      console.warn('[invalidateWishlistCachesForProperty] lookup failed:', error.message);
      return;
    }

    const userIds = [
      ...new Set(
        ((data ?? []) as Array<{ user_id: string | null }>)
          .map((row) => row.user_id)
          .filter((id): id is string => !!id),
      ),
    ];

    if (userIds.length === 0) return;

    await Promise.all(
      userIds.flatMap((userId) => [
        cache.del(`wishlist:${userId}`),
        cache.del(`wishlist:${userId}:count`),
      ]),
    );
  } catch (err) {
    console.warn('[invalidateWishlistCachesForProperty] failed:', err);
  }
}

/**
 * Retrieve a single active (non-soft-deleted) property by its URL slug.
 *
 * The slug uniquely identifies a property (see migration 00024).
 * Results are cached on the same `property:{id}` key as `getPropertyById`
 * so the two lookups share the same cache entry.
 *
 * @param slug - The URL slug (e.g. "cozy-loft-downtown-paris-a1b2c3").
 */
export async function getPropertyBySlug(
  slug: string,
): Promise<ServiceResponse<Property>> {
  if (!slug) {
    return { success: false, error: 'Slug is required' };
  }

  const { data, error } = await applyPublicVisibility(
    supabase
      .from('properties')
      .select('*')
      .eq('slug', slug)
      .is('deleted_at', null),
  ).single();

  if (error) {
    return { success: false, error: 'Property not found' };
  }

  const property = data as Property;

  // Warm the id-based cache entry so subsequent id lookups are fast
  if (isPubliclyReadable(property)) {
    await cache.set(`property:${property.id}`, property, TTL_ONE);
  }

  return { success: true, data: property };
}

export async function getFeaturedProperties(
  limit = FEATURED_CAP,
): Promise<ServiceResponse<Property[]>> {
  const cap = Math.min(limit, FEATURED_CAP);
  const cacheKey = `properties:featured:${cap}`;
  const cached = await cache.get<Property[]>(cacheKey);
  if (cached) return { success: true, data: cached };

  const now = new Date().toISOString();

  const { data, error } = await applyPublicVisibility(
    supabase
      .from('properties')
      .select('*')
      .eq('status', 'available')
      .is('deleted_at', null)
      .not('featured_until', 'is', null)
      .gt('featured_until', now),
  )
    .order('featured_weight', { ascending: false })
    .order('featured_until', { ascending: false })
    .limit(cap);

  if (error) return { success: false, error: error.message };

  const properties = (data ?? []) as Property[];
  // Bound the cache TTL to the soonest promotion expiry so the cache can never
  // outlive a featured window — an expired promotion is dropped on the next
  // read rather than served stale for the full TTL.
  const ttlSeconds = Math.max(
    1,
    Math.round(featuredExpiryTtlMs(properties, TTL_FEATURED * 1000) / 1000),
  );
  await cache.set(cacheKey, properties, ttlSeconds);
  return { success: true, data: properties };
}

/**
 * Mark a property as featured until the given timestamp.
 *
 * Admin-only.  The caller is responsible for verifying the requester has
 * admin privileges before calling this function.
 *
 * @param propertyId   - UUID of the property to feature.
 * @param featuredUntil - ISO 8601 datetime string; must be in the future.
 * @param weight        - Optional ordering tiebreaker (default 0).
 */
export async function setFeatured(
  propertyId: string,
  featuredUntil: string,
  weight = 0,
): Promise<ServiceResponse<Property>> {
  if (!propertyId) {
    return { success: false, error: 'Property ID is required' };
  }

  const until = new Date(featuredUntil);
  if (Number.isNaN(until.getTime())) {
    return { success: false, error: 'featuredUntil must be a valid ISO 8601 datetime' };
  }
  if (until <= new Date()) {
    return { success: false, error: 'featuredUntil must be a future date' };
  }

  const { data, error } = await supabase
    .from('properties')
    .update({
      featured_until: until.toISOString(),
      featured_weight: weight,
    })
    .eq('id', propertyId)
    .select()
    .single();

  if (error) {
    return { success: false, error: error.message };
  }

  // Bust all featured-cap variants and the individual property cache
  await Promise.all([
    cache.del(`property:${propertyId}`),
    cache.del('properties:featured'),
    ...Array.from({ length: FEATURED_CAP }, (_, i) =>
      cache.del(`properties:featured:${i + 1}`),
    ),
    invalidateWishlistCachesForProperty(propertyId),
  ]);

  return { success: true, data: data as Property };
}

/**
 * Remove the featured status from a property immediately.
 *
 * Admin-only.  Sets featured_until to NULL and featured_weight to 0.
 *
 * @param propertyId - UUID of the property to unfeature.
 */
export async function clearFeatured(
  propertyId: string,
): Promise<ServiceResponse<Property>> {
  if (!propertyId) {
    return { success: false, error: 'Property ID is required' };
  }

  const { data, error } = await supabase
    .from('properties')
    .update({ featured_until: null, featured_weight: 0 })
    .eq('id', propertyId)
    .select()
    .single();

  if (error) {
    return { success: false, error: error.message };
  }

  await Promise.all([
    cache.del(`property:${propertyId}`),
    cache.del('properties:featured'),
    ...Array.from({ length: FEATURED_CAP }, (_, i) =>
      cache.del(`properties:featured:${i + 1}`),
    ),
    invalidateWishlistCachesForProperty(propertyId),
  ]);

  return { success: true, data: data as Property };
}

export async function searchProperties(
  filters: PropertySearchFilters,
): Promise<ServiceResponse<PaginatedResult<Property>>> {
  const page = Math.max(filters.page ?? 1, 1);
  const pageSize = Math.min(filters.pageSize ?? filters.limit ?? 20, 100);
  let query = applyPublicVisibility(
    supabase.from('properties').select('*', { count: 'exact' }).is('deleted_at', null),
  );

  if (filters.city) {
    query = query.ilike('city', `%${filters.city}%`);
  }

  if (filters.country) {
    query = query.ilike('country', `%${filters.country}%`);
  }

  if (filters.min_price !== undefined) {
    query = query.gte('price_per_night', filters.min_price);
  }

  if (filters.max_price !== undefined) {
    query = query.lte('price_per_night', filters.max_price);
  }

  if (filters.bedrooms !== undefined) {
    query = query.gte('bedrooms', filters.bedrooms);
  }

  if (filters.min_bathrooms !== undefined) {
    query = query.gte('bathrooms', filters.min_bathrooms);
  }

  if (filters.property_type) {
    query = query.eq('property_type', filters.property_type);
  }

  if (filters.status) {
    query = query.eq('status', filters.status);
  }

  query = query.order('created_at', { ascending: false });

  const response = await executePaginatedQuery(query, page, pageSize);
  if (response.error) return { success: false, error: response.error };
  return { success: true, data: response.result };
}

export interface AdvancedSearchFilters extends PropertySearchFilters {
  query?: string;
  amenities?: string[];
  /**
   * Filter by one or more property types (set membership — OR logic).
   * Values must match the constraint in migration 00028:
   * Apartment | House | Villa | Condo | Studio | Room | Townhouse | Cabin | Loft | Boat
   */
  property_types?: string[];
  /** Minimum number of bathrooms (≥ filter). */
  min_bathrooms?: number;
  latitude?: number;
  longitude?: number;
  radius_km?: number;
  /** Bounding-box search (used by map viewport queries) */
  bounds?: { north: number; south: number; east: number; west: number };
  checkIn?: string;
  checkOut?: string;
  guests?: number;
  sortBy?: 'price_asc' | 'price_desc' | 'distance' | 'rating' | 'newest' | 'relevance';
  page?: number;
  limit?: number;
}

export interface SearchResult {
  id: string;
  title: string;
  price_per_night?: number;
  city?: string;
  country?: string;
  bedrooms?: number;
  bathrooms?: number;
  property_type?: string;
  amenities?: string[];
  images?: string[];
  slug?: string;
  distance_km?: number;
  /** Denormalized average rating from the properties table */
  rating?: number;
  review_count?: number;
  is_featured?: boolean;
  latitude?: number;
  longitude?: number;
  created_at?: string;
}

export interface SearchPageResult {
  data: SearchResult[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
}

/**
 * Advanced property search with full-text search, availability filtering,
 * sorting, and offset pagination.
 *
 * Date-range availability: when checkIn + checkOut are provided, properties
 * that have any active booking (non-cancelled) overlapping those dates are
 * excluded from the result set via a NOT IN sub-query.
 */
export async function advancedSearch(
  filters: AdvancedSearchFilters,
): Promise<ServiceResponse<SearchPageResult>> {
  // Skip cache when date filters are present — availability is real-time
  const cacheKey = (!filters.checkIn && !filters.checkOut)
    ? `search:${JSON.stringify(filters)}`
    : null;

  if (cacheKey) {
    const cached = await cache.get<SearchPageResult>(cacheKey);
    if (cached) return { success: true, data: cached };
  }

  // Validate the requested guest count up front so search and booking agree on
  // the same range (#944). An out-of-range value fails explicitly rather than
  // silently returning no results.
  if (filters.guests !== undefined) {
    if (typeof filters.guests !== 'number' || !Number.isInteger(filters.guests)) {
      return { success: false, error: 'guests must be an integer', statusCode: 400, field: 'guests' };
    }
    if (filters.guests < MIN_GUESTS) {
      return {
        success: false,
        error: `guests must be at least ${MIN_GUESTS}`,
        statusCode: 400,
        field: 'guests',
      };
    }
    if (filters.guests > MAX_GUESTS) {
      return {
        success: false,
        error: `guests must be at most ${MAX_GUESTS}`,
        statusCode: 400,
        field: 'guests',
      };
    }
  }

  const limit = Math.min(filters.limit || 20, 100);
  const page = Math.max(filters.page || 1, 1);

  // ── 1. Resolve IDs to exclude based on date-range availability ──────────
  let excludedPropertyIds: string[] = [];

  if (filters.checkIn && filters.checkOut) {
    const { data: bookedRows } = await supabase
      .from('bookings')
      .select('property_id')
      .in('status', [...ACTIVE_BOOKING_STATUSES])
      .lt('check_in', filters.checkOut)
      .gt('check_out', filters.checkIn);

    if (bookedRows && bookedRows.length > 0) {
      excludedPropertyIds = [
        ...new Set((bookedRows as { property_id: string }[]).map((r) => r.property_id)),
      ];
    }

    // Also exclude properties that have a blocked availability_range overlapping the dates
    const { data: blockedRows } = await supabase
      .from('availability_ranges')
      .select('property_id')
      .eq('is_available', false)
      .lt('start_date', filters.checkOut)
      .gt('end_date', filters.checkIn);

    if (blockedRows && blockedRows.length > 0) {
      const blockedIds = (blockedRows as { property_id: string }[]).map((r) => r.property_id);
      excludedPropertyIds = [...new Set([...excludedPropertyIds, ...blockedIds])];
    }
  }

  // ── 2. Build the base query ────────────────────────────────────────────────
  // We run two parallel queries: one for total count, one for page data.
  const buildQuery = (forCount: boolean) => {
    let q = forCount
      ? supabase.from('properties').select('id', { count: 'exact', head: true })
      : supabase.from('properties').select('*');

    // Always exclude soft-deleted, draft, and moderation-hidden listings from public search
    q = applyPublicVisibility(q.is('deleted_at', null));

    // Full-text search on title/description
    if (filters.query) {
      const tsQuery = toTsQuery(filters.query);
      if (tsQuery) {
        q = q.textSearch('search_vector', tsQuery, { config: 'english' });
      }
    }

    // Location filters
    if (filters.city) q = q.ilike('city', `%${filters.city}%`);
    if (filters.country) q = q.ilike('country', `%${filters.country}%`);

    // Bounding-box filter (map viewport)
    if (filters.bounds) {
      const { north, south, east, west } = filters.bounds;
      q = q
        .gte('latitude', south)
        .lte('latitude', north)
        .gte('longitude', west)
        .lte('longitude', east);
    }

    // Bathroom filter (minimum bathrooms)
    if (filters.min_bathrooms !== undefined) q = q.gte('bathrooms', filters.min_bathrooms);

    // Property type filter (set membership — OR across supplied values)
    if (filters.property_types && filters.property_types.length > 0) {
      // Supabase .in() generates a SQL `column IN (v1, v2, ...)` clause which
      // uses the idx_properties_property_type index on low-cardinality values.
      q = q.in('property_type', filters.property_types);
    } else if (filters.property_type) {
      // Single-value convenience path (from simple searchProperties call)
      q = q.eq('property_type', filters.property_type);
    }

    // Bedroom filter
    if (filters.bedrooms !== undefined) q = q.gte('bedrooms', filters.bedrooms);

    // Guest capacity — must match the booking rule (#944). A listing qualifies
    // only when its stored capacity is at least the requested guest count.
    if (filters.guests !== undefined) {
      q = q.gte('max_guests', filters.guests);
    }

    // Amenities — must contain all requested amenities
    if (filters.amenities && filters.amenities.length > 0) {
      q = q.contains('amenities', filters.amenities);
    }

    // Status
    if (filters.status) q = q.eq('status', filters.status);
    else q = q.eq('status', 'available');

    // Exclude unavailable properties (booked / blocked dates)
    if (excludedPropertyIds.length > 0) {
      q = q.not('id', 'in', `(${excludedPropertyIds.map((id) => `"${id}"`).join(',')})`);
    }

    return q;
  };

  // ── 3. Run count + data queries in parallel ───────────────────────────────
  const countQuery = buildQuery(true);
  let dataQuery = buildQuery(false);

  // Sorting (ends with `id` so pages are stable when sort keys tie)
  const sortBy = filters.sortBy || 'newest';
  for (const clause of buildSearchOrderClauses(sortBy)) {
    dataQuery = dataQuery.order(clause.column, clause.options);
  }

  // Pagination
  const from = (page - 1) * limit;
  dataQuery = dataQuery.range(from, from + limit - 1);

  const [countResult, dataResult] = await Promise.all([countQuery, dataQuery]);

  if (dataResult.error) {
    return { success: false, error: dataResult.error.message };
  }

  const total = (countResult as { count?: number | null }).count ?? 0;
  let properties = (dataResult.data ?? []) as Property[];

  // ── 4. Post-query: distance sort using in-memory haversine (fallback) ─────
  if (
    sortBy === 'distance' &&
    filters.latitude !== undefined &&
    filters.longitude !== undefined
  ) {
    const lat0 = filters.latitude;
    const lng0 = filters.longitude;
    const toRad = (d: number) => (d * Math.PI) / 180;
    const haversine = (lat: number, lng: number) => {
      const R = 6371;
      const dLat = toRad(lat - lat0);
      const dLng = toRad(lng - lng0);
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat0)) * Math.cos(toRad(lat)) * Math.sin(dLng / 2) ** 2;
      return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    };

    // Filter by radius_km if provided, then sort
    const withDist = properties
      .filter((p) => {
        if (p.latitude == null || p.longitude == null) return false;
        if (filters.radius_km === undefined) return true;
        return haversine(p.latitude, p.longitude) <= filters.radius_km;
      })
      .map((p) => ({
        property: p,
        dist: p.latitude != null && p.longitude != null
          ? haversine(p.latitude, p.longitude)
          : Infinity,
      }));

    withDist.sort((a, b) => a.dist - b.dist);

    const results: SearchResult[] = withDist.map(({ property: p, dist }) => ({
      id: p.id,
      title: p.title,
      price_per_night: p.price_per_night,
      city: p.city,
      country: p.country,
      bedrooms: p.bedrooms,
      max_guests: p.max_guests,
      amenities: p.amenities,
      images: p.images,
      slug: p.slug,
      latitude: p.latitude ?? undefined,
      longitude: p.longitude ?? undefined,
      rating: p.average_rating ?? 0,
      review_count: p.review_count ?? 0,
      distance_km: Math.round(dist * 10) / 10,
      // Badge derives from the centralized eligibility predicate so an expired
      // or ineligible listing is never shown as featured.
      is_featured: isFeaturedEligible(p),
      created_at: p.created_at,
    }));

    const pageResult: SearchPageResult = {
      data: results,
      total,
      page,
      limit,
      hasMore: from + properties.length < total,
    };

    if (cacheKey) await cache.set(cacheKey, pageResult, 60);
    return { success: true, data: pageResult };
  }

  // ── 4b. Post-query: relevance sort using weighted field scoring ───────────
  // Mirrors the tsvector weights (A=title, B=city, C=description, D=amenities)
  // so results match what ts_rank_cd would return for the same query.
  if (sortBy === 'relevance' && filters.query && properties.length > 0) {
    const terms = filters.query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/[^a-z0-9_-]/g, ''))
      .filter(Boolean);

    if (terms.length > 0) {
      const score = (p: Property): number => {
        let s = 0;
        const title = (p.title ?? '').toLowerCase();
        const city = (p.city ?? '').toLowerCase();
        const desc = (p.description ?? '').toLowerCase();
        const amenities = (p.amenities ?? []).join(' ').toLowerCase();

        for (const t of terms) {
          if (title.includes(t)) s += 4;   // weight A
          if (city.includes(t)) s += 3;    // weight B
          if (desc.includes(t)) s += 2;    // weight C
          if (amenities.includes(t)) s += 1; // weight D
        }
        return s;
      };

      properties.sort((a, b) => score(b) - score(a));
    }
  }

  // ── 5. Map to SearchResult ─────────────────────────────────────────────────
  const results: SearchResult[] = properties.map((p) => ({
    id: p.id,
    title: p.title,
    price_per_night: p.price_per_night,
    city: p.city,
    country: p.country,
    bedrooms: p.bedrooms,
    bathrooms: p.bathrooms,
    property_type: p.property_type,
    amenities: p.amenities,
    images: p.images,
    slug: p.slug,
    latitude: p.latitude ?? undefined,
    longitude: p.longitude ?? undefined,
    rating: p.average_rating ?? 0,
    review_count: p.review_count ?? 0,
    // Badge derives from the centralized eligibility predicate so an expired
    // or ineligible listing is never shown as featured.
    is_featured: isFeaturedEligible(p),
    created_at: p.created_at,
  }));

  const pageResult: SearchPageResult = {
    data: results,
    total,
    page,
    limit,
    hasMore: from + results.length < total,
  };

  if (cacheKey) await cache.set(cacheKey, pageResult, 60);
  return { success: true, data: pageResult };
}

/**
 * Convert a free-text search string into a safe PostgreSQL tsquery expression.
 *
 * All characters that have special meaning in tsquery syntax (`&`, `|`, `!`,
 * `(`, `)`, `:`, `*`, `'`, `\`) as well as every non-alphanumeric character
 * are stripped from each token before it is appended with the prefix-match
 * operator (`:*`).  This guarantees that user input can never alter the query
 * structure or produce a database syntax error.
 *
 * Exported so it can be unit-tested in isolation.
 */
export function toTsQuery(input: string): string {
  const tokens = input
    .toLowerCase()
    .split(/\s+/)
    // Keep only plain alphanumeric characters — strip everything else,
    // including all PostgreSQL tsquery operators (&, |, !, (, ), :, *, ', \).
    .map((t) => t.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);

  if (tokens.length === 0) return '';
  return tokens.map((t) => `${t}:*`).join(' & ');
}

// ─── Historical / internal reads ─────────────────────────────────────────────

/**
 * Resolve minimal property data (id, title, slug) for use in historical
 * contexts such as review displays, booking receipts, and audit trails.
 *
 * Unlike `getPropertyById`, this function returns soft-deleted rows so that
 * historical records remain complete even after a host removes a listing.
 * It intentionally returns ONLY non-sensitive fields to avoid leaking data
 * from listings that are no longer publicly visible.
 *
 * @param id - UUID of the property row.
 */
export async function getPropertyForReview(
  id: string,
): Promise<ServiceResponse<Pick<Property, 'id' | 'title' | 'slug' | 'deleted_at'>>> {
  if (!id) {
    return { success: false, error: 'Property ID is required' };
  }

  const { data, error } = await supabase
    .from('properties')
    .select('id, title, slug, deleted_at')
    .eq('id', id)
    .single();

  if (error) {
    return { success: false, error: 'Property not found' };
  }

  return {
    success: true,
    data: data as Pick<Property, 'id' | 'title' | 'slug' | 'deleted_at'>,
  };
}

// ─── Duplicate ────────────────────────────────────────────────────────────────

export interface DuplicatePropertyOptions {
  /** When true the original's image URLs are copied to the draft. Defaults to false. */
  copyImages?: boolean;
}

/**
 * Duplicate an existing property into a new 'draft' record owned by the same host.
 *
 * Copied: title (+' (Copy)'), description, pricing, location, capacity, amenities,
 *         house rules, and optionally images.
 * NOT copied: bookings, reviews, availability ranges, on_chain_id.
 *
 * @param propertyId  - UUID of the source property.
 * @param requesterId - ID of the user making the request (must be the owner).
 * @param options     - Optional flags (copyImages).
 */
export async function duplicateProperty(
  propertyId: string,
  requesterId: string,
  options: DuplicatePropertyOptions = {},
): Promise<ServiceResponse<Property>> {
  if (!propertyId) {
    return { success: false, error: 'Property ID is required' };
  }

  // Fetch source
  const { data: source, error: fetchError } = await supabase
    .from('properties')
    .select('*')
    .eq('id', propertyId)
    .single();

  if (fetchError || !source) {
    return { success: false, error: 'Property not found' };
  }

  const src = source as Property;

  // Ownership check
  if (src.owner_id !== requesterId) {
    return { success: false, error: 'Forbidden: you do not own this property' };
  }

  // Cannot duplicate a soft-deleted listing
  if (src.deleted_at) {
    return { success: false, error: 'Cannot duplicate a deleted property' };
  }

  // Build the clone payload from the allow-list
  const clone: Partial<Property> = {};
  for (const field of DUPLICATE_FIELDS) {
    if (src[field] !== undefined) {
      (clone as Record<string, unknown>)[field] = src[field];
    }
  }

  // Mark as draft and suffix the title
  clone.owner_id = requesterId;
  clone.status = 'draft';
  clone.title = `${src.title} (Copy)`;
  // on_chain_id intentionally excluded — draft is not on-chain

  if (options.copyImages && Array.isArray(src.images)) {
    clone.images = [...src.images];
  } else {
    clone.images = [];
  }

  const { data: newProperty, error: insertError } = await supabase
    .from('properties')
    .insert(clone)
    .select()
    .single();

  if (insertError) {
    return { success: false, error: insertError.message };
  }

  // Bust list caches so the draft shows up for the owner
  await Promise.all([
    cache.del('properties:all'),
    cache.del('properties:featured'),
  ]);

  return { success: true, data: newProperty as Property };
}

// ─── Draft Management ─────────────────────────────────────────────────────────

/**
 * Create a draft property for a host to fill in incrementally.
 * Requires only title and owner; other fields can be added later.
 */
export async function createDraftProperty(
  ownerId: string,
  title: string,
): Promise<ServiceResponse<Property>> {
  if (!title || title.trim().length === 0) {
    return { success: false, error: 'Title is required' };
  }

  const slug = generateSlug(title.trim());
  const { data, error } = await supabase
    .from('properties')
    .insert({
      owner_id: ownerId,
      title: sanitizeShortText(title.trim()),
      draft_status: 'draft',
    })
    .select()
    .single();

  if (error) {
    return { success: false, error: error.message };
  }

  // Bust cache
  await cache.del('properties:all');

  return { success: true, data: data as Property };
}

/**
 * Get all draft properties for a host with completion status.
 */
export async function getHostDrafts(
  ownerId: string,
): Promise<ServiceResponse<Property[]>> {
  const { data, error } = await supabase
    .from('properties')
    .select('*')
    .eq('owner_id', ownerId)
    .eq('draft_status', 'draft')
    .order('updated_at', { ascending: false });

  if (error) {
    return { success: false, error: error.message };
  }

  return { success: true, data: (data ?? []) as Property[] };
}

/** Fields a host may edit on a draft. Anything else is ignored by updateDraftProperty. */
export const DRAFT_EDITABLE_FIELDS = [
  'title',
  'description',
  'price_per_night',
  'address',
  'city',
  'country',
  'bedrooms',
  'bathrooms',
  'max_guests',
  'property_type',
  'amenities',
  'pets_allowed',
  'smoking_allowed',
  'events_allowed',
  'quiet_hours_start',
  'quiet_hours_end',
  'additional_rules',
  'min_nights',
  'max_nights',
  'check_in_time',
  'check_out_time',
] as const;

/** Fields that must be present before a draft can go live. */
const PUBLISH_REQUIRED_FIELDS = [
  'title',
  'price_per_night',
  'city',
  'country',
  'bedrooms',
  'bathrooms',
  'max_guests',
] as const;

/** Presence check that treats 0 (e.g. a studio's bedroom count) as a real value. */
function hasValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '';
}

/**
 * Validate the draft fields a host has supplied so far. Section-level checks
 * let autosave reject bad input immediately without requiring a complete listing.
 *
 * @returns An error message for the first invalid field, or null when valid.
 */
function validateDraftPatch(patch: Partial<Property>): string | null {
  // Autosave accepts partial input, so minimum lengths are checked at step advance and submit.
  // Maximums and formats must hold on every write, to match the create schema (#920).
  if (patch.title !== undefined && (typeof patch.title !== 'string' || patch.title.trim() === '')) {
    return 'title must be a non-empty string';
  }
  if (typeof patch.title === 'string' && patch.title.trim().length > 100) {
    return 'title must be at most 100 characters';
  }
  if (typeof patch.description === 'string' && patch.description.trim().length > 2000) {
    return 'description must be at most 2000 characters';
  }
  for (const field of ['check_in_time', 'check_out_time'] as const) {
    const value = (patch as Record<string, unknown>)[field];
    if (value !== undefined && value !== null && (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value))) {
      return `${field} must be in HH:MM format`;
    }
  }
  if (patch.price_per_night !== undefined && (typeof patch.price_per_night !== 'number' || !(patch.price_per_night > 0))) {
    return 'price_per_night must be a positive number';
  }
  for (const field of ['bedrooms', 'bathrooms'] as const) {
    const value = patch[field];
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
      return `${field} must be a non-negative integer`;
    }
  }
  if (patch.max_guests !== undefined) {
    const guestError = validateMaxGuests(patch.max_guests);
    if (guestError) return guestError;
  }
  if (patch.min_nights !== undefined && (typeof patch.min_nights !== 'number' || !Number.isInteger(patch.min_nights) || patch.min_nights < 1)) {
    return 'min_nights must be a positive integer';
  }
  if (patch.max_nights !== undefined && patch.max_nights !== null) {
    if (typeof patch.max_nights !== 'number' || !Number.isInteger(patch.max_nights) || patch.max_nights < (patch.min_nights ?? 1)) {
      return 'max_nights must be an integer at least as large as min_nights';
    }
  }
  if (patch.amenities !== undefined) {
    if (!Array.isArray(patch.amenities)) return 'amenities must be an array';
    const amenityError = validateAmenities(patch.amenities);
    if (amenityError) return amenityError;
  }
  return null;
}

/**
 * Return the owner's draft with completion state, for resuming an interrupted listing.
 * Non-owners and published listings get "not found" so drafts stay private.
 */
export async function getDraftProperty(
  ownerId: string,
  propertyId: string,
): Promise<ServiceResponse<Property & { completion: ReturnType<typeof getDraftCompletionStatus> }>> {
  const { data, error } = await supabase
    .from('properties')
    .select('*')
    .eq('id', propertyId)
    .eq('owner_id', ownerId)
    .eq('draft_status', 'draft')
    .maybeSingle();

  if (error || !data) {
    return { success: false, error: 'Draft property not found', statusCode: 404 };
  }

  const draft = data as Property;
  return {
    success: true,
    data: { ...draft, completion: getDraftCompletionStatus(draft) },
  };
}

/**
 * Autosave a draft. Applies only whitelisted, validated fields.
 *
 * Optimistic concurrency: when `expectedUpdatedAt` is supplied the write only
 * applies if the stored row still carries that timestamp. Otherwise the caller
 * gets a 409 with the current version so it can merge rather than overwrite.
 *
 * @param expectedUpdatedAt - The `updated_at` the client last read, if any.
 */
export async function updateDraftProperty(
  ownerId: string,
  propertyId: string,
  patch: Partial<Property>,
  expectedUpdatedAt?: string,
): Promise<ServiceResponse<Property>> {
  const fields: Partial<Property> = {};
  for (const field of DRAFT_EDITABLE_FIELDS) {
    if (patch[field] !== undefined) {
      (fields as Record<string, unknown>)[field] = patch[field];
    }
  }

  if (Object.keys(fields).length === 0) {
    return { success: false, error: 'No editable draft fields provided', statusCode: 400 };
  }

  const validationError = validateDraftPatch(fields);
  if (validationError) {
    return { success: false, error: validationError, statusCode: 400 };
  }

  if (fields.title !== undefined) fields.title = sanitizeShortText(fields.title, 255);
  if (fields.description !== undefined && fields.description !== null) {
    fields.description = sanitizeLongText(fields.description, 10_000);
  }
  if (fields.additional_rules !== undefined && fields.additional_rules !== null) {
    fields.additional_rules = sanitizeLongText(fields.additional_rules, 2_000);
  }

  let writeQuery = supabase
    .from('properties')
    .update(fields)
    .eq('id', propertyId)
    .eq('owner_id', ownerId)
    .eq('draft_status', 'draft');

  if (expectedUpdatedAt) {
    writeQuery = writeQuery.eq('updated_at', expectedUpdatedAt);
  }

  const { data, error } = await writeQuery.select().maybeSingle();

  if (error) {
    return { success: false, error: error.message };
  }

  if (!data) {
    // Nothing matched: either the draft is gone, or someone else changed it.
    const current = await getDraftProperty(ownerId, propertyId);
    if (!current.success || !current.data) {
      return { success: false, error: 'Draft property not found', statusCode: 404 };
    }
    return {
      success: false,
      error: 'Draft was changed since it was last loaded',
      conflict: true,
      statusCode: 409,
      data: current.data,
    };
  }

  return { success: true, data: data as Property };
}

/**
 * Check whether a draft meets the requirements to go live.
 *
 * @param imageCount - Number of uploaded photos (images live in property_images).
 */
export function getPublishReadiness(
  property: Property,
  imageCount: number,
): { ready: boolean; missingFields: string[] } {
  const missingFields: string[] = PUBLISH_REQUIRED_FIELDS.filter(
    (field) => !hasValue(property[field]),
  );
  if (imageCount < 1) missingFields.push('images');
  return { ready: missingFields.length === 0, missingFields };
}

/**
 * Publish a draft property to active listing.
 *
 * Idempotent: publishing an already-active listing returns it unchanged, so a
 * client retry after a timeout cannot create a duplicate or re-run side effects.
 * The status flip is a compare-and-set on `draft_status = 'draft'`, so two
 * concurrent publishes also resolve to a single transition.
 */
export async function publishDraft(
  ownerId: string,
  propertyId: string,
): Promise<ServiceResponse<Property>> {
  const { data: property, error: fetchError } = await supabase
    .from('properties')
    .select('*')
    .eq('id', propertyId)
    .eq('owner_id', ownerId)
    .maybeSingle();

  if (fetchError || !property) {
    return { success: false, error: 'Draft property not found', statusCode: 404 };
  }

  const row = property as Property;

  if (row.draft_status === 'active') {
    return { success: true, data: row };
  }

  if (row.draft_status !== 'draft') {
    return { success: false, error: 'Only drafts can be published', statusCode: 409 };
  }

  // Pending images count toward readiness; rejected and removed ones do not (#922).
  const { count: imageCount } = await supabase
    .from('property_images')
    .select('id', { count: 'exact', head: true })
    .eq('property_id', propertyId)
    .in('moderation_status', ['pending', 'approved']);

  const readiness = getPublishReadiness(row, imageCount ?? 0);
  if (!readiness.ready) {
    return {
      success: false,
      error: `Listing is not ready to publish. Missing: ${readiness.missingFields.join(', ')}`,
      statusCode: 422,
    };
  }

  const { data: updated, error: updateError } = await supabase
    .from('properties')
    .update({ draft_status: 'active', publish_at: new Date().toISOString() })
    .eq('id', propertyId)
    .eq('owner_id', ownerId)
    .eq('draft_status', 'draft')
    .select()
    .maybeSingle();

  if (updateError) {
    return { success: false, error: updateError.message };
  }

  if (!updated) {
    // A concurrent publish won the race; report the listing as published.
    const { data: current } = await supabase
      .from('properties')
      .select('*')
      .eq('id', propertyId)
      .eq('owner_id', ownerId)
      .maybeSingle();
    if (current && (current as Property).draft_status === 'active') {
      return { success: true, data: current as Property };
    }
    return { success: false, error: 'Draft property not found', statusCode: 404 };
  }

  // Bust caches
  await Promise.all([
    cache.del(`property:${propertyId}`),
    cache.del('properties:all'),
    cache.del('properties:featured'),
    invalidateWishlistCachesForProperty(propertyId),
  ]);

  return { success: true, data: updated as Property };
}

/**
 * Get draft completion status as percentage.
 */
export function getDraftCompletionStatus(property: Property): {
  percentage: number;
  missingFields: string[];
} {
  const fields = {
    title: !!property.title,
    description: !!property.description,
    price_per_night: !!property.price_per_night,
    city: !!property.city,
    country: !!property.country,
    address: !!property.address,
    bedrooms: property.bedrooms !== null && property.bedrooms !== undefined,
    bathrooms: property.bathrooms !== null && property.bathrooms !== undefined,
    max_guests: !!property.max_guests,
    property_type: !!property.property_type,
    amenities: property.amenities && property.amenities.length > 0,
    images: property.images && property.images.length > 0,
  };

  const completed = Object.values(fields).filter(Boolean).length;
  const total = Object.keys(fields).length;
  const percentage = Math.round((completed / total) * 100);

  const missingFields = Object.entries(fields)
    .filter(([_, value]) => !value)
    .map(([key]) => key);

  return { percentage, missingFields };
}

// ─── Moderation ───────────────────────────────────────────────────────────────

/** Moderation actions accepted by the admin review endpoints. */
export type ModerationAction = 'approve' | 'reject' | 'hide' | 'restore';

/** Moderation states a listing can be in for admin review. */
export type ModerationState = 'visible' | 'hidden';

/** Filters accepted by the admin moderation queue. */
export interface ModerationQueueFilters {
  /** Listing status (e.g. 'available', 'draft'). */
  status?: string;
  /** Moderation visibility. */
  moderation_state?: ModerationState;
  /** Free-text match on title, city or country. */
  search?: string;
  page?: number;
  pageSize?: number;
}

/** One item in a bulk moderation request. */
export interface BulkModerationItem {
  id: string;
  /** The `version` (or `updated_at`) the admin reviewed. Required. */
  expectedVersion: number | string;
  action: ModerationAction;
  /** Human-readable justification, recorded in the audit trail. Required. */
  reason: string;
}

/** Per-item outcome of a bulk moderation request. */
export interface BulkModerationResult {
  id: string;
  success: boolean;
  action: ModerationAction;
  /** Populated on success with the new moderation state. */
  moderation_state?: ModerationState;
  /** Populated on success with the new version token. */
  version?: number;
  /** Machine-readable failure code (e.g. STALE_VERSION, NOT_FOUND). */
  code?: string;
  /** Human-readable failure message. */
  error?: string;
}

/** Maximum number of items accepted in a single bulk moderation request. */
export const BULK_MODERATION_MAX_ITEMS = 100;

/** Map a moderation action to the resulting visibility state. */
function moderationStateForAction(action: ModerationAction): ModerationState {
  return action === 'hide' || action === 'reject' ? 'hidden' : 'visible';
}

/**
 * Admin moderation queue with filters and pagination.
 *
 * Unlike the public listing paths this deliberately includes hidden and
 * soft-deleted listings so moderators can review and restore them.
 */
export async function getModerationQueue(
  filters: ModerationQueueFilters = {},
): Promise<ServiceResponse<PaginatedResult<Property>>> {
  const page = Math.max(filters.page ?? 1, 1);
  const pageSize = Math.min(filters.pageSize ?? 20, 100);

  let query = supabase.from('properties').select('*', { count: 'exact' });

  if (filters.status) {
    query = query.eq('status', filters.status);
  }
  if (filters.moderation_state) {
    query = query.eq('moderation_state', filters.moderation_state);
  }
  if (filters.search) {
    // Escape PostgREST `or` metacharacters so user input cannot alter the filter.
    const term = filters.search.replace(/[,()%]/g, ' ').trim();
    if (term) {
      query = query.or(
        `title.ilike.%${term}%,city.ilike.%${term}%,country.ilike.%${term}%`,
      );
    }
  }

  query = query.order('updated_at', { ascending: false });

  const response = await executePaginatedQuery(query, page, pageSize);
  if (response.error) return { success: false, error: response.error };
  return { success: true, data: response.result };
}

/**
 * Apply a single moderation status change guarded by an optimistic-concurrency
 * check on the listing's `version` (falling back to `updated_at`).
 *
 * The write is a compare-and-set: it only applies when the stored row still
 * carries the version the admin reviewed. A stale version is reported as a
 * conflict and nothing is changed.
 *
 * @param id              - UUID of the property.
 * @param action          - Moderation action to apply.
 * @param reason          - Required justification, stored on the row.
 * @param expectedVersion - The version (number) or updated_at (string) reviewed.
 * @param actorId         - UUID of the acting administrator.
 */
export async function moderateProperty(
  id: string,
  action: ModerationAction,
  reason: string,
  expectedVersion: number | string,
  actorId: string,
): Promise<ServiceResponse<Property>> {
  if (!id) return { success: false, error: 'Property ID is required', statusCode: 400 };
  if (!reason || reason.trim().length === 0) {
    return { success: false, error: 'A reason is required for moderation changes', statusCode: 400 };
  }
  if (expectedVersion === undefined || expectedVersion === null || expectedVersion === '') {
    return { success: false, error: 'expectedVersion is required', statusCode: 400 };
  }
  if (!actorId) {
    return { success: false, error: 'Actor ID is required', statusCode: 400 };
  }

  const nextState = moderationStateForAction(action);
  const now = new Date().toISOString();

  let writeQuery = supabase
    .from('properties')
    .update({
      moderation_state: nextState,
      moderation_updated_at: now,
      moderation_reason: reason.trim(),
      moderation_updated_by: actorId,
    })
    .eq('id', id);

  if (typeof expectedVersion === 'number') {
    writeQuery = writeQuery.eq('version', expectedVersion);
  } else {
    writeQuery = writeQuery.eq('updated_at', expectedVersion);
  }

  const { data, error } = await writeQuery.select().maybeSingle();

  if (error) {
    return { success: false, error: error.message, statusCode: 500 };
  }

  if (!data) {
    // Nothing matched: either the listing is gone or the version is stale.
    const { data: current } = await supabase
      .from('properties')
      .select('id')
      .eq('id', id)
      .maybeSingle();
    if (!current) {
      return { success: false, error: 'Property not found', statusCode: 404, code: 'NOT_FOUND' };
    }
    return {
      success: false,
      error: 'Listing was changed since it was reviewed',
      statusCode: 409,
      conflict: true,
      code: 'STALE_VERSION',
    };
  }

  const updated = data as Property;

  // Audit the applied change.
  await recordPropertyVersion(
    id,
    { moderation_state: updated.moderation_state },
    { moderation_state: nextState },
    actorId,
    `moderation_${action}`,
    reason.trim(),
  ).catch((err) => console.warn('[moderateProperty] audit failed:', err));

  // Hidden listings must disappear from public search immediately.
  await invalidatePropertyCaches(id);

  return { success: true, data: updated };
}

/**
 * Apply moderation actions to an explicitly selected set of listings.
 *
 * Each item is processed independently with its own version guard, so a stale
 * or unauthorized item is reported in the result list and never silently
 * changed. The response is always a per-item outcome array.
 *
 * @param items   - Selected listings with their reviewed versions.
 * @param actorId - UUID of the acting administrator.
 */
export async function bulkModerateProperties(
  items: BulkModerationItem[],
  actorId: string,
): Promise<ServiceResponse<BulkModerationResult[]>> {
  if (!Array.isArray(items) || items.length === 0) {
    return { success: false, error: 'No listings selected', statusCode: 400 };
  }
  if (items.length > BULK_MODERATION_MAX_ITEMS) {
    return {
      success: false,
      error: `At most ${BULK_MODERATION_MAX_ITEMS} listings may be moderated at once`,
      statusCode: 400,
    };
  }
  if (!actorId) {
    return { success: false, error: 'Actor ID is required', statusCode: 400 };
  }

  // A listing selected twice would be moderated against itself in one request.
  const seenIds = new Set<string>();
  for (const item of items) {
    if (seenIds.has(item.id)) {
      return {
        success: false,
        error: 'Each listing may appear only once in a bulk request',
        statusCode: 400,
      };
    }
    seenIds.add(item.id);
  }

  const results: BulkModerationResult[] = [];

  for (const item of items) {
    const result = await moderateProperty(
      item.id,
      item.action,
      item.reason,
      item.expectedVersion,
      actorId,
    );

    if (result.success && result.data) {
      results.push({
        id: item.id,
        success: true,
        action: item.action,
        moderation_state: result.data.moderation_state,
        version: result.data.version,
      });
    } else {
      results.push({
        id: item.id,
        success: false,
        action: item.action,
        code: result.code ?? (result.statusCode === 404 ? 'NOT_FOUND' : 'FAILED'),
        error: result.error,
      });
    }
  }

  return { success: true, data: results };
}

// ─── Version history ──────────────────────────────────────────────────────────

/**
 * Fields whose changes are meaningful enough to snapshot in version history.
 * These are the fields that active bookings depend on.
 */
const VERSIONED_FIELDS: ReadonlyArray<keyof Property> = [
  'title',
  'description',
  'price_per_night',
  'bedrooms',
  'bathrooms',
  'max_guests',
  'amenities',
  'pets_allowed',
  'smoking_allowed',
  'events_allowed',
  'quiet_hours_start',
  'quiet_hours_end',
  'additional_rules',
  'address',
  'city',
  'country',
  'property_type',
  'min_nights',
  'max_nights',
  'check_in_time',
  'check_out_time',
] as const;

/**
 * Capture the booking-relevant terms of a listing as they stand now, plus its
 * revision number. Booking creation stores this so a tenant's booking keeps the
 * terms they agreed to, however the host edits the listing later.
 *
 * @returns `revision` is the latest property_versions number (0 if never versioned).
 */
export async function captureListingTermsSnapshot(
  propertyId: string,
): Promise<ServiceResponse<{ revision: number; terms: Record<string, unknown> }>> {
  const { data: property, error } = await supabase
    .from('properties')
    .select('*')
    .eq('id', propertyId)
    .maybeSingle();

  if (error || !property) {
    return { success: false, error: 'Property not found', statusCode: 404 };
  }

  const { data: latest } = await supabase
    .from('property_versions')
    .select('version_number')
    .eq('property_id', propertyId)
    .order('version_number', { ascending: false })
    .limit(1)
    .maybeSingle();

  const row = property as unknown as Record<string, unknown>;
  const terms: Record<string, unknown> = {};
  for (const field of VERSIONED_FIELDS) {
    terms[field] = row[field] ?? null;
  }

  return {
    success: true,
    data: {
      revision: (latest as { version_number: number } | null)?.version_number ?? 0,
      terms: {
        ...terms,
        listing_updated_at: row.updated_at ?? null,
        captured_at: new Date().toISOString(),
      },
    },
  };
}

export interface PropertyVersion {
  id: string;
  property_id: string;
  version_number: number;
  snapshot: Partial<Property>;
  changed_fields: string[];
  changed_by: string | null;
  change_source: string;
  notes: string | null;
  created_at: string;
}

/**
 * Record a snapshot of a property's current tracked fields as a new version.
 * Called automatically inside updateProperty whenever meaningful fields change.
 *
 * @param propertyId   - UUID of the property.
 * @param before       - Property state before the update.
 * @param after        - Property state after the update.
 * @param changedBy    - UUID of the user who performed the update.
 * @param changeSource - Label for the audit trail (e.g. 'host_edit', 'rollback').
 * @param notes        - Optional human-readable note.
 */
export async function recordPropertyVersion(
  propertyId: string,
  before: Partial<Property>,
  after: Partial<Property>,
  changedBy: string | undefined,
  changeSource = 'host_edit',
  notes?: string,
): Promise<ServiceResponse<PropertyVersion>> {
  const changedFields = VERSIONED_FIELDS.filter((field) => {
    const a = JSON.stringify(before[field]);
    const b = JSON.stringify(after[field]);
    return a !== b;
  }) as string[];

  if (changedFields.length === 0) {
    return { success: false, error: 'No tracked fields changed; version not recorded' };
  }

  const snapshot: Partial<Property> = {};
  for (const field of VERSIONED_FIELDS) {
    if (after[field] !== undefined) {
      (snapshot as Record<string, unknown>)[field] = after[field];
    } else if (before[field] !== undefined) {
      (snapshot as Record<string, unknown>)[field] = before[field];
    }
  }

  const { data: versionNumber } = await supabase.rpc('next_property_version', {
    p_property_id: propertyId,
  });

  const { data, error } = await supabase
    .from('property_versions')
    .insert({
      property_id: propertyId,
      version_number: (versionNumber as number | null) ?? 1,
      snapshot,
      changed_fields: changedFields,
      changed_by: changedBy ?? null,
      change_source: changeSource,
      notes: notes ?? null,
    })
    .select()
    .single();

  if (error) {
    return { success: false, error: error.message };
  }

  return { success: true, data: data as PropertyVersion };
}

/**
 * Return the full version history for a property, newest first.
 *
 * @param propertyId - UUID of the property.
 * @param limit      - Maximum number of versions to return (default 50).
 */
export async function getPropertyVersionHistory(
  propertyId: string,
  limit = 50,
): Promise<ServiceResponse<PropertyVersion[]>> {
  if (!propertyId) {
    return { success: false, error: 'Property ID is required' };
  }

  const { data, error } = await supabase
    .from('property_versions')
    .select('*')
    .eq('property_id', propertyId)
    .order('version_number', { ascending: false })
    .limit(Math.min(limit, 100));

  if (error) {
    return { success: false, error: error.message };
  }

  return { success: true, data: (data ?? []) as PropertyVersion[] };
}

/**
 * Restore a property to a prior version by applying the snapshot as a new update.
 *
 * The rollback creates a brand-new version record rather than deleting history,
 * preserving full auditability.  Active booking snapshots are never affected.
 *
 * @param propertyId - UUID of the property.
 * @param versionId  - UUID of the property_versions row to restore.
 * @param actorId    - UUID of the user performing the rollback.
 */
export async function rollbackToVersion(
  propertyId: string,
  versionId: string,
  actorId: string,
): Promise<ServiceResponse<Property>> {
  if (!propertyId) return { success: false, error: 'Property ID is required' };
  if (!versionId)  return { success: false, error: 'Version ID is required' };
  if (!actorId)    return { success: false, error: 'Actor ID is required' };

  // Load the version to restore.
  const { data: versionData, error: versionError } = await supabase
    .from('property_versions')
    .select('*')
    .eq('id', versionId)
    .eq('property_id', propertyId)
    .single();

  if (versionError || !versionData) {
    return { success: false, error: 'Version not found' };
  }

  const version = versionData as PropertyVersion;

  // Verify the actor is the property owner or an admin — callers are
  // responsible for role-checking, but we double-check owner access here.
  const { data: property, error: propError } = await supabase
    .from('properties')
    .select('*')
    .eq('id', propertyId)
    .single();

  if (propError || !property) {
    return { success: false, error: 'Property not found' };
  }

  const currentProperty = property as Property;

  if (currentProperty.owner_id !== actorId) {
    return { success: false, error: 'Forbidden: only the property owner may roll back a version', statusCode: 403 };
  }

  // A restore is a host edit, so it must not get around moderation or removal.
  // Moderation-hidden and removed listings are restored only by a moderator.
  if (currentProperty.deleted_at) {
    return { success: false, error: 'Property not found', statusCode: 404 };
  }
  if (currentProperty.moderation_state === 'hidden') {
    return {
      success: false,
      error: 'This listing is hidden by moderation and cannot be restored by the host',
      statusCode: 409,
      code: 'LISTING_HIDDEN',
    };
  }

  // Only tracked, booking-relevant fields are restored. Anything else in the
  // snapshot (visibility, draft state, ownership) is ignored.
  const snapshot = version.snapshot as Record<string, unknown>;
  const restorePayload: Partial<Property> = {};
  for (const field of VERSIONED_FIELDS) {
    if (snapshot[field] !== undefined) {
      (restorePayload as Record<string, unknown>)[field] = snapshot[field];
    }
  }

  const alreadyCurrent = VERSIONED_FIELDS.every(
    (field) =>
      restorePayload[field] === undefined ||
      JSON.stringify(restorePayload[field]) === JSON.stringify(currentProperty[field]),
  );
  if (alreadyCurrent) {
    return { success: false, error: 'The listing already matches this version', statusCode: 409 };
  }

  // Apply the snapshot as an update (this records a new version rather than rewriting history).
  const updateResult = await updateProperty(propertyId, restorePayload, actorId, 'rollback',
    `Rolled back to version ${version.version_number} (id: ${versionId})`);

  return updateResult;
}
