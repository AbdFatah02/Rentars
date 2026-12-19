import { Router } from 'express';
import {
  syncAllBookingsHandler,
  syncAllPropertiesHandler,
  syncBookingHandler,
  syncPropertyHandler,
} from '@/controllers/sync.controller.js';
import {
  getReconciliationStatusHandler,
  getReconciliationCheckpointHandler,
  listReconciliationDiscrepanciesHandler,
  resolveReconciliationDiscrepancyHandler,
  triggerReconciliationHandler,
} from '@/controllers/reconciliation.controller.js';
import { authenticate } from '@/middleware/auth.middleware.js';

const router = Router();

// All sync endpoints require admin authentication
router.post('/property/:id', authenticate, syncPropertyHandler);
router.post('/booking/:id', authenticate, syncBookingHandler);
router.post('/properties', authenticate, syncAllPropertiesHandler);
router.post('/bookings', authenticate, syncAllBookingsHandler);

// Reconciliation worker operator endpoints
router.get('/reconciliation/status', authenticate, getReconciliationStatusHandler);
router.get('/reconciliation/checkpoint', authenticate, getReconciliationCheckpointHandler);
router.post('/reconciliation/run', authenticate, triggerReconciliationHandler);
router.get('/reconciliation/discrepancies', authenticate, listReconciliationDiscrepanciesHandler);
router.post(
  '/reconciliation/discrepancies/:id/resolve',
  authenticate,
  resolveReconciliationDiscrepancyHandler,
);

export default router;