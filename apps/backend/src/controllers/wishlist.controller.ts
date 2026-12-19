import type { Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.js';
import { addToWishlist, removeFromWishlist, getWishlist } from '../services/wishlist.service.js';

export async function listWishlist(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const pagination = (req as AuthRequest & { parsedPagination?: { page: number; pageSize: number } }).parsedPagination;
  const result = await getWishlist(userId, pagination?.page ?? 1, pagination?.pageSize ?? 20);
  if (!result.success) { res.status(400).json({ error: result.error }); return; }
  res.json({
    ...result.data,
    unavailable: result.data.unavailable ?? [],
    removed: result.data.removed ?? [],
  });
}

export async function addWishlist(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const result = await addToWishlist(userId, req.params.propertyId);
  if (!result.success) {
    const status = result.status ?? 400;
    res.status(status).json({ error: result.error });
    return;
  }
  const alreadyExists = (result as { alreadyExists?: boolean }).alreadyExists === true;
  res.status(alreadyExists ? 200 : 201).json({
    message: alreadyExists ? 'Already in wishlist' : 'Added to wishlist',
  });
}

export async function removeWishlist(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const result = await removeFromWishlist(userId, req.params.propertyId);
  if (!result.success) {
    const status = result.status ?? 400;
    res.status(status).json({ error: result.error });
    return;
  }
  res.status(204).send();
}
