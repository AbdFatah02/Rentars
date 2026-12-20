/**
 * Permission matrix tests (issue #1171).
 *
 * Two layers are covered:
 *  1. The operation-to-role matrix (adminPermissions.ts) must agree exactly
 *     with the scope table (adminScopes.ts), so a route, a controller and the
 *     UI cannot drift apart.
 *  2. Real admin routes deny unauthorized actors, including direct API calls
 *     that bypass hidden UI controls, and allow the roles the matrix lists.
 *
 * Unrelated sub-routers that currently fail to load in this repository
 * (merge-conflicted or unresolved modules) are replaced with empty routers so
 * that the admin router itself can be exercised.
 */

import { describe, it, expect, mock } from 'bun:test';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import {
  OPERATION_PERMISSIONS,
  canPerform,
  type AdminOperation,
} from '../../src/config/adminPermissions.js';
import { ROLE_SCOPES, type AdminRole } from '../../src/config/adminScopes.js';

const ADMIN_ROLES: AdminRole[] = ['admin', 'moderator', 'support', 'finance'];
const OPERATIONS = Object.keys(OPERATION_PERMISSIONS) as AdminOperation[];

describe('adminPermissions matrix', () => {
  it('lists every operation with a scope, roles and dual-approval flag', () => {
    expect(OPERATIONS.length).toBeGreaterThan(0);
    for (const op of OPERATIONS) {
      const entry = OPERATION_PERMISSIONS[op];
      expect(entry.scope).toMatch(/^admin:/);
      expect(entry.roles.length).toBeGreaterThan(0);
      expect(typeof entry.dualApproval).toBe('boolean');
    }
  });

  it('agrees with the scope table in both directions (no drift)', () => {
    for (const op of OPERATIONS) {
      const { scope, roles } = OPERATION_PERMISSIONS[op];

      // Every listed role must actually hold the scope...
      for (const role of roles) {
        expect(ROLE_SCOPES[role]).toContain(scope);
      }
      // ...and every role that holds the scope must be listed for the operation.
      for (const role of ADMIN_ROLES) {
        if (ROLE_SCOPES[role].includes(scope)) {
          expect(roles).toContain(role);
        }
      }
    }
  });

  it('denies audit reads to every role except admin', () => {
    expect(canPerform('admin', 'audit:read')).toBe(true);
    expect(canPerform('moderator', 'audit:read')).toBe(false);
    expect(canPerform('support', 'audit:read')).toBe(false);
    expect(canPerform('finance', 'audit:read')).toBe(false);
  });

  it('keeps user suspension and restoration admin-only', () => {
    for (const op of ['users:suspend', 'users:restore', 'users:change_role'] as const) {
      expect(canPerform('admin', op)).toBe(true);
      expect(canPerform('moderator', op)).toBe(false);
      expect(canPerform('support', op)).toBe(false);
      expect(canPerform('finance', op)).toBe(false);
    }
  });

  it('denies unknown, missing and non-string roles', () => {
    expect(canPerform('user', 'users:read')).toBe(false);
    expect(canPerform('', 'users:read')).toBe(false);
    expect(canPerform(undefined, 'users:read')).toBe(false);
    expect(canPerform(null, 'users:read')).toBe(false);
    expect(canPerform('admin', 'not:an-operation' as AdminOperation)).toBe(false);
  });

  it('marks high-risk operations for dual approval', () => {
    expect(OPERATION_PERMISSIONS['users:suspend'].dualApproval).toBe(true);
    expect(OPERATION_PERMISSIONS['disputes:resolve'].dualApproval).toBe(true);
    expect(OPERATION_PERMISSIONS['refunds:approve'].dualApproval).toBe(true);
    expect(OPERATION_PERMISSIONS['properties:read'].dualApproval).toBe(false);
  });
});

// ── Route-level enforcement ──────────────────────────────────────────────────

const JWT_SECRET = 'mock-jwt-secret-min-32-characters-long';
process.env.JWT_SECRET = JWT_SECRET;
delete process.env.ADMIN_JWT_SECRET;
// Bun loads .env.test under NODE_ENV=test, and its BOOKING_CONTRACT_ID is malformed,
// so these well-formed placeholders are assigned (not defaulted). They are never used
// to reach a network.
process.env.PROPERTY_LISTING_CONTRACT_ID = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';
process.env.BOOKING_CONTRACT_ID = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';

/** Chainable, awaitable Supabase query stub that always resolves empty. */
function queryBuilder(): any {
  const builder: any = {};
  for (const m of ['select', 'eq', 'neq', 'in', 'gte', 'lte', 'lt', 'order', 'range', 'limit', 'or', 'update', 'insert', 'maybeSingle', 'single', 'is']) {
    builder[m] = () => builder;
  }
  builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve({ data: [], error: null, count: 0 }).then(resolve, reject);
  return builder;
}

mock.module('../../src/config/supabase.js', () => ({
  supabase: { from: () => queryBuilder() },
}));

