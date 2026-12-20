/**
 * User moderation service tests (issue #1173).
 *
 * Runs the real service against a small in-memory query engine that honours
 * eq / in / select / update / insert, so tests can assert the stored user
 * state and the audit rows that were written, not only the return values.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test';

type Row = Record<string, unknown>;

type TableName = 'users' | 'properties' | 'bookings' | 'audit_logs';

const db: {
  users: Row[];
  properties: Row[];
  bookings: Row[];
  audit_logs: Row[];
  failNext: boolean;
  /** Runs just before an UPDATE is applied, to simulate a concurrent writer. */
  beforeUpdate?: () => void;
} = { users: [], properties: [], bookings: [], audit_logs: [], failNext: false };

function applyFilters(rows: Row[], filters: Array<(r: Row) => boolean>): Row[] {
  return rows.filter((r) => filters.every((f) => f(r)));
}

function queryBuilder(table: TableName) {
  const filters: Array<(r: Row) => boolean> = [];
  let pendingUpdate: Row | null = null;
  let pendingInsert: Row | null = null;

  const builder: any = {};
  builder.select = () => builder;
  builder.eq = (col: string, val: unknown) => {
    filters.push((r) => r[col] === val);
    return builder;
  };
  builder.in = (col: string, vals: unknown[]) => {
    filters.push((r) => vals.includes(r[col]));
    return builder;
  };
  builder.update = (values: Row) => {
    pendingUpdate = values;
    return builder;
  };
  builder.insert = (row: Row) => {
    pendingInsert = row;
    return builder;
  };

  const run = (): { data: unknown; error: unknown } => {
    if (db.failNext) {
      db.failNext = false;
      return { data: null, error: { message: 'simulated outage' } };
    }
    if (pendingInsert) {
      db[table].push({ ...pendingInsert });
      return { data: pendingInsert, error: null };
    }
    if (pendingUpdate && db.beforeUpdate) {
      const hook = db.beforeUpdate;
      db.beforeUpdate = undefined;
      hook();
    }
    const matched = applyFilters(db[table], filters);
    if (pendingUpdate) {
      for (const row of matched) Object.assign(row, pendingUpdate);
      return { data: matched, error: null };
    }
    return { data: matched, error: null };
  };

  builder.maybeSingle = async () => {
    const { data, error } = run();
    const rows = (data as Row[] | null) ?? [];
    if (error) return { data: null, error };
    if (pendingUpdate) return { data: rows[0] ?? null, error: null };
    return { data: rows[0] ?? null, error: null };
  };
  builder.single = builder.maybeSingle;
  builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(run()).then(resolve, reject);

  return builder;
}

mock.module('../../src/config/supabase.js', () => ({
  supabase: {
    from: (table: string) => queryBuilder(table as TableName),
  },
}));

const { suspendUserAccount, restoreUserAccount, isUserSuspended } = await import(
  '../../src/services/userModeration.service.js'
);

const ADMIN = '00000000-0000-4000-8000-00000000000a';
const MODERATOR = '00000000-0000-4000-8000-00000000000b';
const TARGET = '00000000-0000-4000-8000-0000000000c1';
const REASON = 'Repeated abusive messages reported by hosts';

function reset(): void {
  db.users = [
    { id: ADMIN, status: 'active', role: 'admin' },
    { id: TARGET, status: 'active', role: 'tenant', suspended_at: null },
  ];
  db.properties = [{ id: 'prop-1', owner_id: TARGET }];
  db.bookings = [];
  db.audit_logs = [];
  db.failNext = false;
  db.beforeUpdate = undefined;
}

function suspendParams(overrides: Partial<Parameters<typeof suspendUserAccount>[0]> = {}) {
  return {
    actorId: ADMIN,
    actorRole: 'admin',
    targetId: TARGET,
    reason: REASON,
    requestId: 'req-1',
    ip: '10.0.0.1',
    ...overrides,
  };
}

