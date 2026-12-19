import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth.middleware.js';
import { validateBody } from '../validators/booking.validator.js';
import {
  createReportSchema,
  resolveReportSchema,
  createExportSchema,
} from '../validators/report.validator.js';
import {
  createReport,
  listReportsHandler,
  resolveReportHandler,
  assignReportHandler,
  setSeverityHandler,
  addEvidenceHandler,
  getEvidenceHandler,
  deleteEvidenceHandler,
  cleanupEvidenceHandler,
  hidePropertyHandler,
  unhidePropertyHandler,
  escalateReportHandler,
  submitAppealHandler,
  reviewAppealHandler,
  getReportImpactHandler,
  createExportHandler,
  listExportsHandler,
  downloadExportHandler,
} from '../controllers/report.controller.js';

const router = Router();

// POST /api/v1/reports — report a listing or review
router.post('/', authenticate, validateBody(createReportSchema), createReport);

// Moderator/admin role boundary for the moderation queue and workflow actions.
const requireModerator = requireRole('admin', 'moderator');

// GET /api/v1/reports — paginated, filterable moderation queue (moderator-only)
// Supports ?status=&category=&severity=&targetType=&assignedTo=&page=&limit=
router.get('/', authenticate, requireModerator, listReportsHandler);

// PATCH /api/v1/reports/:id/resolve — resolve or dismiss a report (moderator-only)
router.patch(
  '/:id/resolve',
  authenticate,
  requireModerator,
  validateBody(resolveReportSchema),
  resolveReportHandler,
);

// ─── Moderation Workflow ──────────────────────────────────────────────────────

// PATCH /api/v1/reports/:id/assign — assign to moderator
router.patch('/:id/assign', authenticate, requireModerator, assignReportHandler);

// PATCH /api/v1/reports/:id/escalate — hand a pending report to senior review
router.patch('/:id/escalate', authenticate, requireModerator, escalateReportHandler);

// PATCH /api/v1/reports/:id/severity — set severity level
router.patch('/:id/severity', authenticate, requireModerator, setSeverityHandler);

// POST /api/v1/reports/:id/evidence — add evidence
router.post('/:id/evidence', authenticate, requireModerator, addEvidenceHandler);

// GET /api/v1/reports/:id/evidence — view retained evidence (moderator-only, assigned reports)
router.get('/:id/evidence', authenticate, requireRole('admin'), getEvidenceHandler);

// DELETE /api/v1/reports/:id/evidence/:evidenceId — remove retained evidence (moderator-only)
router.delete(
  '/:id/evidence/:evidenceId',
  authenticate,
  requireRole('admin'),
  deleteEvidenceHandler,
);

// POST /api/v1/reports/evidence/cleanup — run retention cleanup (admin-only, audited)
router.post(
  '/evidence/cleanup',
  authenticate,
  requireRole('admin'),
  cleanupEvidenceHandler,
);

// PATCH /api/v1/reports/:id/hide — hide property from search
router.patch('/:id/hide', authenticate, requireModerator, hidePropertyHandler);

// PATCH /api/v1/reports/:id/unhide — unhide property
router.patch('/:id/unhide', authenticate, requireModerator, unhidePropertyHandler);

// POST /api/v1/reports/:id/appeal — host submits appeal (no identifying details exposed)
router.post('/:id/appeal', authenticate, submitAppealHandler);

// PATCH /api/v1/reports/:id/appeal/review — review appeal (moderator-only)
router.patch('/:id/appeal/review', authenticate, requireModerator, reviewAppealHandler);

// GET /api/v1/reports/impact — get report impact stats (aggregate, non-identifying)
router.get('/impact', getReportImpactHandler);

// ─── Report & Analytics Exports ──────────────────────────────────────────────

// POST /api/v1/reports/exports — request a role-scoped export (host or admin)
router.post(
  '/exports',
  authenticate,
  requireRole('host', 'admin'),
  validateBody(createExportSchema),
  createExportHandler,
);

// GET /api/v1/reports/exports — list exports owned by the requesting account
router.get('/exports', authenticate, requireRole('host', 'admin'), listExportsHandler);

// GET /api/v1/reports/exports/:token/download — short-lived, ownership-checked download
router.get(
  '/exports/:token/download',
  authenticate,
  requireRole('host', 'admin'),
  downloadExportHandler,
);

export default router;