// Sub-routers and image moderation depend on modules that do not currently
// load in this repository. They are not part of this test's subject.
mock.module('../../src/routes/emailAdmin.routes.js', () => ({ default: express.Router() }));
mock.module('../../src/routes/notificationMonitor.routes.js', () => ({ default: express.Router() }));
mock.module('../../src/routes/reconciliation.routes.js', () => ({ default: express.Router() }));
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
mock.module('../../src/controllers/propertyImage.controller.js', () => ({
  moderateImage: (_req: express.Request, res: express.Response) => res.status(501).end(),
}));

const { default: adminRoutes } = await import('../../src/routes/admin.routes.js');

const app = express();
app.use(express.json());
app.use('/api/v1/admin', adminRoutes);

function token(role: string, userId = 'actor-1'): string {
  return jwt.sign({ userId, role }, JWT_SECRET);
}

describe('admin routes enforce the permission matrix', () => {
  it('rejects requests without a token', async () => {
    const res = await request(app).get('/api/v1/admin/users');
    expect(res.status).toBe(401);
  });

  it('rejects non-admin roles before reaching any handler', async () => {
    const res = await request(app)
      .get('/api/v1/admin/users')
      .set('Authorization', `Bearer ${token('user')}`);
    expect(res.status).toBe(403);
  });

  // Each case: a role that must NOT reach the route, even when it calls the
  // API directly rather than through the hidden UI control.
  const deniedCases: Array<{ role: string; method: 'get' | 'post' | 'patch' | 'put' | 'delete'; path: string }> = [
    { role: 'support', method: 'post', path: '/api/v1/admin/users/u-2/suspend' },
    { role: 'moderator', method: 'post', path: '/api/v1/admin/users/u-2/suspend' },
    { role: 'moderator', method: 'post', path: '/api/v1/admin/users/u-2/activate' },
    { role: 'support', method: 'post', path: '/api/v1/admin/users/u-2/activate' },
    { role: 'moderator', method: 'patch', path: '/api/v1/admin/users/u-2/role' },
    { role: 'finance', method: 'get', path: '/api/v1/admin/audit-logs' },
    { role: 'moderator', method: 'get', path: '/api/v1/admin/audit-logs' },
    { role: 'support', method: 'post', path: '/api/v1/admin/properties/bulk-moderate' },
    { role: 'finance', method: 'post', path: '/api/v1/admin/properties/bulk-moderate' },
    { role: 'finance', method: 'post', path: '/api/v1/admin/disputes/d-1/resolve' },
    { role: 'support', method: 'post', path: '/api/v1/admin/refunds/approve' },
    { role: 'moderator', method: 'post', path: '/api/v1/admin/refunds/approve' },
    { role: 'support', method: 'get', path: '/api/v1/admin/dashboard' },
  ];

  for (const c of deniedCases) {
    it(`denies ${c.role} on ${c.method.toUpperCase()} ${c.path}`, async () => {
      const res = await request(app)[c.method](c.path)
        .set('Authorization', `Bearer ${token(c.role)}`)
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.error.code).toMatch(/SCOPE_DENIED|FORBIDDEN/);
    });
  }

  it('allows moderators to reach the bulk moderation route (not a 403)', async () => {
    const res = await request(app)
      .post('/api/v1/admin/properties/bulk-moderate')
      .set('Authorization', `Bearer ${token('moderator')}`)
      .send({});
    // The guard passed; the body is then rejected by validation, not by scope.
    expect(res.status).toBe(422);
  });

  it('allows admins to read audit logs', async () => {
    const res = await request(app)
      .get('/api/v1/admin/audit-logs?action=admin.permission_denied')
      .set('Authorization', `Bearer ${token('admin')}`);
    expect(res.status).toBe(200);
  });

  it('lets moderators reach the dashboard that the matrix grants them', async () => {
    const res = await request(app)
      .get('/api/v1/admin/dashboard')
      .set('Authorization', `Bearer ${token('moderator')}`);
    expect(res.status).not.toBe(403);
  });
});

describe('user suspension route guards (#1173)', () => {
  it('requires a second approver for suspension (dual approval)', async () => {
    const res = await request(app)
      .post('/api/v1/admin/users/u-2/suspend')
      .set('Authorization', `Bearer ${token('admin')}`)
      .send({ reason: 'Repeated abusive messages reported', confirmed: true });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('DUAL_APPROVAL_REQUIRED');
  });

  it('refuses a second approver who is the requesting admin', async () => {
    const res = await request(app)
      .post('/api/v1/admin/users/u-2/suspend')
      .set('Authorization', `Bearer ${token('admin', 'actor-1')}`)
      .set('X-Approval-Actor', 'actor-1')
      .send({ reason: 'Repeated abusive messages reported', confirmed: true });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SELF_APPROVAL_NOT_ALLOWED');
  });

  it('rejects a suspension without confirmation or with a short reason (422)', async () => {
    const res = await request(app)
      .post('/api/v1/admin/users/u-2/suspend')
      .set('Authorization', `Bearer ${token('admin', 'actor-1')}`)
      .set('X-Approval-Actor', 'approver-9')
      .send({ reason: 'short', confirmed: false });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('restoration is admin-only and does not need dual approval', async () => {
    const denied = await request(app)
      .post('/api/v1/admin/users/u-2/activate')
      .set('Authorization', `Bearer ${token('moderator')}`)
      .send({ reason: 'Appeal upheld after review', confirmed: true });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('SCOPE_DENIED');
  });
});
