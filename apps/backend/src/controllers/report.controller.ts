import type { Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.js';
import { submitReport, listReports, resolveReport } from '../services/report.service.js';
import type { ReportStatus, ReportTargetType } from '../services/report.service.js';
import {
  createExport,
  getExportDownload,
  listExportsForOwner,
  isExportDataset,
  isExportRole,
} from '../services/export.service.js';

export async function createReport(req: AuthRequest, res: Response): Promise<void> {
  const reporterId = req.userId;
  if (!reporterId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { targetType, targetId, reason, details } = req.body;
  const result = await submitReport(reporterId, targetType, targetId, reason, details);

  if (!result.success) {
    res.status(result.conflict ? 409 : (result.statusCode ?? 400)).json({ error: result.error });
    return;
  }

  res.status(201).json(result.data);
}

export async function listReportsHandler(req: AuthRequest, res: Response): Promise<void> {
  const status = req.query.status as ReportStatus | undefined;
  const targetType = req.query.targetType as ReportTargetType | undefined;
  const severity = req.query.severity as string | undefined;
  const assignedTo = req.query.assignedTo as string | undefined;
  const page = req.query.page !== undefined ? Number(req.query.page) : undefined;
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;

  if (page !== undefined && (!Number.isInteger(page) || page < 1)) {
    res.status(400).json({ error: 'page must be a positive integer' });
    return;
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
    res.status(400).json({ error: 'limit must be an integer between 1 and 100' });
    return;
  }

  const result = await listReports({
    status,
    targetType,
    severity,
    assignedTo,
    page,
    limit,
  });

  if (!result.success) {
    res.status(result.statusCode ?? 500).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function resolveReportHandler(req: AuthRequest, res: Response): Promise<void> {
  const resolverId = req.userId;
  if (!resolverId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { status, resolutionNote } = req.body;
  const result = await resolveReport(req.params.id, resolverId, status, resolutionNote);

  if (!result.success) {
    res.status(result.statusCode ?? (result.error === 'Report not found' ? 404 : 400)).json({
      error: result.error,
    });
    return;
  }

  res.json(result.data);
}

// ─── Moderation Workflow ──────────────────────────────────────────────────────

export async function assignReportHandler(req: AuthRequest, res: Response): Promise<void> {
  const { moderatorId } = req.body;
  if (!moderatorId) {
    res.status(400).json({ error: 'moderatorId is required' });
    return;
  }

  const { assignReport } = await import('../services/report.service.js');
  const result = await assignReport(req.params.id, moderatorId);

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function setSeverityHandler(req: AuthRequest, res: Response): Promise<void> {
  const { severity } = req.body;
  if (!severity) {
    res.status(400).json({ error: 'severity is required' });
    return;
  }

  const { setSeverity } = await import('../services/report.service.js');
  const result = await setSeverity(req.params.id, severity);

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function addEvidenceHandler(req: AuthRequest, res: Response): Promise<void> {
  const actorId = req.userId;
  if (!actorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { type, url, description, reference } = req.body ?? {};
  if (!type || (!url && !reference)) {
    res.status(400).json({ error: 'type and either url or reference are required' });
    return;
  }

  const { addEvidence } = await import('../services/report.service.js');
  const result = await addEvidence(
    req.params.id,
    { type, url, description, reference },
    actorId,
  );

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function hidePropertyHandler(req: AuthRequest, res: Response): Promise<void> {
  const moderatorId = req.userId;
  if (!moderatorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { hideProperty } = await import('../services/report.service.js');
  const result = await hideProperty(req.params.id, moderatorId);

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function unhidePropertyHandler(req: AuthRequest, res: Response): Promise<void> {
  const moderatorId = req.userId;
  if (!moderatorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { unhideProperty } = await import('../services/report.service.js');
  const result = await unhideProperty(req.params.id, moderatorId);

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function escalateReportHandler(req: AuthRequest, res: Response): Promise<void> {
  const moderatorId = req.userId;
  if (!moderatorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { escalateReport } = await import('../services/report.service.js');
  const result = await escalateReport(req.params.id as string, moderatorId, req.body?.note);

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function submitAppealHandler(req: AuthRequest, res: Response): Promise<void> {
  const hostId = req.userId;
  if (!hostId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { appealReason } = req.body;
  if (!appealReason || typeof appealReason !== 'string') {
    res.status(400).json({ error: 'appealReason is required' });
    return;
  }

  const { submitAppeal } = await import('../services/report.service.js');
  const result = await submitAppeal(req.params.id, hostId, appealReason);

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function reviewAppealHandler(req: AuthRequest, res: Response): Promise<void> {
  const moderatorId = req.userId;
  if (!moderatorId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { approved } = req.body;
  if (typeof approved !== 'boolean') {
    res.status(400).json({ error: 'approved (boolean) is required' });
    return;
  }

  const { reviewAppeal } = await import('../services/report.service.js');
  const result = await reviewAppeal(req.params.id, moderatorId, approved);

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

export async function getReportImpactHandler(req: AuthRequest, res: Response): Promise<void> {
  const { targetType, targetId } = req.query;
  if (!targetType || !targetId) {
    res.status(400).json({ error: 'targetType and targetId are required' });
    return;
  }

  const { getReportImpact } = await import('../services/report.service.js');
  const result = await getReportImpact(
    targetType as string,
    targetId as string,
  );

  if (!result.success) {
    res.status(result.statusCode ?? 500).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

// ─── Message Reports ─────────────────────────────────────────────────────────

export async function createMessageReportHandler(req: AuthRequest, res: Response): Promise<void> {
  const reporterId = req.userId;
  if (!reporterId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { messageId, reason, details } = req.body ?? {};
  if (!messageId || typeof messageId !== 'string') {
    res.status(400).json({ error: 'messageId is required' });
    return;
  }
  if (!reason || typeof reason !== 'string') {
    res.status(400).json({ error: 'reason is required' });
    return;
  }

  const { submitMessageReport } = await import('../services/report.service.js');
  const result = await submitMessageReport(reporterId, messageId, reason, details);

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.status(201).json(result.data);
}

export async function getMessageReportEvidenceHandler(req: AuthRequest, res: Response): Promise<void> {
  const reviewerId = req.userId;
  if (!reviewerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { hasModerationEvidenceScope } = await import('../middleware/auth.middleware.js');
  if (!hasModerationEvidenceScope(req)) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  const { getMessageReportEvidence } = await import('../services/report.service.js');
  const result = await getMessageReportEvidence(req.params.id as string, reviewerId);

  if (!result.success) {
    res.status(result.statusCode ?? 404).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

// ─── Report & Analytics Exports ──────────────────────────────────────────────

export async function createExportHandler(req: AuthRequest, res: Response): Promise<void> {
  const ownerId = req.userId;
  if (!ownerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { dataset, role } = req.body ?? {};
  if (!isExportDataset(dataset)) {
    res.status(400).json({ error: 'Unsupported dataset' });
    return;
  }
  if (!isExportRole(role)) {
    res.status(400).json({ error: 'Unsupported role projection' });
    return;
  }

  const result = await createExport({ ownerId, dataset, role });

  if (!result.success) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }

  res.status(201).json(result.data);
}

export async function downloadExportHandler(req: AuthRequest, res: Response): Promise<void> {
  const requesterId = req.userId;
  if (!requesterId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const token = typeof req.params.token === 'string' ? req.params.token : '';
  if (!token) {
    res.status(400).json({ error: 'token is required' });
    return;
  }

  const result = await getExportDownload(token, requesterId);

  if (!result.success || !result.data) {
    res.status(result.statusCode ?? 400).json({ error: result.error });
    return;
  }
  const download = result.data;

  res.setHeader('Content-Type', download.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${download.filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Stream the bounded-memory export body to the client.
  download.stream.pipe(res);
}

export async function listExportsHandler(req: AuthRequest, res: Response): Promise<void> {
  const ownerId = req.userId;
  if (!ownerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await listExportsForOwner(ownerId);

  if (!result.success) {
    res.status(result.statusCode ?? 500).json({ error: result.error });
    return;
  }

  res.json(result.data);
}
