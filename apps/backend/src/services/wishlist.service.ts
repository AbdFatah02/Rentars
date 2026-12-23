import { supabase } from '../config/supabase.js';
import type { PaginatedResult } from '../types/pagination.js';
import { executePaginatedQuery } from '../utils/pagination.js';
import * as cache from './cache.service.js';
import type { ServiceResponse } from './index.js';

/**
 * Availability state of a saved wishlist entry.
 * - `available`: the listing is published and visible to the requesting user.
 * - `temporarily_unavailable`: the listing is paused, moderation-hidden, drafted or private.
 *   The saved relationship is retained so the entry reappears if the listing is restored.
 * - `removed`: the listing was soft-deleted (`deleted_at` set). The saved relationship is
 *   retained for history, but no listing details are exposed.
 *
 * Retention (see migration 00021): wishlist rows are never deleted by a listing status
 * change. Only an explicit user removal, or hard deletion of the listing/user (cascade),
 * removes the saved relationship.
 */
export type WishlistItemAvailability = 'available' | 'temporarily_unavailable' | 'removed';

/**
 * Listing fields that may leave the server through a wishlist read.
 * The service-role client bypasses RLS, so this projection is the enforcement
 * point: address, coordinates, owner id, on-chain ids and moderation metadata are
 * never selected into a response.
 */
export const WISHLIST_PUBLIC_PROPERTY_FIELDS = [
  'id',
  'title',
  'slug',
  'description',
  'price_per_night',
  'status',
  'city',
  'country',
  'bedrooms',
  'bathrooms',
  'max_guests',
  'images',
  'property_type',
  'average_rating',
  'review_count',
  'created_at',
  'updated_at',
] as const;

/** Fields needed to classify availability; used server-side only and never returned. */
const CLASSIFICATION_FIELDS = [
  'deleted_at',
  'moderation_state',
  'draft_status',
  'is_private',
] as const;

const PROPERTY_SELECT = [...WISHLIST_PUBLIC_PROPERTY_FIELDS, ...CLASSIFICATION_FIELDS].join(', ');

export interface WishlistItem {
  property_id: string;
  created_at: string;
  availability: WishlistItemAvailability;
  /** Public listing fields, only populated when `availability === 'available'`. */
  property: Record<string, unknown> | null;
}

/** Service result with the HTTP status a caller should use on failure, plus idempotency info. */
export type WishlistResult<T = unknown> = ServiceResponse<T> & {
  /** True when an add found the entry already saved (idempotent success). */
  alreadyExists?: boolean;
};

type PropertyRow = {
  id?: string;
  deleted_at?: string | null;
  moderation_state?: string | null;
  draft_status?: string | null;
  status?: string | null;
  is_private?: boolean | null;
  [key: string]: unknown;
};

type WishlistRow = {
  property_id: string;
  created_at: string;
  properties?: PropertyRow | PropertyRow[] | null;
};

function unwrapProperty(row: WishlistRow): PropertyRow | null {
  const props = row.properties;
  if (!props) return null;
  return Array.isArray(props) ? (props[0] ?? null) : props;
}

/** Keep only the public projection of a listing row. */
function toPublicProperty(property: PropertyRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of WISHLIST_PUBLIC_PROPERTY_FIELDS) {
    out[field] = property[field];
  }
  return out;
}

/**
 * Classify a joined property row for the requesting user.
 * Returns `null` when the row is missing, in which case the entry is skipped.
 */
export function classifyProperty(property: PropertyRow | null): WishlistItemAvailability | null {
  if (!property) return null;

  if (property.deleted_at) return 'removed';

  const moderationState = (property.moderation_state ?? '').toLowerCase();
  if (moderationState === 'hidden' || moderationState === 'rejected') {
    return 'temporarily_unavailable';
  }

  const status = (property.status ?? '').toLowerCase();
  if (status === 'paused' || status === 'inactive' || status === 'draft') {
    return 'temporarily_unavailable';
  }

  const draftStatus = (property.draft_status ?? '').toLowerCase();
  if (draftStatus === 'draft') {
    return 'temporarily_unavailable';
  }

  if (property.is_private === true) {
    return 'temporarily_unavailable';
  }

  return 'available';
}

/** Invalidate the wishlist caches for a user. Same keys property.service invalidates. */
async function invalidateWishlistCache(userId: string): Promise<void> {
  try {
    await Promise.all([cache.del(`wishlist:${userId}`), cache.del(`wishlist:${userId}:count`)]);
  } catch {
    // Cache invalidation is best-effort and must not fail the mutation.
  }
}

