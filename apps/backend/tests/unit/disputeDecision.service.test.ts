/**
 * Dispute decision policy (#1175): only reviewers may decide, a decision never
 * implies settlement, conflicting reviewers are rejected, and party-facing
 * summaries never leak reviewer or evidence detail.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

type Result = { data?: unknown; error?: unknown };

const state: {
  queue: Result[];
  upserts: Array<Record<string, unknown>>;
  updates: Array<Record<string, unknown>>;
  audits: Array<Record<string, unknown>>;
} = { queue: [], upserts: [], updates: [], audits: [] };

// Each supabase.from() call consumes the next queued result. Terminal calls
// (maybeSingle / single) return it; write payloads are recorded for asserts.
function chain() {
  const next = state.queue.shift() ?? { data: null, error: null };
  const c: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'order']) {
    c[m] = () => c;
  }
  c.upsert = (row: Record<string, unknown>) => {
    state.upserts.push(row);
    return c;
  };
  c.update = (patch: Record<string, unknown>) => {
    state.updates.push(patch);
    return c;
  };
  c.maybeSingle = async () => next;
  c.single = async () => next;
  return c;
}

const fakeSupabase = { from: mock((_: string) => chain()) };
mock.module('../../src/config/supabase.js', () => ({ supabase: fakeSupabase }));
mock.module('../../src/services/auditLogger.service.js', () => ({
  auditLogger: {
    log: async (entry: Record<string, unknown>) => {
      state.audits.push(entry);
    },
  },
}));

const svc = await import('../../src/services/disputeDecision.service.js');
const { DisputeDecisionError } = svc;

beforeEach(() => {
  state.queue = [];
  state.upserts = [];
  state.updates = [];
  state.audits = [];
});

describe('reviewer authority', () => {
  it('lets only admins and moderators decide a dispute', () => {
    expect(svc.canDecideDispute('admin')).toBe(true);
    expect(svc.canDecideDispute('moderator')).toBe(true);
    for (const role of ['tenant', 'host', 'support', 'finance', '', null, undefined]) {
      expect(svc.canDecideDispute(role)).toBe(false);
    }
  });

  it('rejects a non-admin decision before touching the database', async () => {
    const err = await svc
      .recordDisputeDecision(
        'b1',
        { id: 'u1', role: 'host' },
        { decision: 'refund_tenant', reasoning: 'x' },
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DisputeDecisionError);
    expect((err as InstanceType<typeof DisputeDecisionError>).statusCode).toBe(403);
    expect(fakeSupabase.from).not.toHaveBeenCalled();
    expect(state.audits.at(-1)).toMatchObject({ action: 'dispute.decision_recorded', success: false });
  });
});

describe('decision mapping', () => {
  it('maps the two supported outcomes onto a decision and booking status', () => {
    expect(svc.outcomeToDecision('refund_tenant')).toBe('refund_tenant');
    expect(svc.outcomeToDecision('release_to_host')).toBe('release_to_host');
    expect(svc.decisionToBookingStatus('release_to_host')).toBe('Completed');
    expect(svc.decisionToBookingStatus('refund_tenant')).toBe('Cancelled');
  });

  it('refuses split outcomes rather than approximating them with a whole-amount move', () => {
    try {
      svc.outcomeToDecision('split');
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).toBeInstanceOf(DisputeDecisionError);
      expect((e as InstanceType<typeof DisputeDecisionError>).code).toBe('UNSUPPORTED_OUTCOME');
    }
  });
});

describe('reviewer conflicts', () => {
  it('flags a decision recorded by a different reviewer', () => {
    expect(svc.hasConflictingReviewer({ reviewer_id: 'a' }, 'b')).toBe(true);
  });

  it('allows the same reviewer to revise their own decision, and allows a first decision', () => {
    expect(svc.hasConflictingReviewer({ reviewer_id: 'a' }, 'a')).toBe(false);
    expect(svc.hasConflictingReviewer(null, 'a')).toBe(false);
  });

  it('rejects a conflicting reviewer with 409 and writes nothing', async () => {
    state.queue.push({ data: { id: 'd1', reviewer_id: 'other-admin' } });
    const err = await svc
      .recordDisputeDecision('b1', { id: 'admin-1', role: 'admin' }, { decision: 'release_to_host' })
      .catch((e: unknown) => e);
    expect((err as InstanceType<typeof DisputeDecisionError>).code).toBe('CONFLICTING_REVIEWER');
    expect((err as InstanceType<typeof DisputeDecisionError>).statusCode).toBe(409);
    expect(state.upserts).toHaveLength(0);
  });
});

describe('decision is separate from settlement', () => {
  it('records a new decision with settlement pending, never settled', async () => {
    state.queue.push({ data: null }); // no existing decision
    state.queue.push({ data: { booking_id: 'b1', settlement_status: 'pending', decision: 'refund_tenant' } });

    const record = await svc.recordDisputeDecision(
      'b1',
      { id: 'admin-1', role: 'moderator' },
      { decision: 'refund_tenant', reasoning: 'no-show', evidenceRefs: ['ev-1', 'ev-2'] },
    );

    expect(state.upserts[0]).toMatchObject({
      booking_id: 'b1',
      reviewer_id: 'admin-1',
      settlement_status: 'pending',
      evidence_refs: ['ev-1', 'ev-2'],
    });
    expect(record.settlement_status).toBe('pending');
    expect(state.audits.at(-1)).toMatchObject({ success: true, action: 'dispute.decision_recorded' });
  });

  it('marks settlement settled only from a verified success', () => {
    const ok = svc.applySettlementResult({ ok: true, reference: 'tx-9' }, '2026-01-01T00:00:00Z');
    expect(ok).toMatchObject({ settlement_status: 'settled', settlement_reference: 'tx-9', settled_at: '2026-01-01T00:00:00Z' });
  });

  it('records a payment failure as failed, with no settled timestamp', () => {
    const failed = svc.applySettlementResult({ ok: false, error: 'stellar timeout' }, '2026-01-01T00:00:00Z');
    expect(failed).toMatchObject({ settlement_status: 'failed', settlement_error: 'stellar timeout', settled_at: null });
  });

  it('persists a payment failure against the decision', async () => {
    state.queue.push({ data: { booking_id: 'b1', settlement_status: 'failed' } });
    const record = await svc.recordSettlementResult('b1', { ok: false, error: 'declined' });
    expect(state.updates[0]).toMatchObject({ settlement_status: 'failed', settlement_error: 'declined' });
    expect(record.settlement_status).toBe('failed');
  });

  it('reports NOT_FOUND when settling a booking with no recorded decision', async () => {
    state.queue.push({ data: null });
    const err = await svc.recordSettlementResult('b1', { ok: true }).catch((e: unknown) => e);
    expect((err as InstanceType<typeof DisputeDecisionError>).code).toBe('NOT_FOUND');
  });
});

describe('party-facing summary', () => {
  it('describes the outcome and verified payment state', () => {
    expect(svc.buildPartyOutcomeSummary('refund_tenant', 'settled')).toBe(
      'The dispute was resolved in favor of the tenant. The related payment has been settled.',
    );
    expect(svc.buildPartyOutcomeSummary('release_to_host', 'failed')).toContain('under review');
    expect(svc.buildPartyOutcomeSummary('release_to_host', 'pending')).toContain('still being processed');
  });

  it('never includes reviewer identity, reasoning, or evidence references', () => {
    const text = svc.buildPartyOutcomeSummary('refund_tenant', 'pending');
    expect(text).not.toMatch(/reviewer|reasoning|evidence|admin-1/i);
  });
});
