/**
 * Unit tests for moderation evidence retention and legal holds (#1169).
 *
 * An in-memory fake of the Supabase query builder stands in for the database so
 * tests can assert which evidence is purged, retained on hold, or left alone, and
 * that every outcome is audited. Module mocks use mock.module because Bun 1.1.38
 * does not allow assigning to ES module namespace exports.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test';

// ── In-memory tables ─────────────────────────────────────────────────────────

type Row = Record<string, any>;
const db: { moderation_evidence: Row[]; reports: Row[] } = { moderation_evidence: [], reports: [] };
let failDeleteFor: string | null = null;
let failSelect = false;

const auditEntries: Array<{ action: string; resourceId: string; meta: Row }> = [];

function getPath(row: Row, path: string): unknown {
  // Supports embedded relations written as `reports.reporter_id` after an embed.
  return path.split('.').reduce<any>((acc, key) => (acc == null ? undefined : acc[key]), row);
}

class FakeEvidenceQuery implements PromiseLike<{ data: any; error: { message: string } | null }> {
  private filters: Array<(row: Row) => boolean> = [];
  private op: 'select' | 'delete' = 'select';
  private limitN = Number.POSITIVE_INFINITY;

  constructor(private table: keyof typeof db) {}

  select() {
    return this;
  }
  delete() {
    this.op = 'delete';
    return this;
  }
  eq(col: string, value: unknown) {
    this.filters.push((row) => getPath(row, col) === value);
    return this;
  }
  lt(col: string, value: string) {
    this.filters.push((row) => row[col] != null && String(row[col]) < value);
    return this;
  }
  is(col: string, value: null) {
    this.filters.push((row) => (row[col] ?? null) === value);
    return this;
  }
  limit(n: number) {
    this.limitN = n;
    return this;
  }
  then<TR1 = unknown, TR2 = never>(
    onfulfilled?: ((value: any) => TR1 | PromiseLike<TR1>) | null,
    onrejected?: ((reason: unknown) => TR2 | PromiseLike<TR2>) | null
  ): PromiseLike<TR1 | TR2> {
    return this.exec().then(onfulfilled, onrejected);
  }

  private async exec() {
    if (this.op === 'select' && failSelect && this.table === 'moderation_evidence') {
      return { data: null, error: { message: 'connection reset' } };
    }
    // Embedded relation for `reports!inner(reporter_id)`: attach the parent report
    // before filters run, as PostgREST does for embedded-resource filters.
    const enriched = db[this.table].map((row) => {
      if (this.table !== 'moderation_evidence') return row;
      const report = db.reports.find((r) => r.id === row.report_id);
      return { ...row, reports: report ? { reporter_id: report.reporter_id } : null };
    });
    const matched = enriched.filter((row) => this.filters.every((f) => f(row)));

    if (this.op === 'delete') {
      const target = matched[0];
      if (target && failDeleteFor === target.id)
        return { data: null, error: { message: 'delete blocked' } };
      for (const row of matched) {
        const idx = db[this.table].findIndex((r) => r.id === row.id);
        if (idx >= 0) db[this.table].splice(idx, 1);
      }
      return { data: null, error: null };
    }

    return { data: matched.slice(0, this.limitN), error: null };
  }
}

mock.module('../../src/config/supabase.js', () => ({
  supabase: { from: (table: keyof typeof db) => new FakeEvidenceQuery(table) },
}));

mock.module('../../src/services/auditLogger.service.js', () => ({
  auditLogger: {
    log: mock(async (entry: { action: string; resourceId: string; meta: Row }) => {
      auditEntries.push({ action: entry.action, resourceId: entry.resourceId, meta: entry.meta });
    }),
  },
}));

const { cleanupExpiredModerationEvidence, getActiveLegalHolds } = await import(
  '../../src/services/privacy.service.js'
);

// ── Fixtures ─────────────────────────────────────────────────────────────────

const NOW = new Date('2026-06-01T00:00:00Z');
const PAST = '2026-01-01T00:00:00Z';
const FUTURE = '2026-12-01T00:00:00Z';

function evidence(id: string, overrides: Row = {}): Row {
  return {
    id,
    report_id: `report-${id}`,
    expires_at: PAST,
    legal_hold_active: false,
    legal_hold_id: null,
    purged_at: null,
    ...overrides,
  };
}

beforeEach(() => {
  db.moderation_evidence = [];
  db.reports = [];
  failDeleteFor = null;
  failSelect = false;
  auditEntries.length = 0;
});

// ── Cleanup ──────────────────────────────────────────────────────────────────

describe('cleanupExpiredModerationEvidence', () => {
  it('purges expired evidence that is not on hold and audits the purge', async () => {
    db.moderation_evidence = [evidence('e1')];

    const summary = await cleanupExpiredModerationEvidence(NOW);

    expect(summary).toEqual({ processed: 1, purged: 1, retainedOnHold: 0, failed: 0 });
    expect(db.moderation_evidence).toHaveLength(0);
    expect(auditEntries.map((a) => a.action)).toEqual([
      'privacy.moderation_evidence_expired_purged',
    ]);
    expect(auditEntries[0].resourceId).toBe('e1');
  });

  it('retains expired evidence under an active legal hold and audits the retention', async () => {
    db.moderation_evidence = [evidence('e2', { legal_hold_active: true, legal_hold_id: 'hold-9' })];

    const summary = await cleanupExpiredModerationEvidence(NOW);

    expect(summary.retainedOnHold).toBe(1);
    expect(summary.purged).toBe(0);
    expect(db.moderation_evidence).toHaveLength(1);
    expect(auditEntries.map((a) => a.action)).toEqual([
      'privacy.moderation_evidence_retained_legal_hold',
    ]);
  });

  it('leaves evidence that has not yet reached its retention expiry untouched', async () => {
    db.moderation_evidence = [evidence('e3', { expires_at: FUTURE })];

    const summary = await cleanupExpiredModerationEvidence(NOW);

    expect(summary.processed).toBe(0);
    expect(db.moderation_evidence).toHaveLength(1);
    expect(auditEntries).toHaveLength(0);
  });

  it('skips evidence that was already purged', async () => {
    db.moderation_evidence = [evidence('e4', { purged_at: '2026-02-01T00:00:00Z' })];

    const summary = await cleanupExpiredModerationEvidence(NOW);

    expect(summary.processed).toBe(0);
  });

  it('counts a failed delete, audits it, and keeps processing the rest of the batch', async () => {
    db.moderation_evidence = [evidence('bad'), evidence('good')];
    failDeleteFor = 'bad';

    const summary = await cleanupExpiredModerationEvidence(NOW);

    expect(summary).toEqual({ processed: 2, purged: 1, retainedOnHold: 0, failed: 1 });
    expect(auditEntries.map((a) => a.action)).toContain(
      'privacy.moderation_evidence_cleanup_failed'
    );
    expect(db.moderation_evidence.map((r) => r.id)).toEqual(['bad']);
  });

  it('fails loudly when the expired-evidence query fails, so the worker retries', async () => {
    db.moderation_evidence = [evidence('e5')];
    failSelect = true;

    await expect(cleanupExpiredModerationEvidence(NOW)).rejects.toThrow(
      'Failed to load expired evidence'
    );
    expect(db.moderation_evidence).toHaveLength(1);
  });
});

// ── Legal holds and account deletion ─────────────────────────────────────────

describe('getActiveLegalHolds', () => {
  it("returns only active holds on evidence belonging to the user's reports", async () => {
    db.reports = [
      { id: 'report-a', reporter_id: 'user-1' },
      { id: 'report-b', reporter_id: 'user-2' },
    ];
    db.moderation_evidence = [
      evidence('a', { report_id: 'report-a', legal_hold_active: true, legal_hold_id: 'h1' }),
      evidence('b', { report_id: 'report-b', legal_hold_active: true, legal_hold_id: 'h2' }),
      evidence('c', { report_id: 'report-a', legal_hold_active: false }),
    ];

    const holds = await getActiveLegalHolds('user-1');

    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({
      evidence_id: 'a',
      report_id: 'report-a',
      hold_reason: 'legal_hold:h1',
    });
  });

  it('returns an empty list when the user has no held evidence', async () => {
    db.reports = [{ id: 'report-a', reporter_id: 'user-1' }];
    db.moderation_evidence = [evidence('a', { report_id: 'report-a' })];
    expect(await getActiveLegalHolds('user-1')).toEqual([]);
  });
});
