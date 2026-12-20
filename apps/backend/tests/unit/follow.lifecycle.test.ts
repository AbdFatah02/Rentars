/**
 * Unit tests for the host follow graph (issue #1166).
 *
 * Covers idempotent follow/unfollow, host eligibility (disabled, suspended,
 * deleted), owner-only visibility of follow lists and counts, offset
 * pagination over a stable ordering, the controller's list handlers, and the
 * account lifecycle cleanup that must not leave orphaned relationships.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { supabase } from '../../src/config/supabase.js';

type Row = Record<string, unknown>;

const follows: Row[] = [];
const profiles = new Map<string, Row>();
const users = new Map<string, Row>();
let nextId = 1;
let simulateConflictOnUpsert = false;

function resetState(): void {
  follows.length = 0;
  profiles.clear();
  users.clear();
  nextId = 1;
  simulateConflictOnUpsert = false;
}

function seedAccount(id: string, status = 'active', opts: { disabled?: boolean } = {}): void {
  profiles.set(id, {
    id,
    is_disabled: opts.disabled ?? false,
    deleted_at: null,
    display_name: `name-${id}`,
    avatar_url: null,
  });
  users.set(id, { id, status });
}

function seedFollow(follower: string, host: string, createdAt = new Date().toISOString()): void {
  follows.push({
    id: `f-${nextId++}`,
    follower_id: follower,
    host_id: host,
    created_at: createdAt,
  });
}

type Filter = { key: string; value: unknown };
type Ctx = {
  table: string;
  op: 'select' | 'insert' | 'upsert' | 'delete';
  payload: Row | null;
  filters: Filter[];
  orFilter: string | null;
  range: [number, number] | null;
  head: boolean;
};

function hostFollowRows(ctx: Ctx): Row[] {
  return follows.filter((r) => ctx.filters.every((f) => r[f.key] === f.value));
}

function resolve(ctx: Ctx): {
  data: unknown;
  error: { message: string; code?: string } | null;
  count?: number;
} {
  if (ctx.table === 'profiles' && ctx.op === 'select') {
    const row = profiles.get(String(ctx.filters[0]?.value));
    return { data: row ? { ...row } : null, error: null };
  }
  if (ctx.table === 'users' && ctx.op === 'select') {
    const row = users.get(String(ctx.filters[0]?.value));
    return { data: row ? { ...row } : null, error: null };
  }

  if (ctx.table === 'host_follows') {
    if (ctx.op === 'upsert') {
      if (simulateConflictOnUpsert) {
        return { data: null, error: { message: 'duplicate', code: '23505' } };
      }
      const p = ctx.payload as Row;
      const exists = follows.find(
        (r) => r.follower_id === p.follower_id && r.host_id === p.host_id
      );
      if (exists) return { data: null, error: null }; // ignoreDuplicates
      const row = { id: `f-${nextId++}`, created_at: new Date().toISOString(), ...p };
      follows.push(row);
      return { data: { ...row }, error: null };
    }

    if (ctx.op === 'delete') {
      if (ctx.orFilter) {
        const parts = ctx.orFilter.split(',').map((p) => p.split('.eq.'));
        const hit = follows.filter((r) => parts.some(([k, v]) => r[k] === v));
        for (const r of hit) follows.splice(follows.indexOf(r), 1);
        return { data: hit.map((r) => ({ id: r.id })), error: null };
      }
      const hit = hostFollowRows(ctx);
      for (const r of hit) follows.splice(follows.indexOf(r), 1);
      return { data: hit.map((r) => ({ id: r.id })), error: null };
    }

    // select
    const hit = hostFollowRows(ctx).sort(
      (a, b) =>
        String(b.created_at).localeCompare(String(a.created_at)) ||
        String(b.id).localeCompare(String(a.id))
    );
    const sliced = ctx.range ? hit.slice(ctx.range[0], ctx.range[1] + 1) : hit;
    return {
      data: ctx.head ? null : sliced.map((r) => ({ ...r, profiles: null })),
      error: null,
      count: hit.length,
    };
  }

  return { data: null, error: null };
}

function builder(table: string) {
  const ctx: Ctx = {
    table,
    op: 'select',
    payload: null,
    filters: [],
    orFilter: null,
    range: null,
    head: false,
  };
  const run = () => Promise.resolve(resolve(ctx));
  const first = () => {
    const r = resolve(ctx);
    const d = Array.isArray(r.data) ? (r.data[0] ?? null) : r.data;
    return Promise.resolve({ data: d, error: r.error });
  };
  const b: Record<string, unknown> = {
    select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
      if (opts?.head) ctx.head = true;
      return b;
    },
    upsert: (p: Row) => {
      ctx.op = 'upsert';
      ctx.payload = p;
      return b;
    },
    delete: () => {
      ctx.op = 'delete';
      return b;
    },
    eq: (key: string, value: unknown) => {
      ctx.filters.push({ key, value });
      return b;
    },
    or: (expr: string) => {
      ctx.orFilter = expr;
      return b;
    },
    order: () => b,
    range: (from: number, to: number) => {
      ctx.range = [from, to];
      return b;
    },
    maybeSingle: () => first(),
    single: () => first(),
    // biome-ignore lint/suspicious/noThenProperty: the fake must be awaitable like the real Supabase builder
    then: (onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
      run().then(onOk, onErr),
  };
  // `.upsert(...).select().maybeSingle()` and `.delete().eq().eq()` are awaited
  // directly, so `select` after a mutation must keep the mutation's semantics.
  const originalSelect = b.select as (...a: unknown[]) => unknown;
  b.select = (...args: unknown[]) => {
    if (ctx.op === 'upsert' || ctx.op === 'delete') return b;
    return originalSelect(...args);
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

const {
  followHost,
  unfollowHost,
  isFollowing,
  getFollowedHosts,
  getHostFollowers,
  getHostFollowerCount,
  removeAllFollowsForUser,
  removeFollowersForDisabledHost,
} = await import('../../src/services/follow.service.js');

const { listFollowedHostsHandler, listFollowersHandler } = await import(
  '../../src/controllers/follow.controller.js'
);

const TENANT = 'tenant-1';
const HOST = 'host-1';
const OTHER_TENANT = 'tenant-2';
const OTHER_HOST = 'host-2';

function seedDefaults(): void {
  seedAccount(TENANT);
  seedAccount(OTHER_TENANT);
  seedAccount(HOST);
  seedAccount(OTHER_HOST);
}

describe('follow: idempotency and duplicate prevention', () => {
  beforeEach(() => {
    resetState();
    seedDefaults();
  });

  it('creates one row on first follow and reports it as new', async () => {
    const result = await followHost(TENANT, HOST);
    expect(result.success).toBe(true);
    expect(result.success && result.data.alreadyFollowing).toBeFalsy();
    expect(follows).toHaveLength(1);
  });

  it('repeated follows never create duplicate rows and report alreadyFollowing', async () => {
    await followHost(TENANT, HOST);
    const again = await followHost(TENANT, HOST);
    const third = await followHost(TENANT, HOST);

    expect(again.success && again.data.alreadyFollowing).toBe(true);
    expect(third.success && third.data.alreadyFollowing).toBe(true);
    expect(follows.filter((r) => r.follower_id === TENANT && r.host_id === HOST)).toHaveLength(1);
  });

  it('treats a concurrent unique-violation as the existing follow', async () => {
    seedFollow(TENANT, HOST);
    simulateConflictOnUpsert = true;
    const result = await followHost(TENANT, HOST);
    expect(result.success).toBe(true);
    expect(follows).toHaveLength(1);
  });

  it('repeated unfollows succeed and leave no row behind', async () => {
    seedFollow(TENANT, HOST);
    expect((await unfollowHost(TENANT, HOST)).success).toBe(true);
    expect((await unfollowHost(TENANT, HOST)).success).toBe(true);
    expect(follows).toHaveLength(0);
    const status = await isFollowing(TENANT, HOST);
    expect(status.success && status.data).toBe(false);
  });

  it('rejects following yourself', async () => {
    const result = await followHost(HOST, HOST);
    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(/cannot follow yourself/i);
  });
});

describe('follow: host eligibility', () => {
  beforeEach(() => {
    resetState();
    seedDefaults();
  });

  it('refuses to follow a host whose account is suspended', async () => {
    users.set(HOST, { id: HOST, status: 'suspended' });
    const result = await followHost(TENANT, HOST);
    expect(result.success === false && result.error).toBe('Host not found');
    expect(follows).toHaveLength(0);
  });

  it('refuses to follow a host whose account is deleted', async () => {
    users.set(HOST, { id: HOST, status: 'deleted' });
    const result = await followHost(TENANT, HOST);
    expect(result.success).toBe(false);
  });

  it('refuses to follow a disabled profile', async () => {
    profiles.set(HOST, { ...profiles.get(HOST), is_disabled: true });
    const result = await followHost(TENANT, HOST);
    expect(result.success).toBe(false);
  });

  it('refuses to follow an unknown host id', async () => {
    const result = await followHost(TENANT, 'missing-host');
    expect(result.success === false && result.error).toBe('Host not found');
  });
});

describe('follow: privacy of lists and counts', () => {
  beforeEach(() => {
    resetState();
    seedDefaults();
    seedFollow(TENANT, HOST);
    seedFollow(OTHER_TENANT, HOST);
    seedFollow(TENANT, OTHER_HOST);
  });

  it('only the follower can read their followed-hosts list', async () => {
    const own = await getFollowedHosts(TENANT, TENANT);
    const foreign = await getFollowedHosts(TENANT, OTHER_TENANT);
    expect(own.success).toBe(true);
    expect(foreign.success).toBe(false);
    expect(foreign.success === false && foreign.error).toMatch(/forbidden/i);
  });

  it('only the host can read their follower list and count', async () => {
    const own = await getHostFollowers(HOST, HOST);
    const foreignList = await getHostFollowers(HOST, TENANT);
    const foreignCount = await getHostFollowerCount(HOST, TENANT);
    expect(own.success && own.data.total).toBe(2);
    expect(foreignList.success).toBe(false);
    expect(foreignCount.success).toBe(false);
  });

  it('the host count matches the stored rows after follow and unfollow', async () => {
    await followHost(OTHER_TENANT, HOST); // already following: no change
    await unfollowHost(OTHER_TENANT, HOST);
    const count = await getHostFollowerCount(HOST, HOST);
    expect(count.success && count.data).toBe(1);
    expect(follows.filter((r) => r.host_id === HOST)).toHaveLength(1);
  });
});

describe('follow: pagination', () => {
  beforeEach(() => {
    resetState();
    seedDefaults();
    for (let i = 0; i < 5; i += 1) {
      seedFollow(TENANT, `h-${i}`, new Date(2026, 0, i + 1).toISOString());
    }
  });

  it('pages through the list without overlap or gaps', async () => {
    const first = await getFollowedHosts(TENANT, TENANT, { limit: 2, offset: 0 });
    const second = await getFollowedHosts(TENANT, TENANT, { limit: 2, offset: 2 });
    const third = await getFollowedHosts(TENANT, TENANT, { limit: 2, offset: 4 });

    if (!first.success || !second.success || !third.success) throw new Error('expected success');
    const ids = [...first.data.items, ...second.data.items, ...third.data.items].map((i) => i.id);
    expect(new Set(ids).size).toBe(5);
    expect(ids).toHaveLength(5);
    expect(first.data.has_more).toBe(true);
    expect(third.data.has_more).toBe(false);
    expect(third.data.total).toBe(5);
  });

  it('clamps an oversized page size to the service maximum', async () => {
    const result = await getFollowedHosts(TENANT, TENANT, { limit: 10_000, offset: 0 });
    if (!result.success) throw new Error('expected success');
    expect(result.data.limit).toBe(200);
  });

  it('the controller returns the requested page to the owner', async () => {
    const res = fakeResponse();
    await listFollowedHostsHandler(
      { userId: TENANT, query: { limit: '2', offset: '2' } } as never,
      res as never,
      () => {}
    );
    expect(res.statusCode).toBe(200);
    const body = res.body as { data: { items: unknown[]; total: number }; pagination: unknown };
    expect(body.data.items).toHaveLength(2);
    expect(body.data.total).toBe(5);
  });

  it('the follower controller returns the host’s own list', async () => {
    seedFollow(TENANT, HOST);
    const res = fakeResponse();
    await listFollowersHandler({ userId: HOST, query: {} } as never, res as never, () => {});
    expect(res.statusCode).toBe(200);
    expect((res.body as { data: { total: number } }).data.total).toBe(1);
  });
});

describe('follow: account lifecycle cleanup', () => {
  beforeEach(() => {
    resetState();
    seedDefaults();
    seedFollow(TENANT, HOST); // tenant follows host
    seedFollow(HOST, OTHER_HOST); // host follows another host
    seedFollow(OTHER_TENANT, HOST); // unrelated tenant follows host
    seedFollow(OTHER_TENANT, OTHER_HOST); // unrelated pair
  });

  it('removes every relationship where the account is follower or host', async () => {
    const result = await removeAllFollowsForUser(HOST);
    expect(result.success && result.data.removed).toBe(3);
    expect(follows).toHaveLength(1);
    expect(follows[0]).toMatchObject({ follower_id: OTHER_TENANT, host_id: OTHER_HOST });
  });

  it('is idempotent: a second cleanup removes nothing', async () => {
    await removeAllFollowsForUser(HOST);
    const again = await removeAllFollowsForUser(HOST);
    expect(again.success && again.data.removed).toBe(0);
  });

  it('removes follower rows for a disabled host but keeps unrelated rows', async () => {
    const result = await removeFollowersForDisabledHost(HOST);
    expect(result.success && result.data.removed).toBe(2);
    expect(follows.some((r) => r.host_id === HOST)).toBe(false);
    expect(follows.some((r) => r.follower_id === HOST)).toBe(true);
  });

  it('rejects a cleanup call with no account id instead of deleting broadly', async () => {
    const result = await removeAllFollowsForUser('  ');
    expect(result.success).toBe(false);
    expect(follows).toHaveLength(4);
  });
});

function fakeResponse() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
    send() {
      return this;
    },
  };
}
