import type { Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.js';
import { sendMessage, getConversation, markMessageRead } from '../services/message.service.js';
import {
  reportMessage,
  getReportedMessageEvidence,
} from '../services/message-report.service.js';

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

const ALLOWED_REPORT_REASONS = new Set([
  'spam',
  'harassment',
  'unsafe_payment_solicitation',
  'fraud',
  'other',
]);

const MAX_REPORT_DETAILS_LENGTH = 1000;

export async function reportMessageHandler(req: AuthRequest, res: Response): Promise<void> {
  const reporterId = req.userId;
  if (!reporterId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const messageId = req.params.id;
  if (!messageId || typeof messageId !== 'string') {
    res.status(400).json({ error: 'messageId is required' });
    return;
  }

  const { reason, details } = req.body ?? {};

  if (typeof reason !== 'string' || !ALLOWED_REPORT_REASONS.has(reason)) {
    res.status(400).json({ error: 'A valid report reason is required' });
    return;
  }

  if (details !== undefined && details !== null) {
    if (typeof details !== 'string') {
      res.status(400).json({ error: 'Report details must be a string' });
      return;
    }
    if (details.length > MAX_REPORT_DETAILS_LENGTH) {
      res.status(400).json({ error: 'Report details are too long' });
      return;
    }
  }

  const result = await reportMessage(reporterId, messageId, reason, details ?? undefined);

  if (!result.success) {
    // Do not leak whether the message exists to non-participants.
    if (result.error === 'Message not found' || result.error === 'Not a participant') {
      res.status(404).json({ error: 'Message not found' });
      return;
    }
    if (result.error === 'Already reported') {
      res.status(409).json({ error: 'Message has already been reported' });
      return;
    }
    if (result.error === 'Rate limit exceeded') {
      res.status(429).json({ error: 'Too many reports, please try again later' });
      return;
    }
    res.status(400).json({ error: result.error });
    return;
  }

  res.status(201).json(result.data);
}

export async function getMessageEvidenceHandler(req: AuthRequest, res: Response): Promise<void> {
  const reviewerId = req.userId;
  if (!reviewerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const reportId = req.params.reportId;
  if (!reportId || typeof reportId !== 'string') {
    res.status(400).json({ error: 'reportId is required' });
    return;
  }

  const result = await getReportedMessageEvidence(reviewerId, reportId);

  if (!result.success) {
    // Map authorization failures to 403/404 without leaking message existence.
    if (result.error === 'Forbidden') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    if (result.error === 'Report not found' || result.error === 'Message not found') {
      res.status(404).json({ error: 'Report not found' });
      return;
    }
    res.status(500).json({ error: result.error });
    return;
  }

  res.json(result.data);
}