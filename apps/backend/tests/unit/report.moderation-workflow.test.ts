/**
 * Unit tests for report submission and moderation queue handling (issue #1165).
 *
 * Covers deduplication within the cooldown window (and fail-closed behaviour
 * when the window check cannot be verified), reporter privacy, the explicit
 * status workflow with compare-and-set resolution, and paginated queue bounds.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { supabase } from '../../src/config/supabase.js';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Row = Record<string, unknown>;

const reports: Row[] = [];
const properties = new Map<string, Row>();
const users: Row[] = [];
const notifications: Array<{ userId: string; type: string; payload: Row }> = [];
let nextId = 1;
let failCooldownLookup = false;
let simulateUniqueViolation = false;
let statusChangeBeforeUpdate: string | null = null;

function resetState(): void {
  reports.length = 0;
  properties.clear();
  users.length = 0;
  notifications.length = 0;
  nextId = 1;
  failCooldownLookup = false;
  simulateUniqueViolation = false;
  statusChangeBeforeUpdate = null;
  properties.set('listing-1', {
    id: 'listing-1',
    owner_id: 'host-1',
    deleted_at: null,
    moderation_state: 'visible',
  });
  properties.set('listing-hidden', {
    id: 'listing-hidden',
    owner_id: 'host-1',
    deleted_at: null,
    moderation_state: 'hidden',
  });
  properties.set('listing-deleted', {
    id: 'listing-deleted',
    owner_id: 'host-1',
    deleted_at: '2026-01-01',
    moderation_state: 'visible',
  });
  users.push({ id: 'admin-1', role: 'admin' });
}

type Filter = { key: string; op: 'eq' | 'neq' | 'gte'; value: unknown };
type Ctx = {
  table: string;
  op: 'select' | 'insert' | 'update';
  payload: Row | null;
  filters: Filter[];
  range: [number, number] | null;
  countExact: boolean;
};

function matches(row: Row, filters: Filter[]): boolean {
  return filters.every((f) => {
    const v = row[f.key];
    if (f.op === 'eq') return v === f.value;
    if (f.op === 'neq') return v !== f.value;
    return String(v) >= String(f.value);
  });
}

function resolve(ctx: Ctx): {
  data: unknown;
  error: { message: string; code?: string } | null;
  count?: number;
} {
  if (ctx.table === 'reports') {
    if (ctx.op === 'insert') {
      if (simulateUniqueViolation) {
        return { data: null, error: { message: 'duplicate key', code: '23505' } };
      }
      const row: Row = {
        id: `report-${nextId++}`,
        created_at: new Date().toISOString(),
        status: 'pending',
        ...(ctx.payload as Row),
      };
      reports.push(row);
      return { data: { ...row }, error: null };
    }

    if (ctx.op === 'update') {
      if (statusChangeBeforeUpdate) {
        // Simulate another moderator resolving the report between load and update.
        for (const r of reports) r.status = statusChangeBeforeUpdate;
        statusChangeBeforeUpdate = null;
      }
      const hit = reports.filter((r) => matches(r, ctx.filters));
      for (const r of hit) Object.assign(r, ctx.payload);
      return { data: hit.length ? { ...hit[0] } : null, error: null };
    }

    // select
    if (failCooldownLookup && ctx.filters.some((f) => f.key === 'reporter_id')) {
      return { data: null, error: { message: 'cooldown lookup unavailable' } };
    }
    const hit = reports.filter((r) => matches(r, ctx.filters));
    const sliced = ctx.range ? hit.slice(ctx.range[0], ctx.range[1] + 1) : hit;
    return { data: sliced.map((r) => ({ ...r })), error: null, count: hit.length };
  }

  if (ctx.table === 'properties' && ctx.op === 'select') {
    const id = String(ctx.filters.find((f) => f.key === 'id')?.value);
    const row = properties.get(id);
    return { data: row ? { ...row } : null, error: null };
  }

  if (ctx.table === 'users' && ctx.op === 'select') {
    const hit = users.filter((u) => matches(u, ctx.filters));
    return { data: hit.map((u) => ({ ...u })), error: null };
  }

  return { data: null, error: null };
}

function builder(table: string) {
  const ctx: Ctx = {
    table,
    op: 'select',
    payload: null,
    filters: [],
    range: null,
    countExact: false,
  };
  const run = () => Promise.resolve(resolve(ctx));
  const single = async (fn: (r: { data: unknown; error: unknown }) => unknown) => {
    const r = resolve(ctx);
    const first = Array.isArray(r.data) ? (r.data[0] ?? null) : r.data;
    return fn({ data: first, error: r.error });
  };
  const b: Record<string, unknown> = {
    select: (_cols?: string, opts?: { count?: string }) => {
      if (opts?.count === 'exact') ctx.countExact = true;
      return b;
    },
    insert: (p: Row) => {
      ctx.op = 'insert';
      ctx.payload = p;
      return b;
    },
    update: (p: Row) => {
      ctx.op = 'update';
      ctx.payload = p;
      return b;
    },
    eq: (key: string, value: unknown) => {
      ctx.filters.push({ key, op: 'eq', value });
      return b;
    },
    neq: (key: string, value: unknown) => {
      ctx.filters.push({ key, op: 'neq', value });
      return b;
    },
    gte: (key: string, value: unknown) => {
      ctx.filters.push({ key, op: 'gte', value });
      return b;
    },
    order: () => b,
    limit: () => b,
    range: (from: number, to: number) => {
      ctx.range = [from, to];
      return b;
    },
    single: () => single((r) => r),
    maybeSingle: () => single((r) => r),
    // biome-ignore lint/suspicious/noThenProperty: the fake must be awaitable like the real Supabase builder
    then: (onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
      run().then(onOk, onErr),
  };
  return b;
}

// Spy on the shared client for this file only. Bun has no per-file module
// isolation, so a module-level mock would leak into every other suite that
// runs in the same process.
let fromSpy: { mockRestore: () => void } | undefined;
beforeAll(() => {
  fromSpy = spyOn(supabase, 'from').mockImplementation(((table: string) =>
    builder(table)) as never);
});
afterAll(() => {
  fromSpy?.mockRestore();
});

mock.module('../../src/services/notification.service.js', () => ({
  createNotification: async (userId: string, type: string, payload: Row) => {
    notifications.push({ userId, type, payload });
    return { success: true };
  },
  shouldSendInApp: async () => true,
}));

const { submitReport, resolveReport, getReportQueue, toReporterReport, canTransitionReportStatus } =
  await import('../../src/services/report.service.js');

const DAY_MS = 24 * 60 * 60 * 1000;

describe('report submission: deduplication window', () => {
  beforeEach(resetState);

  it('persists the first report and rejects a repeat inside the window', async () => {
    const first = await submitReport('guest-1', 'property', 'listing-1', 'spam' as never, 'x');
    expect(first.success).toBe(true);

    const second = await submitReport('guest-1', 'property', 'listing-1', 'spam' as never);
    expect(second.success).toBe(false);
    expect(second.success === false && second.statusCode).toBe(409);
    expect(reports).toHaveLength(1);
  });

  it('allows the reporter to report again once the window has elapsed', async () => {
    reports.push({
      id: 'old',
      reporter_id: 'guest-1',
      target_type: 'property',
      target_id: 'listing-1',
      status: 'resolved',
      created_at: new Date(Date.now() - DAY_MS - 60_000).toISOString(),
    });

    const again = await submitReport('guest-1', 'property', 'listing-1', 'spam' as never);
    expect(again.success).toBe(true);
    expect(reports).toHaveLength(2);
  });

  it('does not let one reporter block another reporter', async () => {
    await submitReport('guest-1', 'property', 'listing-1', 'spam' as never);
    const other = await submitReport('guest-2', 'property', 'listing-1', 'spam' as never);
    expect(other.success).toBe(true);
  });

  it('fails closed when the cooldown lookup errors: nothing is persisted', async () => {
    failCooldownLookup = true;
    const result = await submitReport('guest-1', 'property', 'listing-1', 'spam' as never);
    expect(result.success).toBe(false);
    expect(result.success === false && result.statusCode).toBe(503);
    expect(reports).toHaveLength(0);
  });

  it('maps a concurrent unique violation to a 409 conflict', async () => {
    simulateUniqueViolation = true;
    const result = await submitReport('guest-1', 'property', 'listing-1', 'spam' as never);
    expect(result.success === false && result.statusCode).toBe(409);
  });

  it('keeps the database free of a permanent reporter/target uniqueness rule', () => {
    const sql = readFileSync(
      join(
        import.meta.dir,
        '../../database/migrations/00101_reports_drop_permanent_pair_unique.sql'
      ),
      'utf8'
    );
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS reports_reporter_id_target_type_target_id_key/);
  });
});

describe('report submission: target validation and privacy', () => {
  beforeEach(resetState);

  it('rejects reporting your own listing', async () => {
    const result = await submitReport('host-1', 'property', 'listing-1', 'spam' as never);
    expect(result.success === false && result.statusCode).toBe(422);
    expect(reports).toHaveLength(0);
  });

  it('returns the same not-found response for hidden, deleted and missing listings', async () => {
    const hidden = await submitReport('guest-1', 'property', 'listing-hidden', 'spam' as never);
    const deleted = await submitReport('guest-1', 'property', 'listing-deleted', 'spam' as never);
    const missing = await submitReport('guest-1', 'property', 'no-such-listing', 'spam' as never);

    for (const r of [hidden, deleted, missing]) {
      expect(r.success === false && r.statusCode).toBe(404);
      expect(r.success === false && r.error).toBe('Reported item not found');
    }
  });

  it('acknowledges the reporter with a non-identifying receipt only', async () => {
    await submitReport('guest-1', 'property', 'listing-1', 'spam' as never);
    const receipt = notifications.find((n) => n.type === 'report_received');
    expect(receipt?.userId).toBe('guest-1');
    expect(receipt?.payload.status).toBe('received');
    expect(JSON.stringify(receipt?.payload)).not.toMatch(/host-1|admin-1/);
  });

  it('strips identifying fields from the reporter-facing view', () => {
    const view = toReporterReport({
      id: 'r1',
      reporter_id: 'guest-1',
      resolved_by: 'admin-1',
      assigned_to: 'admin-2',
      resolution_note: 'internal',
      status: 'resolved',
    } as never);
    expect(view).toEqual({ id: 'r1', status: 'resolved' } as never);
  });
});

describe('report workflow: explicit transitions', () => {
  it('allows pending to escalated to resolved, but never reopens a closed report', () => {
    expect(canTransitionReportStatus('pending', 'escalated')).toBe(true);
    expect(canTransitionReportStatus('escalated', 'resolved')).toBe(true);
    expect(canTransitionReportStatus('resolved', 'pending')).toBe(false);
    expect(canTransitionReportStatus('dismissed', 'resolved')).toBe(false);
  });
});

describe('report resolution', () => {
  beforeEach(() => {
    resetState();
    reports.push({
      id: 'r-1',
      reporter_id: 'guest-1',
      target_type: 'property',
      target_id: 'listing-1',
      status: 'pending',
      created_at: new Date().toISOString(),
    });
  });

  it('requires a non-empty resolution note for the audit trail', async () => {
    const result = await resolveReport('r-1', 'admin-1', 'resolved', '   ');
    expect(result.success === false && result.statusCode).toBe(400);
    expect(reports[0].status).toBe('pending');
  });

  it('resolves with a note and sends the reporter only the outcome', async () => {
    const result = await resolveReport('r-1', 'admin-1', 'resolved', 'Listing removed');
    expect(result.success).toBe(true);
    expect(reports[0]).toMatchObject({ status: 'resolved', resolved_by: 'admin-1' });
    const outcome = notifications.find((n) => n.type === 'report_outcome');
    expect(outcome?.payload.outcome).toBe('actioned');
    expect(JSON.stringify(outcome?.payload)).not.toMatch(/admin-1|Listing removed/);
  });

  it('refuses to move a closed report to another decision', async () => {
    await resolveReport('r-1', 'admin-1', 'dismissed', 'Not valid');
    const second = await resolveReport('r-1', 'admin-1', 'resolved', 'Changed my mind');
    expect(second.success === false && second.statusCode).toBe(409);
    expect(reports[0].status).toBe('dismissed');
  });

  it('a concurrent decision that lands first wins; the second gets a retry conflict', async () => {
    statusChangeBeforeUpdate = 'escalated';
    const result = await resolveReport('r-1', 'admin-1', 'resolved', 'Done');
    expect(result.success === false && result.statusCode).toBe(409);
    expect(result.success === false && result.error).toMatch(/please retry/i);
  });
});

describe('moderator queue pagination', () => {
  beforeEach(() => {
    resetState();
    for (let i = 0; i < 25; i += 1) {
      reports.push({
        id: `q-${i}`,
        reporter_id: `guest-${i}`,
        target_type: 'property',
        target_id: 'listing-1',
        status: i % 5 === 0 ? 'escalated' : 'pending',
        created_at: new Date().toISOString(),
      });
    }
  });

  it('returns totals and hasMore for a page of the queue', async () => {
    const page = await getReportQueue({ page: 1, pageSize: 10 });
    expect(page.success).toBe(true);
    if (!page.success || !page.data) throw new Error('expected success');
    expect(page.data.items).toHaveLength(10);
    expect(page.data.total).toBe(25);
    expect(page.data.totalPages).toBe(3);
    expect(page.data.hasMore).toBe(true);
  });

  it('clamps unsafe page and size values', async () => {
    const page = await getReportQueue({ page: -4, pageSize: 10_000 });
    if (!page.success || !page.data) throw new Error('expected success');
    expect(page.data.page).toBe(1);
    expect(page.data.pageSize).toBe(100);
    expect(page.data.items).toHaveLength(25);
    expect(page.data.hasMore).toBe(false);
  });

  it('filters by status before paginating', async () => {
    const page = await getReportQueue({ status: 'escalated', page: 1, pageSize: 20 });
    if (!page.success || !page.data) throw new Error('expected success');
    expect(page.data.total).toBe(5);
    expect(page.data.items.every((r) => r.status === 'escalated')).toBe(true);
  });

  it('returns an empty page with zero pages when nothing matches', async () => {
    const page = await getReportQueue({ status: 'dismissed' });
    if (!page.success || !page.data) throw new Error('expected success');
    expect(page.data.total).toBe(0);
    expect(page.data.totalPages).toBe(0);
    expect(page.data.hasMore).toBe(false);
  });
});
