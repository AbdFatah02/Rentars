import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware.js';
import { requireAdminRole, requireScope } from '../middleware/admin.middleware.js';
import { messageRateLimiter } from '../middleware/rateLimiter.js';
import { validateBody } from '../validators/booking.validator.js';
import { sendMessageSchema, reportMessageSchema } from '../validators/message.validator.js';
import {
  sendMessageHandler,
  getConversationHandler,
  markReadHandler,
  reportMessageHandler,
  getReportEvidenceHandler,
} from '../controllers/message.controller.js';

const router = Router();

// All message routes require an authenticated actor. Participant identity is
// always derived from the authenticated user (req.user) inside the service
// layer after resolving the booking from trusted storage — never from request
// bodies, query parameters, or path parameters supplied by the client.

// POST /api/v1/messages — send a property inquiry message
// Messaging has its own dedicated budget, keyed by authenticated user ID.
// Size limits are enforced server-side by sendMessageSchema.
router.post('/', authenticate, messageRateLimiter, validateBody(sendMessageSchema), sendMessageHandler);

// POST /api/v1/messages/:id/report — report a message for abuse
// Only authenticated participants of the conversation may report a message.
router.post('/:id/report', authenticate, messageRateLimiter, validateBody(reportMessageSchema), reportMessageHandler);

// GET /api/v1/messages/reports/:reportId/evidence — moderator access to reported evidence
// Gated by admin role and the dedicated moderation evidence scope; access is audited.
router.get(
  '/reports/:reportId/evidence',
  authenticate,
  requireAdminRole,
  requireScope('admin:moderation:messages:evidence'),
  getReportEvidenceHandler,
);

// GET /api/v1/messages/:otherUserId?propertyId=... — list a conversation
// The authenticated user is always one side of the conversation; the
// participant check is enforced against the booking's current participants.
router.get('/:otherUserId', authenticate, getConversationHandler);

// GET /api/v1/messages/threads/:threadId — list messages in a booking thread
// A thread ID alone is not authorization; the booking is resolved from trusted
// storage and the authenticated user must be a current participant.
router.get('/threads/:threadId', authenticate, getThreadHandler);

// PATCH /api/v1/messages/:id/read — mark a message read
router.patch('/:id/read', authenticate, markReadHandler);

// PATCH /api/v1/messages/threads/:threadId/read — mark a thread read
// Read markers are per-user and idempotent; the actor is taken from req.user.
router.patch('/threads/:threadId/read', authenticate, markThreadReadHandler);

// POST /api/v1/messages/threads/:threadId/attachments — upload an attachment
// Participant check is enforced before the upload is accepted.
router.post('/threads/:threadId/attachments', authenticate, messageRateLimiter, uploadAttachmentHandler);

// GET /api/v1/messages/attachments/:attachmentId — download an attachment
// Access is checked against the booking's current participants; unauthorized
// responses do not disclose whether the attachment or thread exists.
router.get('/attachments/:attachmentId', authenticate, getAttachmentHandler);

export default router;