/**
 * Bulk property review tests (issue #1174).
 *
 * The real moderation service and the real admin route run against an
 * in-memory store. The store emulates the parts of the database that the
 * guarantees depend on: a moderation change bumps `version` (migration 00065),
 * and a compare-and-set write matches nothing when the version is stale.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// ── In-memory store ──────────────────────────────────────────────────────────

type Row = Record<string, any>;

const store: {
  tables: Record<string, Row[]>;
  filterLog: Array<{ table: string; op: string; col?: string; val?: unknown }>;
  cacheDeletes: string[];
} = { tables: {}, filterLog: [], cacheDeletes: [] };

function table(name: string): Row[] {
  if (!store.tables[name]) store.tables[name] = [];
  return store.tables[name];
}

function builder(name: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let update: Row | null = null;
  let insert: Row | null = null;
  let range: [number, number] | null = null;

  const execute = (): { data: any; error: null; count: number } => {
    if (insert) {
      const row = { id: `${name}-${table(name).length + 1}`, ...insert };
      table(name).push(row);
      return { data: row, error: null, count: 1 };
    }
    const matched = table(name).filter((r) => filters.every((f) => f(r)));
    if (update) {
      for (const row of matched) {
        const before = { ...row };
        Object.assign(row, update);
        // Emulate migration 00065: moderation-relevant changes bump the version.
        if (name === 'properties' && (before.moderation_state !== row.moderation_state || before.status !== row.status)) {
          row.version = (before.version ?? 0) + 1;
        }
      }
      return { data: matched, error: null, count: matched.length };
    }
    const page = range ? matched.slice(range[0], range[1] + 1) : matched;
    return { data: page, error: null, count: matched.length };
  };

  const b: any = {};
  b.select = () => b;
  b.eq = (col: string, val: unknown) => {
    store.filterLog.push({ table: name, op: 'eq', col, val });
    filters.push((r) => r[col] === val);
    return b;
  };
  b.in = (col: string, vals: unknown[]) => {
    store.filterLog.push({ table: name, op: 'in', col, val: vals });
    filters.push((r) => vals.includes(r[col]));
    return b;
  };
  b.or = (expr: string) => {
    store.filterLog.push({ table: name, op: 'or', val: expr });
    return b;
  };
  b.order = () => b;
  b.limit = () => b;
  b.range = (from: number, to: number) => {
    range = [from, to];
    return b;
  };
  b.update = (values: Row) => {
    update = values;
    return b;
  };
  b.insert = (values: Row) => {
    insert = values;
    return b;
  };
  b.maybeSingle = async () => {
    const { data } = execute();
    return { data: Array.isArray(data) ? data[0] ?? null : data, error: null };
  };
  b.single = b.maybeSingle;
  b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(execute()).then(resolve, reject);
  return b;
}

mock.module('../../src/config/supabase.js', () => ({
  supabase: {
    from: (name: string) => builder(name),
    rpc: async () => ({ data: 1, error: null }),
  },
}));

mock.module('../../src/services/cache.service.js', () => ({
  del: async (key: string) => {
    store.cacheDeletes.push(key);
  },
  get: async () => null,
  set: async () => {},
}));

// Unrelated sub-routers that do not load in this repository.
mock.module('../../src/routes/emailAdmin.routes.js', () => ({ default: express.Router() }));
mock.module('../../src/routes/notificationMonitor.routes.js', () => ({ default: express.Router() }));
mock.module('../../src/routes/reconciliation.routes.js', () => ({ default: express.Router() }));
mock.module('../../src/controllers/propertyImage.controller.js', () => ({
  moderateImage: (_req: express.Request, res: express.Response) => res.status(501).end(),
}));
mock.module('../../src/services/booking.service.js', () => ({
  BookingService: class {
    async transitionStatus() {
      return { success: true };
    }
  },
}));
mock.module('../../src/services/rateLimitStore.service.js', () => ({
  rateLimitStore: { getSummary: async () => ({ total: 0, byRoute: [] }), record: async () => {} },
}));
mock.module('../../src/services/searchAnalytics.service.js', () => ({
  getTopQueries: async () => ({ success: true, data: [] }),
  getZeroResultQueries: async () => ({ success: true, data: [] }),
  getDailySearchVolume: async () => ({ success: true, data: [] }),
}));

// Bun loads .env.test under NODE_ENV=test; its BOOKING_CONTRACT_ID is malformed.
process.env.PROPERTY_LISTING_CONTRACT_ID = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';
process.env.BOOKING_CONTRACT_ID = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';
process.env.JWT_SECRET = 'mock-jwt-secret-min-32-characters-long';

const propertyService = await import('../../src/services/property.service.js');
const { default: adminRoutes } = await import('../../src/routes/admin.routes.js');

const ADMIN = '00000000-0000-4000-8000-00000000000a';
const MODERATOR = '00000000-0000-4000-8000-00000000000b';
const P1 = '00000000-0000-4000-8000-0000000000a1';
const P2 = '00000000-0000-4000-8000-0000000000a2';
const P3 = '00000000-0000-4000-8000-0000000000a3';
const REASON = 'Listing photos violate the content policy';

function seedProperties(): void {
  store.tables = {
    properties: [
      { id: P1, title: 'Loft', status: 'available', moderation_state: 'visible', version: 1, owner_id: ADMIN },
      { id: P2, title: 'Studio', status: 'available', moderation_state: 'visible', version: 3, owner_id: ADMIN },
      { id: P3, title: 'Villa', status: 'available', moderation_state: 'visible', version: 1, owner_id: ADMIN },
    ],
    audit_logs: [],
    property_versions: [],
    wishlists: [],
  };
  store.filterLog = [];
  store.cacheDeletes = [];
}

function token(role: string, userId = ADMIN): string {
  return jwt.sign({ userId, role }, process.env.JWT_SECRET as string);
}

const app = express();
app.use(express.json());
app.use('/api/v1/admin', adminRoutes);

describe('bulkModerateProperties (service)', () => {
  beforeEach(seedProperties);

  it('applies a change only to the listing version the admin reviewed', async () => {
    const result = await propertyService.bulkModerateProperties(
      [{ id: P1, expectedVersion: 1, action: 'hide', reason: REASON }],
      ADMIN,
    );
    expect(result.success).toBe(true);
    expect(result.data?.[0]).toMatchObject({ id: P1, success: true, moderation_state: 'hidden', version: 2 });
    expect(table('properties').find((p) => p.id === P1)!.moderation_state).toBe('hidden');
  });

  it('reports a stale selection individually and does not change the listing', async () => {
    // P2 is at version 3; the admin reviewed version 2.
    const result = await propertyService.bulkModerateProperties(
      [{ id: P2, expectedVersion: 2, action: 'reject', reason: REASON }],
      ADMIN,
    );
    expect(result.success).toBe(true);
    expect(result.data?.[0]).toMatchObject({ id: P2, success: false, code: 'STALE_VERSION' });
    const row = table('properties').find((p) => p.id === P2)!;
    expect(row.moderation_state).toBe('visible');
    expect(row.version).toBe(3);
  });

  it('handles partial failure: valid items apply, stale and missing items are reported', async () => {
    const result = await propertyService.bulkModerateProperties(
      [
        { id: P1, expectedVersion: 1, action: 'hide', reason: REASON },
        { id: P2, expectedVersion: 1, action: 'hide', reason: REASON }, // stale
        { id: '00000000-0000-4000-8000-0000000000ff', expectedVersion: 1, action: 'hide', reason: REASON },
        { id: P3, expectedVersion: 1, action: 'approve', reason: REASON }, // already visible: no change
      ],
      ADMIN,
    );
    expect(result.success).toBe(true);
    const byId = Object.fromEntries((result.data ?? []).map((r) => [r.id, r]));
    expect(byId[P1]).toMatchObject({ success: true });
    expect(byId[P2]).toMatchObject({ success: false, code: 'STALE_VERSION' });
    expect(byId['00000000-0000-4000-8000-0000000000ff']).toMatchObject({ success: false, code: 'NOT_FOUND' });
    expect(table('properties').find((p) => p.id === P1)!.moderation_state).toBe('hidden');
    expect(table('properties').find((p) => p.id === P2)!.moderation_state).toBe('visible');
  });

  it('refuses a selection that names the same listing twice', async () => {
    const result = await propertyService.bulkModerateProperties(
      [
        { id: P1, expectedVersion: 1, action: 'hide', reason: REASON },
        { id: P1, expectedVersion: 1, action: 'hide', reason: REASON },
      ],
      ADMIN,
    );
    expect(result).toMatchObject({ success: false, statusCode: 400 });
    expect(table('properties').find((p) => p.id === P1)!.moderation_state).toBe('visible');
  });

  it('refuses an empty selection and one above the batch limit', async () => {
    expect((await propertyService.bulkModerateProperties([], ADMIN)).statusCode).toBe(400);
    const tooMany = Array.from({ length: propertyService.BULK_MODERATION_MAX_ITEMS + 1 }, (_, i) => ({
      id: `id-${i}`,
      expectedVersion: 1,
      action: 'hide' as const,
      reason: REASON,
    }));
    expect((await propertyService.bulkModerateProperties(tooMany, ADMIN)).statusCode).toBe(400);
  });

  it('requires a reason on every item', async () => {
    const result = await propertyService.bulkModerateProperties(
      [{ id: P1, expectedVersion: 1, action: 'hide', reason: '   ' }],
      ADMIN,
    );
    expect(result.success).toBe(true);
    expect(result.data?.[0]).toMatchObject({ success: false });
    expect(table('properties').find((p) => p.id === P1)!.moderation_state).toBe('visible');
  });

  it('invalidates the cached listing and the public caches for every applied change', async () => {
    await propertyService.bulkModerateProperties(
      [{ id: P1, expectedVersion: 1, action: 'hide', reason: REASON }],
      ADMIN,
    );
    expect(store.cacheDeletes).toContain(`property:${P1}`);
    expect(store.cacheDeletes).toContain('properties:all');
    expect(store.cacheDeletes).toContain('properties:featured');
  });

  it('does not invalidate caches for an item that was not changed', async () => {
    await propertyService.bulkModerateProperties(
      [{ id: P2, expectedVersion: 1, action: 'hide', reason: REASON }],
      ADMIN,
    );
    expect(store.cacheDeletes).not.toContain(`property:${P2}`);
  });
});

describe('public visibility of moderated listings', () => {
  it('filters public reads to visible listings', () => {
    const calls: string[] = [];
    const fake: any = {
      or: (expr: string) => {
        calls.push(`or:${expr}`);
        return fake;
      },
      eq: (col: string, val: string) => {
        calls.push(`eq:${col}=${val}`);
        return fake;
      },
    };
    propertyService.applyPublicVisibility(fake);
    expect(calls).toContain('eq:moderation_state=visible');
  });
});

describe('moderation queue filters', () => {
  it('applies status and moderation state filters to the queue query', async () => {
    store.filterLog = [];
    await propertyService.getModerationQueue({ status: 'available', moderation_state: 'hidden' });
    expect(store.filterLog).toContainEqual({ table: 'properties', op: 'eq', col: 'status', val: 'available' });
    expect(store.filterLog).toContainEqual({ table: 'properties', op: 'eq', col: 'moderation_state', val: 'hidden' });
  });
});

describe('POST /api/v1/admin/properties/bulk-moderate (route)', () => {
  beforeEach(seedProperties);

  const body = (items: Array<Record<string, unknown>>) => ({ items });

  it('lets a moderator apply a batch and returns per-item outcomes', async () => {
    const res = await request(app)
      .post('/api/v1/admin/properties/bulk-moderate')
      .set('Authorization', `Bearer ${token('moderator', MODERATOR)}`)
      .send(
        body([
          { id: P1, expectedVersion: 1, action: 'hide', reason: REASON },
          { id: P2, expectedVersion: 1, action: 'hide', reason: REASON },
        ]),
      );
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ requested: 2, succeeded: 1, failed: 1 });
    const byId = Object.fromEntries(res.body.data.map((r: any) => [r.id, r]));
    expect(byId[P1].success).toBe(true);
    expect(byId[P2]).toMatchObject({ success: false, code: 'STALE_VERSION' });
  });

  it('writes one audit row per applied change, with the reason, and none for the stale item', async () => {
    await request(app)
      .post('/api/v1/admin/properties/bulk-moderate')
      .set('Authorization', `Bearer ${token('moderator', MODERATOR)}`)
      .send(
        body([
          { id: P1, expectedVersion: 1, action: 'hide', reason: REASON },
          { id: P2, expectedVersion: 1, action: 'hide', reason: REASON },
        ]),
      );
    const audits = table('audit_logs').filter((a) => a.action === 'admin.property_moderate');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_id: MODERATOR, target_type: 'property', target_id: P1 });
    expect(audits[0].metadata.reason).toBe(REASON);
  });

  it('rejects a body that does not name a valid action, reason or version (422)', async () => {
    const res = await request(app)
      .post('/api/v1/admin/properties/bulk-moderate')
      .set('Authorization', `Bearer ${token('admin')}`)
      .send(body([{ id: P1, expectedVersion: 1, action: 'delete', reason: REASON }]));
    expect(res.status).toBe(422);
    expect(table('properties').find((p) => p.id === P1)!.moderation_state).toBe('visible');
  });

  it('rejects a reason shorter than the policy minimum (422)', async () => {
    const res = await request(app)
      .post('/api/v1/admin/properties/bulk-moderate')
      .set('Authorization', `Bearer ${token('admin')}`)
      .send(body([{ id: P1, expectedVersion: 1, action: 'hide', reason: 'short' }]));
    expect(res.status).toBe(422);
  });

  it('refuses support and finance before the body is read (403)', async () => {
    for (const role of ['support', 'finance']) {
      const res = await request(app)
        .post('/api/v1/admin/properties/bulk-moderate')
        .set('Authorization', `Bearer ${token(role)}`)
        .send(body([{ id: P1, expectedVersion: 1, action: 'hide', reason: REASON }]));
      expect(res.status).toBe(403);
    }
    expect(table('properties').find((p) => p.id === P1)!.moderation_state).toBe('visible');
  });
});
