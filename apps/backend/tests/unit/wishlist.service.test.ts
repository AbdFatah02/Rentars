/**
 * Unit tests for the wishlist service (#1167).
 *
 * An in-memory fake of the Supabase query builder backs the service, so tests can
 * change listing status (delete, pause, hide, private, restore) and observe what the
 * wishlist returns. The service-role client bypasses RLS, so these tests pin the
 * service-boundary filtering and projection that protect private listing data.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test';

// ── In-memory database ───────────────────────────────────────────────────────

type Row = Record<string, any>;
const db: { properties: Row[]; wishlists: Row[] } = { properties: [], wishlists: [] };

type Result = {
  data: any;
  error: { code?: string; message: string } | null;
  count?: number | null;
};

class FakeBuilder implements PromiseLike<Result> {
  private filters: Array<[string, unknown]> = [];
  private op: 'select' | 'insert' | 'delete' = 'select';
  private payload: Row | null = null;
  private selectCols = '*';
  private single = false;
  private range: [number, number] | null = null;

  constructor(private table: 'properties' | 'wishlists') {}

  select(cols?: string) {
    this.selectCols = cols ?? '*';
    return this;
  }
  insert(payload: Row) {
    this.op = 'insert';
    this.payload = payload;
    return this;
  }
  delete() {
    this.op = 'delete';
    return this;
  }
  eq(col: string, value: unknown) {
    this.filters.push([col, value]);
    return this;
  }
  order() {
    return this;
  }
  maybeSingle() {
    this.single = true;
    return this.exec();
  }
  rangeTo(from: number, to: number) {
    this.range = [from, to];
    return this.exec();
  }
  // Supabase builders are awaited directly for insert/delete, and via range() for paged reads.
  then<TR1 = Result, TR2 = never>(
    onfulfilled?: ((value: Result) => TR1 | PromiseLike<TR1>) | null,
    onrejected?: ((reason: unknown) => TR2 | PromiseLike<TR2>) | null
  ): PromiseLike<TR1 | TR2> {
    return this.exec().then(onfulfilled, onrejected);
  }

  private matches(row: Row): boolean {
    return this.filters.every(([col, value]) => row[col] === value);
  }

  private async exec(): Promise<Result> {
    const rows = db[this.table];

    if (this.op === 'insert') {
      const p = this.payload as Row;
      const dup = db.wishlists.find(
        (w) => w.user_id === p.user_id && w.property_id === p.property_id
      );
      if (dup) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      db.wishlists.push({
        id: `wl-${db.wishlists.length + 1}`,
        created_at: '2026-01-01T00:00:00Z',
        ...p,
      });
      return { data: null, error: null };
    }

    if (this.op === 'delete') {
      for (let i = db.wishlists.length - 1; i >= 0; i--) {
        if (this.matches(db.wishlists[i])) db.wishlists.splice(i, 1);
      }
      return { data: null, error: null };
    }

    let matched = rows.filter((r) => this.matches(r));

    if (this.table === 'wishlists') {
      // Embed the joined property row the way PostgREST does for `properties(...)`.
      matched = matched.map((w) => ({
        ...w,
        properties: db.properties.find((p) => p.id === w.property_id) ?? null,
      }));
    }

    if (this.single) {
      return { data: matched[0] ?? null, error: null };
    }

    if (this.range) {
      const [from, to] = this.range;
      return { data: matched.slice(from, to + 1), error: null, count: matched.length };
    }

    return { data: matched, error: null, count: matched.length };
  }
}

// Supabase builder: `range` is the terminal call used by executePaginatedQuery.
function builderFor(table: 'properties' | 'wishlists') {
  const b = new FakeBuilder(table);
  return Object.assign(b, { range: (from: number, to: number) => b.rangeTo(from, to) });
}

mock.module('../../src/config/supabase.js', () => ({
  supabase: { from: (table: 'properties' | 'wishlists') => builderFor(table) },
}));

mock.module('../../src/services/cache.service.js', () => ({
  del: mock(async () => {}),
}));

const { addToWishlist, removeFromWishlist, getWishlist } = await import(
  '../../src/services/wishlist.service.js'
);

// ── Fixtures ─────────────────────────────────────────────────────────────────

function listing(overrides: Row = {}): Row {
  return {
    id: 'p1',
    title: 'Beach House',
    slug: 'beach-house',
    description: 'Ocean view',
    price_per_night: 120,
    status: 'active',
    city: 'Lagos',
    country: 'NG',
    bedrooms: 2,
    bathrooms: 1,
    max_guests: 4,
    images: [],
    property_type: 'house',
    average_rating: 4.5,
    review_count: 3,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
    // Server-only fields that must never leave the service:
    owner_id: 'host-1',
    address: '1 Private Road',
    latitude: 6.5,
    longitude: 3.4,
    on_chain_id: 'C-SECRET',
    deleted_at: null,
    moderation_state: 'visible',
    draft_status: 'active',
    is_private: false,
    ...overrides,
  };
}

beforeEach(() => {
  db.properties = [listing(), listing({ id: 'p2', title: 'City Loft', slug: 'city-loft' })];
  db.wishlists = [];
});

// ── addToWishlist ────────────────────────────────────────────────────────────

describe('addToWishlist', () => {
  it('saves an available listing', async () => {
    const result = await addToWishlist('u1', 'p1');
    expect(result.success).toBe(true);
    expect(result.alreadyExists).toBe(false);
    expect(db.wishlists).toHaveLength(1);
  });

  it('is idempotent: a repeated add reports alreadyExists and creates no duplicate', async () => {
    await addToWishlist('u1', 'p1');
    const retry = await addToWishlist('u1', 'p1');
    expect(retry.success).toBe(true);
    expect(retry.alreadyExists).toBe(true);
    expect(db.wishlists).toHaveLength(1);
  });

  it('returns 404 for an unknown listing', async () => {
    const result = await addToWishlist('u1', 'missing');
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(404);
    expect(result.error).toBe('Property not found');
  });

  it.each([
    ['soft-deleted', { deleted_at: '2026-02-01' }],
    ['paused', { status: 'paused' }],
    ['moderation-hidden', { moderation_state: 'hidden' }],
    ['private', { is_private: true }],
    ['draft', { draft_status: 'draft' }],
  ])('refuses to save a %s listing with 409', async (_label, overrides) => {
    db.properties = [listing(overrides)];
    const result = await addToWishlist('u1', 'p1');
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(409);
    expect(db.wishlists).toHaveLength(0);
  });

  it('rejects blank IDs with 400 without touching the database', async () => {
    const result = await addToWishlist('  ', 'p1');
    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(400);
  });

  it('trims surrounding whitespace from IDs', async () => {
    const result = await addToWishlist('  u1  ', '  p1  ');
    expect(result.success).toBe(true);
    expect(db.wishlists[0]).toMatchObject({ user_id: 'u1', property_id: 'p1' });
  });
});

// ── removeFromWishlist ───────────────────────────────────────────────────────

describe('removeFromWishlist', () => {
  it('removes an entry', async () => {
    await addToWishlist('u1', 'p1');
    const result = await removeFromWishlist('u1', 'p1');
    expect(result.success).toBe(true);
    expect(db.wishlists).toHaveLength(0);
  });

  it('is idempotent: removing an absent entry succeeds', async () => {
    const first = await removeFromWishlist('u1', 'p1');
    const retry = await removeFromWishlist('u1', 'p1');
    expect(first.success).toBe(true);
    expect(retry.success).toBe(true);
  });

  it("only removes the caller's own entry", async () => {
    await addToWishlist('u1', 'p1');
    await addToWishlist('u2', 'p1');
    await removeFromWishlist('u1', 'p1');
    expect(db.wishlists.map((w) => w.user_id)).toEqual(['u2']);
  });
});

// ── getWishlist: availability and retention ──────────────────────────────────

describe('getWishlist: availability and retention', () => {
  it('returns an available entry with public listing fields only', async () => {
    await addToWishlist('u1', 'p1');
    const result = await getWishlist('u1');
    expect(result.success).toBe(true);
    const [item] = (result.data as any).data;
    expect(item.availability).toBe('available');
    expect(item.property.title).toBe('Beach House');
    expect(item.property.address).toBeUndefined();
    expect(item.property.owner_id).toBeUndefined();
    expect(item.property.latitude).toBeUndefined();
    expect(item.property.on_chain_id).toBeUndefined();
    expect(item.property.moderation_state).toBeUndefined();
    expect(item.property.is_private).toBeUndefined();
  });

  it('keeps a removed (soft-deleted) entry but exposes no listing details', async () => {
    await addToWishlist('u1', 'p1');
    db.properties[0].deleted_at = '2026-02-01';
    const [item] = ((await getWishlist('u1')).data as any).data;
    expect(item.availability).toBe('removed');
    expect(item.property).toBeNull();
  });

  it('keeps a paused entry as temporarily unavailable with no details', async () => {
    await addToWishlist('u1', 'p1');
    db.properties[0].status = 'paused';
    const [item] = ((await getWishlist('u1')).data as any).data;
    expect(item.availability).toBe('temporarily_unavailable');
    expect(item.property).toBeNull();
  });

  it('hides a private listing from the wishlist until it is public again', async () => {
    await addToWishlist('u1', 'p1');
    db.properties[0].is_private = true;
    const hidden = ((await getWishlist('u1')).data as any).data[0];
    expect(hidden.availability).toBe('temporarily_unavailable');
    expect(hidden.property).toBeNull();
  });

  it('restores a paused listing to available with details, without re-saving', async () => {
    await addToWishlist('u1', 'p1');
    db.properties[0].status = 'paused';
    db.properties[0].status = 'active';
    const [item] = ((await getWishlist('u1')).data as any).data;
    expect(item.availability).toBe('available');
    expect(item.property.title).toBe('Beach House');
    expect(db.wishlists).toHaveLength(1);
  });

  it('restores a soft-deleted listing when its tombstone is cleared', async () => {
    await addToWishlist('u1', 'p1');
    db.properties[0].deleted_at = '2026-02-01';
    db.properties[0].deleted_at = null;
    const [item] = ((await getWishlist('u1')).data as any).data;
    expect(item.availability).toBe('available');
  });

  it('keeps an existing saved entry when the listing becomes unavailable, so add/remove stay consistent', async () => {
    await addToWishlist('u1', 'p1');
    db.properties[0].moderation_state = 'hidden';
    const retry = await addToWishlist('u1', 'p1');
    expect(retry.success).toBe(true);
    expect(retry.alreadyExists).toBe(true);
    expect(db.wishlists).toHaveLength(1);
  });

  it("never returns another user's entries", async () => {
    await addToWishlist('u1', 'p1');
    await addToWishlist('u2', 'p2');
    const result = await getWishlist('u1');
    expect((result.data as any).data.map((i: any) => i.property_id)).toEqual(['p1']);
  });

  it('returns an empty list for an empty wishlist', async () => {
    const result = await getWishlist('u1');
    expect(result.success).toBe(true);
    expect((result.data as any).data).toEqual([]);
  });

  it('rejects a blank user id', async () => {
    const result = await getWishlist('   ');
    expect(result.success).toBe(false);
  });
});
