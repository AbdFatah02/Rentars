/**
 * Unit tests for the audit log service — recording and listing entries.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test';

const mockSingle = mock(async () => ({ data: null, error: null }));
const mockInsert = mock(() => ({ select: () => ({ single: mockSingle }) }));

const limitBuilder: any = {};
const orderBuilder: any = { limit: mock(async () => ({ data: [], error: null })) };
Object.assign(limitBuilder, orderBuilder);

const selectBuilder: any = { order: mock(() => orderBuilder) };
selectBuilder.eq = mock(() => selectBuilder);
selectBuilder.gte = mock(() => selectBuilder);
selectBuilder.lte = mock(() => selectBuilder);
selectBuilder.lt = mock(() => selectBuilder);
const mockSelect = mock(() => selectBuilder);

const mockSupabase = {
  from: mock((_: string) => ({
    select: mockSelect,
    insert: mockInsert,
  })),
};

mock.module('../../src/config/supabase.js', () => ({ supabase: mockSupabase }));

const {
  record,
  listAuditLogs,
  clampPageSize,
  resolveRetentionDays,
  isAuditEntryExpired,
  FALLBACK_RETENTION_DAYS,
} = await import('../../src/services/auditLog.service.js');

describe('auditLog.service', () => {
  beforeEach(() => {
    mockSingle.mockClear();
    mockInsert.mockClear();
  });

  describe('record', () => {
    it('inserts an audit entry with actor, action, target, and metadata', async () => {
      mockSingle.mockImplementationOnce(async () => ({
        data: {
          id: 'log-1',
          actor_id: 'admin-1',
          action: 'review.approve',
          target_type: 'review',
          target_id: 'review-1',
          metadata: {},
          created_at: new Date().toISOString(),
        },
        error: null,
      }));

      const result = await record('admin-1', 'review.approve', 'review', 'review-1');

      expect(result.success).toBe(true);
      expect(mockInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          actor_id: 'admin-1',
          action: 'review.approve',
          target_type: 'review',
          target_id: 'review-1',
        }),
      );
    });

    it('does not throw when the insert fails', async () => {
      mockSingle.mockImplementationOnce(async () => ({
        data: null,
        error: { message: 'db unavailable' },
      }));

      const result = await record('admin-1', 'report.resolved', 'report', 'report-1');
      expect(result.success).toBe(false);
    });
  });

  describe('listAuditLogs', () => {
    it('returns an empty list when there are no entries', async () => {
      const result = await listAuditLogs();
      expect(result.success).toBe(true);
      expect(result.data?.entries).toEqual([]);
    });

    it('clamps limit to the 1-200 range', async () => {
      const result = await listAuditLogs({ limit: 5000 });
      expect(result.success).toBe(true);
    });
  });
});

describe('auditLog.service listing bounds and filters (#1172)', () => {
  beforeEach(() => {
    orderBuilder.limit.mockClear();
    selectBuilder.eq.mockClear();
    selectBuilder.gte.mockClear();
    selectBuilder.lte.mockClear();
    selectBuilder.lt.mockClear();
  });

  it('defaults to 50 rows and never asks for more than 100', () => {
    expect(clampPageSize(undefined)).toBe(50);
    expect(clampPageSize(Number.NaN)).toBe(50);
    expect(clampPageSize(0)).toBe(1);
    expect(clampPageSize(5000)).toBe(100);
    expect(clampPageSize(25.9)).toBe(25);
  });

  it('fetches one extra row so the page knows whether more exist', async () => {
    await listAuditLogs({ limit: 5000 });
    // Max page 100 plus one probe row.
    expect(orderBuilder.limit).toHaveBeenLastCalledWith(101);
  });

  it('returns a next cursor when more rows exist, and drops the probe row', async () => {
    const rows = [
      { id: 'a', created_at: '2026-12-02T00:00:00Z' },
      { id: 'b', created_at: '2026-12-01T00:00:00Z' },
      { id: 'c', created_at: '2026-11-30T00:00:00Z' },
    ];
    orderBuilder.limit.mockImplementationOnce(async () => ({ data: rows, error: null }));

    const result = await listAuditLogs({ limit: 2 });
    expect(result.success).toBe(true);
    expect(result.data?.entries.map((e) => e.id)).toEqual(['a', 'b']);
    expect(result.data?.nextCursor).toBe('2026-12-01T00:00:00Z');
  });

  it('returns no cursor on the last page', async () => {
    orderBuilder.limit.mockImplementationOnce(async () => ({
      data: [{ id: 'a', created_at: '2026-12-02T00:00:00Z' }],
      error: null,
    }));
    const result = await listAuditLogs({ limit: 2 });
    expect(result.data?.nextCursor).toBeNull();
  });

  it('applies actor, action, target and time-range filters to the query', async () => {
    await listAuditLogs({
      actorId: '11111111-1111-4111-8111-111111111111',
      action: 'admin.user_suspend',
      targetType: 'user',
      targetId: '22222222-2222-4222-8222-222222222222',
      since: '2026-01-01T00:00:00Z',
      until: '2026-02-01T00:00:00Z',
      cursor: '2026-01-15T00:00:00Z',
    });
    expect(selectBuilder.eq).toHaveBeenCalledWith('actor_id', '11111111-1111-4111-8111-111111111111');
    expect(selectBuilder.eq).toHaveBeenCalledWith('action', 'admin.user_suspend');
    expect(selectBuilder.eq).toHaveBeenCalledWith('target_type', 'user');
    expect(selectBuilder.eq).toHaveBeenCalledWith('target_id', '22222222-2222-4222-8222-222222222222');
    expect(selectBuilder.gte).toHaveBeenCalledWith('created_at', '2026-01-01T00:00:00Z');
    expect(selectBuilder.lte).toHaveBeenCalledWith('created_at', '2026-02-01T00:00:00Z');
    expect(selectBuilder.lt).toHaveBeenCalledWith('created_at', '2026-01-15T00:00:00Z');
  });

  it('rejects an inverted time range with a 400, not a query', async () => {
    const result = await listAuditLogs({ since: '2026-02-01T00:00:00Z', until: '2026-01-01T00:00:00Z' });
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(400);
    expect(selectBuilder.gte).not.toHaveBeenCalled();
  });

  it('rejects malformed timestamps and cursors with a 400', async () => {
    expect((await listAuditLogs({ since: 'yesterday' })).statusCode).toBe(400);
    expect((await listAuditLogs({ until: 'soon' })).statusCode).toBe(400);
    expect((await listAuditLogs({ cursor: 'not-a-date' })).statusCode).toBe(400);
    expect((await listAuditLogs({ since: '' })).statusCode).toBe(400);
  });

  it('allows unfiltered listing because every page is bounded', async () => {
    const result = await listAuditLogs();
    expect(result.success).toBe(true);
    expect(orderBuilder.limit).toHaveBeenLastCalledWith(51);
  });
});

describe('auditLog.service retention (#1172)', () => {
  const policies = [
    { resource_type: null, action: null, retention_days: 365, is_default: true },
    { resource_type: 'moderation_evidence', action: null, retention_days: 90, is_default: false },
    { resource_type: null, action: 'admin.permission_denied', retention_days: 30, is_default: false },
    {
      resource_type: 'moderation_evidence',
      action: 'moderation_evidence.accessed',
      retention_days: 7,
      is_default: false,
    },
  ];

  it('uses the most specific matching policy', () => {
    expect(
      resolveRetentionDays(policies, { targetType: 'moderation_evidence', action: 'moderation_evidence.accessed' }),
    ).toBe(7);
    expect(resolveRetentionDays(policies, { targetType: 'moderation_evidence', action: 'other' })).toBe(90);
    expect(resolveRetentionDays(policies, { targetType: 'admin', action: 'admin.permission_denied' })).toBe(30);
  });

  it('falls back to the default policy, then to the built-in default', () => {
    expect(resolveRetentionDays(policies, { targetType: 'user', action: 'admin.user_suspend' })).toBe(365);
    expect(resolveRetentionDays([], { targetType: 'user', action: 'x' })).toBe(FALLBACK_RETENTION_DAYS);
  });

  it('ignores invalid retention values', () => {
    const bad = [{ resource_type: null, action: null, retention_days: 0, is_default: true }];
    expect(resolveRetentionDays(bad, { targetType: 'user', action: 'x' })).toBe(FALLBACK_RETENTION_DAYS);
  });

  it('marks entries expired only after their window has passed', () => {
    const now = new Date('2026-12-20T00:00:00Z');
    const entry = { created_at: '2026-12-10T00:00:00Z', target_type: 'admin', action: 'admin.permission_denied' };
    expect(isAuditEntryExpired(entry, policies, now)).toBe(false); // 10 days old, 30-day window
    const old = { ...entry, created_at: '2026-11-01T00:00:00Z' }; // 49 days old
    expect(isAuditEntryExpired(old, policies, now)).toBe(true);
    expect(isAuditEntryExpired({ ...entry, created_at: 'garbage' }, policies, now)).toBe(false);
  });
});

