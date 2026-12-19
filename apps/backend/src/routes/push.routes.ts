import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware.js';
import {
  registerPushSubscription,
  unregisterPushSubscription,
  listPushSubscriptions,
  renewPushSubscription,
  detachAllPushSubscriptions,
} from '../controllers/push.controller.js';

const router = Router();

// POST /api/push/subscribe — register a push subscription
router.post('/subscribe', authenticate, registerPushSubscription);

// POST /api/push/unsubscribe — unregister a push subscription
router.post('/unsubscribe', authenticate, unregisterPushSubscription);

// POST /api/push/renew — renew/refresh an existing push subscription
router.post('/renew', authenticate, renewPushSubscription);

// GET /api/push/subscriptions — list user's push subscriptions
router.get('/subscriptions', authenticate, listPushSubscriptions);

// POST /api/push/detach — remove all push subscriptions for the current user (logout)
router.post('/detach', authenticate, detachAllPushSubscriptions);

export default router;