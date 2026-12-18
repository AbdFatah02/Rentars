import { supabase } from '../config/supabase.js';
import type { ServiceResponse } from './index.js';
import type { PaginatedResult } from '../types/pagination.js';
import { executePaginatedQuery } from '../utils/pagination.js';

/**
 * Availability state of a saved wishlist entry.
 * - `available`: the listing is published and visible to the requesting user.
 * - `temporarily_unavailable`: the listing is paused, moderation-hidden, or private.
 *   The saved relationship is retained so the entry reappears if the listing is restored.
 * - `removed`: the listing was soft-deleted (`deleted_at` set). The saved relationship is
 *   retained for audit/history but no listing details are exposed.
 */
export type WishlistItemAvailability = 'available' | 'temporarily_unavailable' | 'removed';

export interface WishlistItem {
  property_id: string;
  created_at: string;
  availability: WishlistItemAvailability;
  /** Listing details, only populated when `availability === 'available'`. */
  property: Record<string, unknown> | null;
}

type PropertyRow = {
  id?: string;
  deleted_at?: string | null;
  moderation_state?: string | null;
  status?: string | null;
  is_private?: boolean | null;
  is_published?: boolean | null;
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

/**
 * Classify a joined property row for the requesting user.
 * Returns `null` when the listing is inaccessible and must be filtered out entirely
 * (e.g. the row is missing or the property is not visible to this user).
 */
function classifyProperty(property: PropertyRow | null): WishlistItemAvailability | null {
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

  if (property.is_private === true || property.is_published === false) {
    return 'temporarily_unavailable';
  }

  return 'available';
}

/**
 * Whether a property may be added to a wishlist by the requesting user.
 * Soft-deleted, hidden, paused, or private listings cannot be saved.
 */
async function isPropertyAccessible(propertyId: string): Promise<{ accessible: boolean; error?: string }> {
  const { data, error } = await supabase
    .from('properties')
    .select('id, deleted_at, moderation_state, status, is_private, is_published')
    .eq('id', propertyId)
    .maybeSingle();

  if (error) return { accessible: false, error: error.message };
  if (!data) return { accessible: false, error: 'Property not found' };

  const availability = classifyProperty(data as PropertyRow);
  if (availability !== 'available') {
    return { accessible: false, error: 'Property is not available' };
  }
  return { accessible: true };
}

/** Invalidate any cached wishlist data for the user after a mutation. */
async function invalidateWishlistCache(userId: string): Promise<void> {
  try {
    // Best-effort cache invalidation; failures must not break the mutation.
    await supabase.rpc('invalidate_wishlist_cache', { p_user_id: userId });
  } catch {
    // Cache invalidation is non-critical.
  }
}

export async function addToWishlist(userId: string, propertyId: string): Promise<ServiceResponse<void>> {
  // Trim first, then reject blank IDs so an invalid request never reaches the DB.
  const cleanUserId = userId?.trim();
  const cleanPropertyId = propertyId?.trim();
  if (!cleanUserId || !cleanPropertyId) {
    return { success: false, error: 'User ID and property ID are required' };
  }

  const access = await isPropertyAccessible(cleanPropertyId);
  if (!access.accessible) {
    return { success: false, error: access.error ?? 'Property is not available' };
  }

  const { error } = await supabase
    .from('wishlists')
    .insert({ user_id: cleanUserId, property_id: cleanPropertyId });

  if (error) {
    // Unique constraint violation = already in wishlist (idempotent success)
    if (error.code === '23505') {
      await invalidateWishlistCache(cleanUserId);
      return { success: true };
    }
    return { success: false, error: error.message };
  }

  await invalidateWishlistCache(cleanUserId);
  return { success: true };
}

export async function removeFromWishlist(userId: string, propertyId: string): Promise<ServiceResponse<void>> {
  const cleanUserId = userId?.trim();
  const cleanPropertyId = propertyId?.trim();
  if (!cleanUserId || !cleanPropertyId) {
    return { success: false, error: 'User ID and property ID are required' };
  }

  const { error } = await supabase
    .from('wishlists')
    .delete()
    .eq('user_id', cleanUserId)
    .eq('property_id', cleanPropertyId);

  if (error) return { success: false, error: error.message };

  // Idempotent: removing an entry that is already absent is a success.
  await invalidateWishlistCache(cleanUserId);
  return { success: true };
}

export async function getWishlist(userId: string, page = 1, pageSize = 20): Promise<ServiceResponse<PaginatedResult<WishlistItem>>> {
  const cleanUserId = userId?.trim();
  if (!cleanUserId) {
    return { success: false, error: 'User ID is required' };
  }

  const query = supabase
    .from('wishlists')
    .select('property_id, created_at, properties(*)', { count: 'exact' })
    .eq('user_id', cleanUserId)
    .order('created_at', { ascending: false });

  const response = await executePaginatedQuery(query, page, pageSize);
  if (response.error) return { success: false, error: response.error };

  const rows = (response.result.data ?? []) as unknown as WishlistRow[];
  const items: WishlistItem[] = [];

  for (const row of rows) {
    const property = unwrapProperty(row);
    const availability = classifyProperty(property);
    // Filter out entries whose listing is inaccessible and cannot be represented.
    if (!availability) continue;

    items.push({
      property_id: row.property_id,
      created_at: row.created_at,
      availability,
      // Never expose listing details for removed or temporarily unavailable entries.
      property: availability === 'available' ? (property as Record<string, unknown>) : null,
    });
  }

  return {
    success: true,
    data: {
      ...response.result,
      data: items,
      // Count reflects only accessible/representable items returned to the user.
      total: items.length,
      count: items.length,
    } as PaginatedResult<WishlistItem>,
  };
}
