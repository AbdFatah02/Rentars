import type { Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.js';
import { addToWishlist, removeFromWishlist, getWishlist } from '../services/wishlist.service.js';
import type { WishlistItem } from '../services/wishlist.service.js';

export async function listWishlist(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const pagination = (req as AuthRequest & { parsedPagination?: { page: number; pageSize: number } }).parsedPagination;
  const result = await getWishlist(userId, pagination?.page ?? 1, pagination?.pageSize ?? 20);
  if (!result.success || !result.data) { res.status(400).json({ error: result.error }); return; }

  // Split entries by availability so clients can tell removed listings from
  // temporarily unavailable ones. Entries are never exposed with listing details
  // unless they are currently available.
  const items: WishlistItem[] = result.data.data ?? [];
  res.json({
    ...result.data,
    unavailable: items.filter((i) => i.availability === 'temporarily_unavailable'),
    removed: items.filter((i) => i.availability === 'removed'),
  });
}

export async function addWishlist(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const result = await addToWishlist(userId, req.params.propertyId);
  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }
  // Idempotent: 201 when newly saved, 200 when the entry already existed.
  const alreadyExists = result.alreadyExists === true;
  res.status(alreadyExists ? 200 : 201).json({
    message: alreadyExists ? 'Already in wishlist' : 'Added to wishlist',
  });
}

export async function removeWishlist(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const result = await removeFromWishlist(userId, req.params.propertyId);
  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }
  res.status(204).send();
}
