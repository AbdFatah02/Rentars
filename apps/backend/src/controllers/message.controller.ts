import type { Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.js';
import { sendMessage, getConversation, markMessageRead } from '../services/message.service.js';

const NOT_FOUND_ERROR = 'Conversation not found';

function isNotFoundError(error: string | undefined): boolean {
  return (
    error === 'Conversation not found' ||
    error === 'Property not found' ||
    error === 'Message not found' ||
    error === 'Not authorized'
  );
}

export async function sendMessageHandler(req: AuthRequest, res: Response): Promise<void> {
  const senderId = req.userId;
  if (!senderId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { propertyId, body, recipientId } = req.body;
  // The authenticated actor is always the sender; any senderId in the body is ignored.
  const result = await sendMessage(senderId, propertyId, body, recipientId);

  if (!result.success) {
    if (isNotFoundError(result.error)) {
      res.status(404).json({ error: NOT_FOUND_ERROR });
      return;
    }
    res.status(400).json({ error: result.error });
    return;
  }

  res.status(201).json(result.data);
}

export async function getConversationHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { otherUserId } = req.params;
  const propertyId = req.query.propertyId as string | undefined;
  if (!propertyId) {
    res.status(400).json({ error: 'propertyId query parameter is required' });
    return;
  }

  const result = await getConversation(userId, otherUserId, propertyId);

  if (!result.success) {
    if (isNotFoundError(result.error)) {
      res.status(404).json({ error: NOT_FOUND_ERROR });
      return;
    }
    res.status(500).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function markReadHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await markMessageRead(req.params.id, userId);

  if (!result.success) {
    if (isNotFoundError(result.error)) {
      res.status(404).json({ error: NOT_FOUND_ERROR });
      return;
    }
    res.status(400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}
