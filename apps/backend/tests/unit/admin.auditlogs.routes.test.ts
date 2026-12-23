/**
 * Route-level tests for GET /admin/audit-logs — admin-only, bounded, filterable (#1172).
 *
 * Mocks the Supabase client and the unrelated sub-routers that do not load in
 * this repository, so the real admin router, scope guard and audit service run.
 */

import { describe, it, expect, mock } from 'bun:test';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const ADMIN_JWT_SECRET = 'mock-jwt-secret-min-32-characters-long';
process.env.JWT_SECRET = ADMIN_JWT_SECRET;
delete process.env.ADMIN_JWT_SECRET;
// Bun loads .env.test under NODE_ENV=test, whose BOOKING_CONTRACT_ID is malformed.
process.env.PROPERTY_LISTING_CONTRACT_ID = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';
process.env.BOOKING_CONTRACT_ID = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';

const orderBuilder = { limit: mock(async () => ({ data: [], error: null })) };
const selectBuilder: any = { order: mock(() => orderBuilder) };
selectBuilder.eq = mock(() => selectBuilder);
selectBuilder.gte = mock(() => selectBuilder);
selectBuilder.lte = mock(() => selectBuilder);
const mockSelect = mock(() => selectBuilder);

mock.module('../../src/config/supabase.js', () => ({
  supabase: { from: mock((_: string) => ({ select: mockSelect })) },
}));

mock.module('../../src/services/rateLimitStore.service.js', () => ({
  rateLimitStore: { getSummary: mock(async () => ({ total: 0, byRoute: [] })), record: mock(async () => {}) },
}));
mock.module('../../src/services/searchAnalytics.service.js', () => ({
  getTopQueries: mock(async () => ({ success: true, data: [] })),
  getZeroResultQueries: mock(async () => ({ success: true, data: [] })),
  getDailySearchVolume: mock(async () => ({ success: true, data: [] })),
}));
mock.module('../../src/services/booking.service.js', () => ({
  BookingService: class {
    async transitionStatus() {
      return { success: true };
    }
  },
}));
mock.module('../../src/routes/emailAdmin.routes.js', () => ({ default: express.Router() }));
mock.module('../../src/routes/notificationMonitor.routes.js', () => ({ default: express.Router() }));
mock.module('../../src/routes/reconciliation.routes.js', () => ({ default: express.Router() }));
mock.module('../../src/controllers/propertyImage.controller.js', () => ({
  moderateImage: (_req: express.Request, res: express.Response) => res.status(501).end(),
}));

const { default: adminRoutes } = await import('../../src/routes/admin.routes.js');

function adminToken(role?: string): string {
  return jwt.sign({ userId: 'admin-1', role }, ADMIN_JWT_SECRET);
}

const app = express();
app.use(express.json());
app.use('/api/v1/admin', adminRoutes);

describe('GET /api/v1/admin/audit-logs', () => {
  it('rejects requests with no token', async () => {
    const res = await request(app).get('/api/v1/admin/audit-logs');
    expect(res.status).toBe(401);
  });

  it('rejects a non-admin role with 403', async () => {
    const res = await request(app)
      .get('/api/v1/admin/audit-logs')
      .set('Authorization', `Bearer ${adminToken('user')}`);
    expect(res.status).toBe(403);
  });

  it('denies every non-admin admin-family role (audit records are admin-only)', async () => {
    for (const role of ['moderator', 'support', 'finance']) {
      const res = await request(app)
        .get('/api/v1/admin/audit-logs')
        .set('Authorization', `Bearer ${adminToken(role)}`);
      expect(res.status).toBe(403);
    }
  });

  it('allows an admin to list audit logs as a bounded page', async () => {
    const res = await request(app)
      .get('/api/v1/admin/audit-logs')
      .set('Authorization', `Bearer ${adminToken('admin')}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.meta.limit).toBe(50);
    expect(res.body.meta).toHaveProperty('next_cursor');
  });

  it('caps the requested page size at 100', async () => {
    const res = await request(app)
      .get('/api/v1/admin/audit-logs?limit=5000')
      .set('Authorization', `Bearer ${adminToken('admin')}`);
    expect(res.status).toBe(200);
    expect(res.body.meta.limit).toBe(100);
  });

  it('passes a status/action filter through to the query builder', async () => {
    const res = await request(app)
      .get('/api/v1/admin/audit-logs?action=report.resolved&limit=10')
      .set('Authorization', `Bearer ${adminToken('admin')}`);
    expect(res.status).toBe(200);
    expect(selectBuilder.eq).toHaveBeenCalledWith('action', 'report.resolved');
  });

  it('applies a time range', async () => {
    const res = await request(app)
      .get('/api/v1/admin/audit-logs?since=2026-01-01T00:00:00Z&until=2026-02-01T00:00:00Z')
      .set('Authorization', `Bearer ${adminToken('admin')}`);
    expect(res.status).toBe(200);
    expect(selectBuilder.gte).toHaveBeenCalledWith('created_at', '2026-01-01T00:00:00Z');
    expect(selectBuilder.lte).toHaveBeenCalledWith('created_at', '2026-02-01T00:00:00Z');
  });

  it('rejects an inverted time range with 400', async () => {
    const res = await request(app)
      .get('/api/v1/admin/audit-logs?since=2026-02-01T00:00:00Z&until=2026-01-01T00:00:00Z')
      .set('Authorization', `Bearer ${adminToken('admin')}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects an invalid (non-UUID) actorId filter with 400', async () => {
    const res = await request(app)
      .get('/api/v1/admin/audit-logs?actorId=not-a-uuid')
      .set('Authorization', `Bearer ${adminToken('admin')}`);
    expect(res.status).toBe(400);
  });

  it('exposes no update or delete route for audit entries', async () => {
    for (const method of ['patch', 'put', 'delete'] as const) {
      const res = await request(app)[method]('/api/v1/admin/audit-logs/log-1')
        .set('Authorization', `Bearer ${adminToken('admin')}`)
        .send({});
      expect(res.status).toBe(404);
    }
  });
});