describe('suspendUserAccount', () => {
  beforeEach(reset);

  it('suspends an account, stores the reason and writes an audit row linked to the request', async () => {
    const result = await suspendUserAccount(suspendParams());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe('suspended');
    expect(result.effects.length).toBeGreaterThan(0);

    const user = db.users.find((u) => u.id === TARGET)!;
    expect(user.status).toBe('suspended');
    expect(user.suspension_reason).toBe(REASON);
    expect(user.suspended_by).toBe(ADMIN);
    expect(typeof user.suspended_at).toBe('string');

    const audit = db.audit_logs.find((a) => a.action === 'admin.user_suspend');
    expect(audit).toBeDefined();
    expect(audit?.actor_id).toBe(ADMIN);
    expect(audit?.target_id).toBe(TARGET);
    expect(audit?.request_id).toBe('req-1');
    expect(audit?.success).toBe(true);
    expect((audit?.metadata as Row).reason).toBe(REASON);
  });

  it('refuses self-suspension without changing the account', async () => {
    const result = await suspendUserAccount(suspendParams({ targetId: ADMIN }));
    expect(result).toMatchObject({ ok: false, status: 403, code: 'SELF_SUSPENSION' });
    expect(db.users.find((u) => u.id === ADMIN)!.status).toBe('active');
  });

  it('refuses a non-admin actor even when the route was reached', async () => {
    const result = await suspendUserAccount(suspendParams({ actorId: MODERATOR, actorRole: 'moderator' }));
    expect(result).toMatchObject({ ok: false, status: 403, code: 'ACTOR_NOT_ADMIN' });
    expect(db.users.find((u) => u.id === TARGET)!.status).toBe('active');
  });

  it('refuses when the user has an active booking as tenant', async () => {
    db.bookings = [{ id: 'b-1', user_id: TARGET, property_id: 'other', status: 'Confirmed' }];
    const result = await suspendUserAccount(suspendParams());
    expect(result).toMatchObject({ ok: false, status: 409, code: 'ACTIVE_BOOKINGS' });
    expect(db.users.find((u) => u.id === TARGET)!.status).toBe('active');
  });

  it('refuses when a booking is held on a property the user owns', async () => {
    db.bookings = [{ id: 'b-2', user_id: 'guest', property_id: 'prop-1', status: 'Pending' }];
    const result = await suspendUserAccount(suspendParams());
    expect(result).toMatchObject({ ok: false, status: 409, code: 'ACTIVE_BOOKINGS' });
  });

  it('allows suspension when only completed or cancelled bookings exist', async () => {
    db.bookings = [{ id: 'b-3', user_id: TARGET, property_id: 'other', status: 'Completed' }];
    const result = await suspendUserAccount(suspendParams());
    expect(result.ok).toBe(true);
  });

  it('refuses a blank reason', async () => {
    const result = await suspendUserAccount(suspendParams({ reason: '   ' }));
    expect(result).toMatchObject({ ok: false, status: 422, code: 'REASON_REQUIRED' });
  });

  it('refuses an account that is already suspended', async () => {
    db.users.find((u) => u.id === TARGET)!.status = 'suspended';
    const result = await suspendUserAccount(suspendParams());
    expect(result).toMatchObject({ ok: false, status: 409, code: 'ALREADY_SUSPENDED' });
  });

  it('returns 404 for an unknown user', async () => {
    const result = await suspendUserAccount(suspendParams({ targetId: 'missing' }));
    expect(result).toMatchObject({ ok: false, status: 404, code: 'USER_NOT_FOUND' });
  });

  it('reports a concurrent change between read and write instead of overwriting it', async () => {
    // Another writer suspends the account after this request has read it.
    db.beforeUpdate = () => {
      db.users.find((u) => u.id === TARGET)!.status = 'suspended';
    };
    const result = await suspendUserAccount(suspendParams());
    expect(result).toMatchObject({ ok: false, status: 409, code: 'CONCURRENT_UPDATE' });
    // The other writer's state is kept, and no success audit row is written.
    expect(db.users.find((u) => u.id === TARGET)!.status).toBe('suspended');
    expect(db.audit_logs.some((a) => a.action === 'admin.user_suspend' && a.success === true)).toBe(false);
  });

  it('surfaces a database failure as a 500 without changing state', async () => {
    db.failNext = true;
    const result = await suspendUserAccount(suspendParams());
    expect(result).toMatchObject({ ok: false, status: 500, code: 'DB_ERROR' });
  });

  it('records a denied attempt in the audit trail', async () => {
    await suspendUserAccount(suspendParams({ targetId: ADMIN }));
    const audit = db.audit_logs.find((a) => a.action === 'admin.user_suspend');
    expect(audit?.success).toBe(false);
    expect(audit?.error).toBe('SELF_SUSPENSION');
  });
});

