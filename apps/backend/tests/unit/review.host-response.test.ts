/**
 * Unit tests for the host response lifecycle (issue #1163).
 *
 * Covers ownership enforcement, create vs. edit semantics, edit-window
 * expiry, content validation, moderation removal, self-retraction, and
 * the guarantee that a failed write never erases a valid prior response.
 *
 * Supabase is replaced by a small table-driven fake so every write is
 * observable and assertable.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { supabase } from '../../src/config/supabase.js';

type Row = Record<string, unknown>;
type Db = {
  reviews: Map<string, Row>;
  properties: Map<string, Row>;
  users: Map<string, Row>;
  history: Row[];
  deletedHistory: Array<{ review_id: string; version: number }>;
  failReviewUpdate: boolean;
  failHistoryInsert: boolean;
};

const db: Db = {
  reviews: new Map(),
  properties: new Map(),
  users: new Map(),
  history: [],
  deletedHistory: [],
  failReviewUpdate: false,
  failHistoryInsert: false,
};

const OWNER_ID = 'host-owner';
const OTHER_HOST_ID = 'host-other';
const ADMIN_ID = 'admin-1';
const REVIEW_ID = 'review-1';
const PROPERTY_ID = 'property-1';

function resetDb(): void {
  db.reviews.clear();
  db.properties.clear();
  db.users.clear();
  db.history.length = 0;
  db.deletedHistory.length = 0;
  db.failReviewUpdate = false;
  db.failHistoryInsert = false;

  db.properties.set(PROPERTY_ID, { id: PROPERTY_ID, owner_id: OWNER_ID });
  db.users.set(OWNER_ID, { id: OWNER_ID, role: 'host' });
  db.users.set(OTHER_HOST_ID, { id: OTHER_HOST_ID, role: 'host' });
  db.users.set(ADMIN_ID, { id: ADMIN_ID, role: 'admin' });
  db.reviews.set(REVIEW_ID, {
    id: REVIEW_ID,
    reviewer_id: 'guest-1',
    target_id: OWNER_ID,
    property_id: PROPERTY_ID,
    host_response: null,
    host_response_version: 0,
    host_response_edit_deadline: null,
    host_response_mod_status: 'pending',
  });
}

type Ctx = {
  table: string;
  op: 'select' | 'insert' | 'update' | 'upsert' | 'delete';
  payload: Row | null;
  filters: Record<string, unknown>;
};

function resolve(ctx: Ctx): { data: unknown; error: { message: string } | null } {
  const id = ctx.filters.id as string | undefined;

  if (ctx.table === 'reviews') {
    const row = id ? db.reviews.get(id) : undefined;
    if (ctx.op === 'select') {
      return row
        ? { data: { ...row }, error: null }
        : { data: null, error: { message: 'not found' } };
    }
    if (ctx.op === 'update') {
      if (db.failReviewUpdate) return { data: null, error: { message: 'simulated write failure' } };
      if (!row) return { data: null, error: { message: 'not found' } };
      Object.assign(row, ctx.payload);
      return { data: { ...row }, error: null };
    }
  }

  if (ctx.table === 'properties' && ctx.op === 'select') {
    const row = db.properties.get(String(ctx.filters.id));
    return { data: row ? { ...row } : null, error: null };
  }

  if (ctx.table === 'users' && ctx.op === 'select') {
    const row = db.users.get(String(ctx.filters.id));
    return { data: row ? { ...row } : null, error: null };
  }

  if (ctx.table === 'review_response_history') {
    if (ctx.op === 'insert') {
      if (db.failHistoryInsert) return { data: null, error: { message: 'history insert failed' } };
      db.history.push({ ...(ctx.payload as Row) });
      return { data: null, error: null };
    }
    if (ctx.op === 'delete') {
      db.deletedHistory.push({
        review_id: String(ctx.filters.review_id),
        version: Number(ctx.filters.version),
      });
      return { data: null, error: null };
    }
    return { data: null, error: null };
  }

  // Audit log and any other incidental writes succeed silently.
  return { data: null, error: null };
}

function builder(table: string) {
  const ctx: Ctx = { table, op: 'select', payload: null, filters: {} };
  const run = () => Promise.resolve(resolve(ctx));
  const b: Record<string, unknown> = {
    select: () => b,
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
    upsert: (p: Row) => {
      ctx.op = 'upsert';
      ctx.payload = p;
      return b;
    },
    delete: () => {
      ctx.op = 'delete';
      return b;
    },
    eq: (k: string, v: unknown) => {
      ctx.filters[k] = v;
      return b;
    },
    order: () => b,
    limit: () => b,
    single: () => run(),
    maybeSingle: () => run(),
    catch: (fn: (e: unknown) => unknown) => run().catch(fn),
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

const { addHostResponse, editHostResponse, deleteHostResponse, moderateHostResponse } =
  await import('../../src/services/review.service.js');

const reviewRow = () => db.reviews.get(REVIEW_ID) as Row;

describe('host response: ownership', () => {
  beforeEach(resetDb);

  it('rejects a host who does not own the reviewed property', async () => {
    const result = await addHostResponse(REVIEW_ID, OTHER_HOST_ID, 'Not my property');
    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(/only the property owner/i);
    expect(db.history).toHaveLength(0);
    expect(reviewRow().host_response).toBeNull();
  });

  it('rejects a non-owner attempting to edit or retract', async () => {
    await addHostResponse(REVIEW_ID, OWNER_ID, 'Thanks for the stay');
    const edit = await editHostResponse(REVIEW_ID, OTHER_HOST_ID, 'Hijacked');
    const del = await deleteHostResponse(REVIEW_ID, OTHER_HOST_ID);
    expect(edit.success).toBe(false);
    expect(del.success).toBe(false);
    expect(reviewRow().host_response).toBe('Thanks for the stay');
  });

  it('allows an authorized admin role to respond', async () => {
    const result = await addHostResponse(REVIEW_ID, ADMIN_ID, 'Admin reply');
    expect(result.success).toBe(true);
  });
});

describe('host response: create vs edit', () => {
  beforeEach(resetDb);

  it('creates the first response as version 1 with pending moderation', async () => {
    const result = await addHostResponse(REVIEW_ID, OWNER_ID, 'Thanks for the review');
    expect(result.success).toBe(true);
    expect(reviewRow().host_response).toBe('Thanks for the review');
    expect(reviewRow().host_response_mod_status).toBe('pending');
    expect(db.history).toHaveLength(1);
    expect(db.history[0]).toMatchObject({ version: 1, body: 'Thanks for the review' });
  });

  it('POST refuses to overwrite an existing response and writes nothing', async () => {
    await addHostResponse(REVIEW_ID, OWNER_ID, 'First');
    const second = await addHostResponse(REVIEW_ID, OWNER_ID, 'Second');
    expect(second.success).toBe(false);
    expect(second.success === false && second.error).toMatch(/already exists/i);
    expect(reviewRow().host_response).toBe('First');
    expect(db.history).toHaveLength(1);
  });

  it('PATCH refuses to create a response when none exists', async () => {
    const result = await editHostResponse(REVIEW_ID, OWNER_ID, 'Edit without original');
    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(/no response to edit/i);
    expect(db.history).toHaveLength(0);
  });

  it('repeated edits append history versions and keep the original edit deadline', async () => {
    await addHostResponse(REVIEW_ID, OWNER_ID, 'v1 text');
    const deadlineAfterCreate = reviewRow().host_response_edit_deadline;

    const e1 = await editHostResponse(REVIEW_ID, OWNER_ID, 'v2 text');
    const e2 = await editHostResponse(REVIEW_ID, OWNER_ID, 'v3 text');

    expect(e1.success && e2.success).toBe(true);
    expect(reviewRow().host_response).toBe('v3 text');
    expect(reviewRow().host_response_version).toBe(3);
    expect(reviewRow().host_response_edit_deadline).toBe(deadlineAfterCreate);
    expect(db.history.map((h) => h.version)).toEqual([1, 2, 3]);
    expect(db.history.map((h) => h.body)).toEqual(['v1 text', 'v2 text', 'v3 text']);
  });

  it('an edit resets moderation to pending', async () => {
    await addHostResponse(REVIEW_ID, OWNER_ID, 'Original');
    await moderateHostResponse(REVIEW_ID, 'approved', ADMIN_ID);
    expect(reviewRow().host_response_mod_status).toBe('approved');

    await editHostResponse(REVIEW_ID, OWNER_ID, 'Edited');
    expect(reviewRow().host_response_mod_status).toBe('pending');
  });
});

describe('host response: edit window', () => {
  beforeEach(resetDb);

  it('rejects an edit after the 48-hour window and keeps the prior response', async () => {
    await addHostResponse(REVIEW_ID, OWNER_ID, 'Posted long ago');
    // Push the deadline into the past.
    reviewRow().host_response_edit_deadline = new Date(Date.now() - 1000).toISOString();

    const result = await editHostResponse(REVIEW_ID, OWNER_ID, 'Too late');
    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(/within 48 hours/i);
    expect(reviewRow().host_response).toBe('Posted long ago');
    expect(db.history).toHaveLength(1);
  });
});

describe('host response: content validation', () => {
  beforeEach(resetDb);

  it('rejects empty and whitespace-only content', async () => {
    for (const body of ['', '   ', '\n\t ']) {
      const result = await addHostResponse(REVIEW_ID, OWNER_ID, body);
      expect(result.success).toBe(false);
      expect(result.success === false && result.error).toMatch(/required/i);
    }
    expect(db.history).toHaveLength(0);
  });

  it('rejects content over the 1000 character limit', async () => {
    const result = await addHostResponse(REVIEW_ID, OWNER_ID, 'a'.repeat(1001));
    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(/at most 1000/i);
  });

  it('strips markup so stored content never contains a script tag', async () => {
    const result = await addHostResponse(
      REVIEW_ID,
      OWNER_ID,
      'Thanks! <script>alert("x")</script>See you soon'
    );
    expect(result.success).toBe(true);
    expect(String(reviewRow().host_response)).not.toMatch(/<script/i);
    expect(String(reviewRow().host_response)).toMatch(/See you soon/);
  });
});

describe('host response: moderation and retraction', () => {
  beforeEach(resetDb);

  it('a moderator-removed response cannot be resubmitted or edited', async () => {
    await addHostResponse(REVIEW_ID, OWNER_ID, 'Disputed text');
    await moderateHostResponse(REVIEW_ID, 'removed', ADMIN_ID, 'policy');
    expect(reviewRow().host_response).toBeNull();

    const repost = await addHostResponse(REVIEW_ID, OWNER_ID, 'Try again');
    const edit = await editHostResponse(REVIEW_ID, OWNER_ID, 'Try again');
    expect(repost.success).toBe(false);
    expect(edit.success).toBe(false);
    expect(repost.success === false && repost.error).toMatch(/removed by a moderator/i);
  });

  it('a host retracting their own response can post a new one afterwards', async () => {
    await addHostResponse(REVIEW_ID, OWNER_ID, 'Will retract');
    const del = await deleteHostResponse(REVIEW_ID, OWNER_ID);
    expect(del.success).toBe(true);
    // Retraction must not be recorded as a moderator removal.
    expect(reviewRow().host_response_mod_status).toBe('pending');

    const repost = await addHostResponse(REVIEW_ID, OWNER_ID, 'Posting again');
    expect(repost.success).toBe(true);
    expect(reviewRow().host_response).toBe('Posting again');
  });

  it('retracting when there is no response reports a clear error', async () => {
    const result = await deleteHostResponse(REVIEW_ID, OWNER_ID);
    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(/no response to delete/i);
  });
});

describe('host response: failed writes never erase a valid prior response', () => {
  beforeEach(resetDb);

  it('a failed review update rolls back the new history row and keeps the old text', async () => {
    await addHostResponse(REVIEW_ID, OWNER_ID, 'Stable text');
    db.failReviewUpdate = true;

    const result = await editHostResponse(REVIEW_ID, OWNER_ID, 'Broken edit');
    expect(result.success).toBe(false);
    expect(reviewRow().host_response).toBe('Stable text');
    expect(db.deletedHistory).toEqual([{ review_id: REVIEW_ID, version: 2 }]);
  });

  it('a failed history insert leaves the visible response untouched', async () => {
    await addHostResponse(REVIEW_ID, OWNER_ID, 'Stable text');
    db.failHistoryInsert = true;

    const result = await editHostResponse(REVIEW_ID, OWNER_ID, 'Broken edit');
    expect(result.success).toBe(false);
    expect(reviewRow().host_response).toBe('Stable text');
    expect(reviewRow().host_response_version).toBe(1);
  });
});
