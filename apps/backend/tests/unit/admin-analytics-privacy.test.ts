/**
 * Administrative analytics privacy (#1178): aggregate-only results, cohort
 * suppression below the floor, bounded windows, allowlisted filters, and a
 * raw-read request that must state its purpose and ticket.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

type Result = { data?: unknown; error?: unknown };
const state: { rpcData: unknown[]; rpcCalls: Array<{ name: string; args: unknown }> } = {
  rpcData: [],
  rpcCalls: [],
};

const fakeSupabase = {
  rpc: mock(async (name: string, args: unknown): Promise<Result> => {
    state.rpcCalls.push({ name, args });
    return { data: state.rpcData, error: null };
  }),
  from: mock((_table: string) => ({})),
};
mock.module('../../src/config/supabase.js', () => ({ supabase: fakeSupabase }));

const priv = await import('../../src/services/analytics/privacy.js');
const search = await import('../../src/services/searchAnalytics.service.js');

beforeEach(() => {
  state.rpcData = [];
  state.rpcCalls = [];
});

describe('cohort suppression', () => {
  it('uses 10 by default and never allows the threshold to drop below the floor', () => {
    expect(priv.getMinCohortSize({})).toBe(10);
    expect(priv.getMinCohortSize({ ADMIN_ANALYTICS_MIN_COHORT: '3' })).toBe(10);
    expect(priv.getMinCohortSize({ ADMIN_ANALYTICS_MIN_COHORT: '25' })).toBe(25);
    expect(priv.getMinCohortSize({ ADMIN_ANALYTICS_MIN_COHORT: 'nonsense' })).toBe(10);
  });

  it('suppresses groups below the threshold and keeps groups at exactly the threshold', () => {
    const rows = [{ n: 9 }, { n: 10 }, { n: 42 }];
    const out = priv.suppressSmallCohorts(rows, (r) => r.n, 10);
    expect(out.items).toEqual([{ n: 10 }, { n: 42 }]);
    expect(out.suppressed).toBe(1);
  });
});

describe('windows and filters', () => {
  it('refuses reversed, invalid, and over-long aggregate windows', () => {
    expect(priv.validateAnalyticsWindow('2026-02-01T00:00:00Z', '2026-01-01T00:00:00Z')).toMatch(/after/);
    expect(priv.validateAnalyticsWindow('not-a-date', '2026-01-01T00:00:00Z')).toMatch(/valid ISO/);
    expect(priv.validateAnalyticsWindow('2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z')).toMatch(/maximum of 90/);
    expect(priv.validateAnalyticsWindow('2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')).toBeNull();
  });

  it('refuses query keys that could single out a person', () => {
    const bad = priv.findDisallowedKeys(
      { start_date: 'x', user_id: 'u1', ip: '10.0.0.1', lat: '1' },
      priv.AGGREGATE_QUERY_KEYS,
    );
    expect(bad.sort()).toEqual(['ip', 'lat', 'user_id']);
  });

  it('permits only allowlisted filters with bounded string values', () => {
    expect(priv.validateFilters({ event: 'search.executed' })).toBeNull();
    expect(priv.validateFilters({ user_id: 'u1' })).toMatch(/not permitted/);
    expect(priv.validateFilters({ event: 'x'.repeat(200) })).toMatch(/128/);
  });
});

describe('raw event projection', () => {
  it('removes identifying fields and keeps the event, timestamp, and pseudonymous session', () => {
    const row = {
      event: 'listing.viewed',
      session_id: 'sess_abc',
      created_at: '2026-01-05T10:00:00Z',
      user_id: 'usr_real',
      ip: '203.0.113.7',
      user_agent: 'Mozilla/5.0',
      properties: {
        property_id: 'prop_1',
        platform: 'web', // must survive: "platform" contains "lat" but is not a coordinate
        latitude: 6.5,
        longitude: 3.4,
        query: 'full search text with an address',
      },
    };
    const out = priv.projectRawEvent(row);
    expect(out).toMatchObject({ event: 'listing.viewed', session_id: 'sess_abc', created_at: '2026-01-05T10:00:00Z' });
    expect(out).not.toHaveProperty('user_id');
    expect(out).not.toHaveProperty('ip');
    expect(out).not.toHaveProperty('user_agent');
    const props = out.properties as Record<string, unknown>;
    expect(props).toEqual({ property_id: 'prop_1', platform: 'web' });
  });
});

describe('raw read request', () => {
  const base = {
    start_date: '2026-01-01T00:00:00Z',
    end_date: '2026-01-04T00:00:00Z',
    purpose: 'Investigating a reported booking funnel drop-off',
    ticket: 'OPS-1234',
  };

  it('accepts a documented request and applies the default row limit', () => {
    const r = priv.validateRawRequest(base);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.limit).toBe(50);
    expect(r.start).toBe('2026-01-01T00:00:00.000Z');
  });

  it('requires a purpose and a ticket', () => {
    expect(priv.validateRawRequest({ ...base, purpose: 'short' }).ok).toBe(false);
    expect(priv.validateRawRequest({ ...base, ticket: '' }).ok).toBe(false);
    expect(priv.validateRawRequest({ ...base, ticket: 'x y' }).ok).toBe(false);
  });

  it('caps the window at 7 days and the rows at the raw maximum', () => {
    expect(priv.validateRawRequest({ ...base, end_date: '2026-02-01T00:00:00Z' }).ok).toBe(false);
    expect(priv.validateRawRequest({ ...base, limit: priv.RAW_MAX_ROWS + 1 }).ok).toBe(false);
  });

  it('refuses per-user or identifying filters', () => {
    const r = priv.validateRawRequest({ ...base, user_id: 'usr_1' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/user_id/);
  });
});

describe('aggregate service results', () => {
  it('returns only normalized buckets and drops those below the cohort floor', async () => {
    state.rpcData = [
      { query: 'Villa in Lagos', frequency: 12 },
      { query: 'villa in lagos ', frequency: 4 }, // same bucket after normalization
      { query: 'rare thing', frequency: 3 }, // below the floor, suppressed
    ];
    const r = await search.getTopQueries('2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 20);
    expect(r.success).toBe(true);
    expect(r.data).toEqual([expect.objectContaining({ query: 'villa in lagos', frequency: 16 })]);
  });

  it('never returns raw personal text from an aggregate', async () => {
    state.rpcData = [{ query: 'jane@example.com', frequency: 15 }];
    const r = await search.getZeroResultQueries('2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 20);
    expect(JSON.stringify(r.data)).not.toContain('jane@example.com');
  });

  it('refuses a window over the maximum before querying', async () => {
    const r = await search.getTopQueries('2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z', 20);
    expect(r.success).toBe(false);
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('suppresses low-volume days from the daily series', async () => {
    state.rpcData = [
      { date: '2026-01-01', count: 11 },
      { date: '2026-01-02', count: 4 },
    ];
    const r = await search.getDailySearchVolume('2026-01-01T00:00:00Z', '2026-01-03T00:00:00Z');
    expect(r.data).toEqual([{ date: '2026-01-01', count: 11 }]);
  });
});