describe('restoreUserAccount', () => {
  beforeEach(() => {
    reset();
    const user = db.users.find((u) => u.id === TARGET)!;
    user.status = 'suspended';
    user.suspended_at = '2026-12-01T00:00:00Z';
  });

  it('restores login by clearing suspended_at, and audits the restoration', async () => {
    const result = await restoreUserAccount({ actorId: ADMIN, actorRole: 'admin', targetId: TARGET, reason: 'Appeal upheld after review' });
    expect(result.ok).toBe(true);

    const user = db.users.find((u) => u.id === TARGET)!;
    expect(user.status).toBe('active');
    expect(user.suspended_at).toBeNull();
    expect(user.restoration_reason).toBe('Appeal upheld after review');

    const audit = db.audit_logs.find((a) => a.action === 'admin.user_activate');
    expect(audit?.success).toBe(true);
    expect((audit?.metadata as Row).funds_restored).toBe(false);
  });

  it('is blocked while the user is party to an open dispute', async () => {
    db.bookings = [{ id: 'd-1', user_id: TARGET, property_id: 'other', status: 'Disputed' }];
    const result = await restoreUserAccount({ actorId: ADMIN, actorRole: 'admin', targetId: TARGET, reason: 'Appeal upheld after review' });
    expect(result).toMatchObject({ ok: false, status: 409, code: 'ACTIVE_DISPUTES' });
    expect(db.users.find((u) => u.id === TARGET)!.status).toBe('suspended');
  });

  it('refuses an account that is not suspended', async () => {
    db.users.find((u) => u.id === TARGET)!.status = 'active';
    const result = await restoreUserAccount({ actorId: ADMIN, actorRole: 'admin', targetId: TARGET, reason: 'Appeal upheld after review' });
    expect(result).toMatchObject({ ok: false, status: 409, code: 'NOT_SUSPENDED' });
  });

  it('refuses self-restoration and non-admin actors', async () => {
    const self = await restoreUserAccount({ actorId: TARGET, actorRole: 'admin', targetId: TARGET, reason: 'Appeal upheld after review' });
    expect(self).toMatchObject({ ok: false, status: 403, code: 'SELF_RESTORATION' });

    const moderator = await restoreUserAccount({ actorId: MODERATOR, actorRole: 'moderator', targetId: TARGET, reason: 'Appeal upheld after review' });
    expect(moderator).toMatchObject({ ok: false, status: 403, code: 'ACTOR_NOT_ADMIN' });
    expect(db.users.find((u) => u.id === TARGET)!.status).toBe('suspended');
  });
});

describe('isUserSuspended', () => {
  beforeEach(reset);

  it('is true for a suspended status or a suspended_at timestamp', async () => {
    db.users.find((u) => u.id === TARGET)!.status = 'suspended';
    expect(await isUserSuspended(TARGET)).toBe(true);

    db.users.find((u) => u.id === TARGET)!.status = 'active';
    db.users.find((u) => u.id === TARGET)!.suspended_at = '2026-12-01T00:00:00Z';
    expect(await isUserSuspended(TARGET)).toBe(true);
  });

  it('is false for an active account and for an unknown user', async () => {
    expect(await isUserSuspended(TARGET)).toBe(false);
    expect(await isUserSuspended('nobody')).toBe(false);
  });

  it('fails closed when the account state cannot be read', async () => {
    db.failNext = true;
    expect(await isUserSuspended(TARGET)).toBe(true);
  });
});