async function findSavedEntry(userId: string, propertyId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('wishlists')
    .select('id')
    .eq('user_id', userId)
    .eq('property_id', propertyId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  return !!data;
}

/**
 * Add a listing to a user's wishlist. Idempotent: an entry that already exists
 * returns success with `alreadyExists: true`, even if the listing is now paused,
 * hidden or removed (the saved relationship is kept per retention rules).
 *
 * Statuses: 404 for an unknown listing, 409 when a new save targets a listing
 * that is currently unavailable or removed.
 */
export async function addToWishlist(
  userId: string,
  propertyId: string
): Promise<WishlistResult<void>> {
  // Trim first, then reject blank IDs so an invalid request never reaches the DB.
  const cleanUserId = userId?.trim();
  const cleanPropertyId = propertyId?.trim();
  if (!cleanUserId || !cleanPropertyId) {
    return { success: false, error: 'User ID and property ID are required', statusCode: 400 };
  }

  try {
    if (await findSavedEntry(cleanUserId, cleanPropertyId)) {
      return { success: true, alreadyExists: true };
    }
  } catch (err) {
    return { success: false, error: (err as Error).message, statusCode: 500 };
  }

  const access = await isPropertyAccessible(cleanPropertyId);
  if (!access.accessible) {
    return { success: false, error: access.error, statusCode: access.statusCode };
  }

  const { error } = await supabase
    .from('wishlists')
    .insert({ user_id: cleanUserId, property_id: cleanPropertyId });

  if (error) {
    // Concurrent retry raced us to the unique index: the entry exists, so this is a success.
    if (error.code === '23505') {
      await invalidateWishlistCache(cleanUserId);
      return { success: true, alreadyExists: true };
    }
    return { success: false, error: error.message, statusCode: 500 };
  }

  await invalidateWishlistCache(cleanUserId);
  return { success: true, alreadyExists: false };
}

/** Whether a listing may be newly saved. Soft-deleted, hidden, paused, drafted or private listings cannot be saved. */
async function isPropertyAccessible(
  propertyId: string
): Promise<{ accessible: boolean; error: string; statusCode: number }> {
  const { data, error } = await supabase
    .from('properties')
    .select(`${CLASSIFICATION_FIELDS.join(', ')}, status`)
    .eq('id', propertyId)
    .maybeSingle();

  if (error) return { accessible: false, error: error.message, statusCode: 500 };
  if (!data) return { accessible: false, error: 'Property not found', statusCode: 404 };

  const availability = classifyProperty(data as unknown as PropertyRow);
  if (availability !== 'available') {
    return { accessible: false, error: 'Property is not available', statusCode: 409 };
  }
  return { accessible: true, error: '', statusCode: 200 };
}

/**
 * Remove a listing from a user's wishlist. Idempotent: removing an absent entry
 * succeeds. Only the caller's own rows are ever touched.
 */
export async function removeFromWishlist(
  userId: string,
  propertyId: string
): Promise<WishlistResult<void>> {
  const cleanUserId = userId?.trim();
  const cleanPropertyId = propertyId?.trim();
  if (!cleanUserId || !cleanPropertyId) {
    return { success: false, error: 'User ID and property ID are required', statusCode: 400 };
  }

  const { error } = await supabase
    .from('wishlists')
    .delete()
    .eq('user_id', cleanUserId)
    .eq('property_id', cleanPropertyId);

  if (error) return { success: false, error: error.message, statusCode: 500 };

  await invalidateWishlistCache(cleanUserId);
  return { success: true };
}

/**
 * List the caller's wishlist. Entries are classified per the retention rules:
 * - available entries include public listing fields only;
 * - temporarily unavailable and removed entries include no listing details;
 * - entries with no joined listing row are omitted.
 */
export async function getWishlist(
  userId: string,
  page = 1,
  pageSize = 20
): Promise<ServiceResponse<PaginatedResult<WishlistItem>>> {
  const cleanUserId = userId?.trim();
  if (!cleanUserId) {
    return { success: false, error: 'User ID is required' };
  }

  const query = supabase
    .from('wishlists')
    .select(`property_id, created_at, properties(${PROPERTY_SELECT})`, { count: 'exact' })
    .eq('user_id', cleanUserId)
    .order('created_at', { ascending: false });

  const response = await executePaginatedQuery(query, page, pageSize);
  if (response.error) return { success: false, error: response.error };

  const rows = (response.result?.data ?? []) as unknown as WishlistRow[];
  const items: WishlistItem[] = [];

  for (const row of rows) {
    const property = unwrapProperty(row);
    const availability = classifyProperty(property);
    if (!availability || !property) continue;

    items.push({
      property_id: row.property_id,
      created_at: row.created_at,
      availability,
      property: availability === 'available' ? toPublicProperty(property) : null,
    });
  }

  const pagination = response.result?.pagination ?? { page, pageSize, total: 0, totalPages: 0 };
  return {
    success: true,
    data: {
      data: items,
      pagination,
      // Count reflects only the entries returned to the user after filtering.
      total: items.length,
      count: items.length,
    } as unknown as PaginatedResult<WishlistItem>,
  };
}
