/**
 * Unit tests for review rating summaries under moderation changes (issue #1164).
 *
 * The canonical aggregate counts only reviews that are approved AND visible.
 * These tests drive real moderation-style visibility transitions through a
 * table-driven Supabase fake and assert that the stored summary always equals
 * the eligible set, that recalculation is idempotent, that reconciliation
 * repairs drift, and that a failed stored-summary read never triggers rewrites.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { supabase } from '../../src/config/supabase.js';

type Row = Record<string, unknown>;

const reviews: Row[] = [];
const summaries = new Map<string, Row>();
const properties: Array<{ id: string }> = [];
let failSummaryRead = false;
let onAfterSummaryUpsert: ((propertyId: string) => void) | null = null;
let upsertCount = 0;

function review(
  id: string,
  propertyId: string,
  rating: number,
  moderation: string,
  visibility: string
) {
  reviews.push({
    id,
    property_id: propertyId,
    target_id: 'host-1',
    rating,
    moderation_status: moderation,
    visibility,
  });
}

function setVisibility(id: string, moderation: string, visibility: string) {
  const row = reviews.find((r) => r.id === id);
  if (!row) throw new Error(`no review ${id}`);
  row.moderation_status = moderation;
  row.visibility = visibility;
}

function resetState(): void {
  reviews.length = 0;
  summaries.clear();
  properties.length = 0;
  failSummaryRead = false;
  onAfterSummaryUpsert = null;
  upsertCount = 0;
}

type Ctx = {
  table: string;
  op: 'select' | 'upsert';
  payload: Row | null;
  filters: Array<[string, unknown]>;
};

function resolve(ctx: Ctx): { data: unknown; error: { message: string } | null } {
  const matches = (row: Row) => ctx.filters.every(([k, v]) => row[k] === v);

  if (ctx.table === 'reviews' && ctx.op === 'select') {
    return { data: reviews.filter(matches).map((r) => ({ ...r })), error: null };
  }
  if (ctx.table === 'properties' && ctx.op === 'select') {
    return { data: properties.map((p) => ({ ...p })), error: null };
  }
  if (ctx.table === 'property_rating_summaries') {
    if (ctx.op === 'select') {
      if (failSummaryRead) return { data: null, error: { message: 'summary read failed' } };
      return { data: [...summaries.values()].map((s) => ({ ...s })), error: null };
    }
    if (ctx.op === 'upsert') {
      upsertCount += 1;
      const p = ctx.payload as Row;
      summaries.set(String(p.property_id), { ...p });
      onAfterSummaryUpsert?.(String(p.property_id));
      return { data: null, error: null };
    }
  }
  return { data: null, error: null };
}

function builder(table: string) {
  const ctx: Ctx = { table, op: 'select', payload: null, filters: [] };
  const run = () => Promise.resolve(resolve(ctx));
  const b: Record<string, unknown> = {
    select: () => b,
    upsert: (p: Row) => {
      ctx.op = 'upsert';
      ctx.payload = p;
      return b;
    },
    eq: (k: string, v: unknown) => {
      ctx.filters.push([k, v]);
      return b;
    },
    order: () => b,
    single: () => run(),
    maybeSingle: () => run(),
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

const { computePropertyRatingAggregate, recalculatePropertyRating, reconcileAllPropertyRatings } =
  await import('../../src/services/review.service.js');

const P1 = 'property-1';
const P2 = 'property-2';

describe('rating aggregate: eligibility', () => {
  beforeEach(resetState);

  it('counts only approved and visible reviews', async () => {
    review('a', P1, 5, 'approved', 'visible');
    review('b', P1, 3, 'approved', 'visible');
    review('c', P1, 1, 'approved', 'hidden');
    review('d', P1, 1, 'approved', 'removed');
    review('e', P1, 1, 'pending', 'visible');
    review('f', P1, 1, 'rejected', 'visible');

    const result = await computePropertyRatingAggregate(P1);
    expect(result.success && result.data).toEqual({
      property_id: P1,
      review_count: 2,
      average_rating: 4,
    });
  });

  it('returns zero count and zero average for an empty review set', async () => {
    const result = await computePropertyRatingAggregate(P1);
    expect(result.success && result.data).toEqual({
      property_id: P1,
      review_count: 0,
      average_rating: 0,
    });
  });
});

describe('rating summary: moderation transitions', () => {
  beforeEach(() => {
    resetState();
    properties.push({ id: P1 }, { id: P2 });
    review('a', P1, 5, 'approved', 'visible');
    review('b', P1, 1, 'approved', 'visible');
  });

  it('hiding a review removes it from the displayed count and average', async () => {
    await recalculatePropertyRating(P1);
    expect(summaries.get(P1)).toMatchObject({ review_count: 2, average_rating: 3 });

    setVisibility('b', 'approved', 'hidden');
    await recalculatePropertyRating(P1);
    expect(summaries.get(P1)).toMatchObject({ review_count: 1, average_rating: 5 });
  });

  it('restoring a hidden review adds it back', async () => {
    setVisibility('b', 'approved', 'hidden');
    await recalculatePropertyRating(P1);
    setVisibility('b', 'approved', 'visible');
    await recalculatePropertyRating(P1);
    expect(summaries.get(P1)).toMatchObject({ review_count: 2, average_rating: 3 });
  });

  it('removing every review yields a zero summary rather than a stale average', async () => {
    await recalculatePropertyRating(P1);
    setVisibility('a', 'approved', 'removed');
    setVisibility('b', 'approved', 'removed');
    await recalculatePropertyRating(P1);
    expect(summaries.get(P1)).toMatchObject({ review_count: 0, average_rating: 0 });
  });

  it('a review awaiting moderation does not contribute until approved', async () => {
    review('c', P1, 1, 'pending', 'visible');
    await recalculatePropertyRating(P1);
    expect(summaries.get(P1)).toMatchObject({ review_count: 2 });

    setVisibility('c', 'approved', 'visible');
    await recalculatePropertyRating(P1);
    expect(summaries.get(P1)).toMatchObject({ review_count: 3 });
  });
});

describe('rating summary: idempotency and convergence', () => {
  beforeEach(() => {
    resetState();
    properties.push({ id: P1 });
    review('a', P1, 4, 'approved', 'visible');
  });

  it('recalculating twice yields identical stored values', async () => {
    const first = await recalculatePropertyRating(P1);
    const snapshot = { ...summaries.get(P1) };
    const second = await recalculatePropertyRating(P1);

    expect(first.success && second.success).toBe(true);
    expect(summaries.get(P1)).toMatchObject({
      review_count: snapshot.review_count,
      average_rating: snapshot.average_rating,
    });
  });

  it('re-writes when moderation changes between the read and the write', async () => {
    // Simulate a moderator hiding a review immediately after the first write.
    let fired = false;
    onAfterSummaryUpsert = () => {
      if (!fired) {
        fired = true;
        review('b', P1, 2, 'approved', 'visible');
      }
    };

    const result = await recalculatePropertyRating(P1);
    expect(result.success).toBe(true);
    expect(summaries.get(P1)).toMatchObject({ review_count: 2, average_rating: 3 });
    expect(upsertCount).toBeGreaterThanOrEqual(2);
  });

  it('gives up with an error after bounded attempts under constant churn', async () => {
    let n = 0;
    onAfterSummaryUpsert = () => {
      n += 1;
      review(`churn-${n}`, P1, 5, 'approved', 'visible');
    };

    const result = await recalculatePropertyRating(P1);
    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(/reconciliation required/i);
    expect(upsertCount).toBeLessThanOrEqual(3);
  });
});

describe('rating summary: reconciliation', () => {
  beforeEach(() => {
    resetState();
    properties.push({ id: P1 }, { id: P2 });
    review('a', P1, 5, 'approved', 'visible');
  });

  it('repairs drifted and missing summaries, then is a no-op on the second run', async () => {
    summaries.set(P1, { property_id: P1, review_count: 9, average_rating: 1 });

    const first = await reconcileAllPropertyRatings();
    expect(first.success && first.data).toEqual({ checked: 2, repaired: 2 });
    expect(summaries.get(P1)).toMatchObject({ review_count: 1, average_rating: 5 });
    expect(summaries.get(P2)).toMatchObject({ review_count: 0, average_rating: 0 });

    const second = await reconcileAllPropertyRatings();
    expect(second.success && second.data).toEqual({ checked: 2, repaired: 0 });
  });

  it('repairs a property whose reviews were all removed but still has a stale summary', async () => {
    summaries.set(P2, { property_id: P2, review_count: 3, average_rating: 4 });
    setVisibility('a', 'approved', 'removed');
    properties.splice(0, properties.length, { id: P2 });

    const result = await reconcileAllPropertyRatings();
    expect(result.success && result.data).toEqual({ checked: 1, repaired: 1 });
    expect(summaries.get(P2)).toMatchObject({ review_count: 0, average_rating: 0 });
  });

  it('aborts without rewriting anything when the stored snapshot cannot be read', async () => {
    failSummaryRead = true;
    const result = await reconcileAllPropertyRatings();
    expect(result.success).toBe(false);
    expect(upsertCount).toBe(0);
  });
});
