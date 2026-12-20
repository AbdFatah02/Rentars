/**
 * Export protections (#1176): per-role projections, entitlement from the stored
 * role, owner-only and expiring downloads, bounded paging, CSV injection
 * defence, and metadata-only audit entries.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

type Response = { data?: unknown; error?: unknown; count?: number | null };

const state: {
  queue: Array<{ table: string; res: Response }>;
  calls: Array<{ table: string; ops: Array<[string, unknown[]]> }>;
  inserts: Array<Record<string, unknown>>;
  audits: Array<Record<string, unknown>>;
} = { queue: [], calls: [], inserts: [], audits: [] };

// Each supabase.from() consumes the next queued response for its table. The
// builder is awaitable and also terminates in maybeSingle()/single().
function builder(table: string) {
  const res = (state.queue.find((q) => q.table === table) ?? null);
  if (res) state.queue.splice(state.queue.indexOf(res), 1);
  const response: Response = res?.res ?? { data: null, error: null };
  const entry = { table, ops: [] as Array<[string, unknown[]]> };
  state.calls.push(entry);
  const b: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'gt', 'order', 'limit']) {
    b[m] = (...args: unknown[]) => {
      entry.ops.push([m, args]);
      return b;
    };
  }
  b.insert = (row: Record<string, unknown>) => {
    state.inserts.push(row);
    entry.ops.push(['insert', [row]]);
    return b;
  };
  b.maybeSingle = async () => response;
  b.single = async () => response;
  // biome-ignore lint/suspicious/noThenProperty: mirrors Supabase's awaitable builder
  b.then = (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
    Promise.resolve(response).then(ok, fail);
  return b;
}

const fakeSupabase = { from: mock((table: string) => builder(table)) };
mock.module('../../src/config/supabase.js', () => ({ supabase: fakeSupabase }));
mock.module('../../src/services/auditLogger.service.js', () => ({
  auditLogger: {
    log: async (entry: Record<string, unknown>) => {
      state.audits.push(entry);
    },
  },
}));

const exp = await import('../../src/services/export.service.js');

beforeEach(() => {
  state.queue = [];
  state.calls = [];
  state.inserts = [];
  state.audits = [];
});

function queue(table: string, res: Response) {
  state.queue.push({ table, res });
}

describe('entitlement', () => {
  it('lets a host export only the host projection of host bookings', () => {
    expect(exp.isEntitledToExport('host', 'host_bookings', 'host')).toBe(true);
    expect(exp.isEntitledToExport('tenant', 'host_bookings', 'host')).toBe(false);
    expect(exp.isEntitledToExport('host', 'host_bookings', 'admin')).toBe(false);
  });

  it('does not let a host take the admin projection, and needs bookings authority for it', () => {
    expect(exp.isEntitledToExport('host', 'admin_bookings', 'admin')).toBe(false);
    expect(exp.isEntitledToExport('admin', 'admin_bookings', 'admin')).toBe(true);
    expect(exp.isEntitledToExport(null, 'admin_bookings', 'admin')).toBe(false);
  });
});

describe('projections', () => {
  it('drops every field outside the documented projection', () => {
    const raw = {
      id: 'b1',
      property_id: 'p1',
      tenant_id: 'tenant-9',
      check_in: '2026-01-01',
      check_out: '2026-01-03',
      status: 'Completed',
      total_price: '100',
      currency: 'USDC',
      created_at: 'x',
      wallet_address: 'G...secret',
      tenant_email: 'a@b.c',
      escrow_hash: 'abc',
    };
    const host = exp.projectRow('host_bookings', raw);
    expect(Object.keys(host)).toEqual([...exp.EXPORT_PROJECTIONS.host_bookings]);
    expect(host).not.toHaveProperty('tenant_id');
    expect(host).not.toHaveProperty('wallet_address');
    expect(host).not.toHaveProperty('tenant_email');
  });

  it('flattens the joined owner into host_id for admin exports only', () => {
    const raw = { id: 'b1', tenant_id: 't1', properties: { owner_id: 'h1' } };
    expect(exp.normalizeBookingRow('admin_bookings', raw)).toMatchObject({ host_id: 'h1', tenant_id: 't1' });
    expect(exp.normalizeBookingRow('host_bookings', raw)).not.toHaveProperty('host_id');
  });
});

describe('CSV output', () => {
  it('quotes commas, quotes and newlines', () => {
    expect(exp.escapeCsvCell('a,b')).toBe('"a,b"');
    expect(exp.escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(exp.escapeCsvCell('line1\nline2')).toBe('"line1\nline2"');
  });

  it('neutralises spreadsheet formula triggers', () => {
    expect(exp.escapeCsvCell('=HYPERLINK("x")')).toMatch(/^"?'=/);
    expect(exp.escapeCsvCell('+1')).toBe("'+1");
    expect(exp.escapeCsvCell('-2')).toBe("'-2");
    expect(exp.escapeCsvCell('@cmd')).toBe("'@cmd");
  });

  it('renders null as an empty cell', () => {
    expect(exp.escapeCsvCell(null)).toBe('');
    expect(exp.escapeCsvCell(undefined)).toBe('');
  });
});

describe('tokens and expiry', () => {
  it('stores a digest, never the token itself', () => {
    const token = 'raw-download-token';
    const digest = exp.hashDownloadToken(token);
    expect(digest).not.toContain(token);
    expect(digest).toHaveLength(64);
    expect(exp.hashDownloadToken(token)).toBe(digest);
  });

  it('treats a link as expired at and after its expiry instant', () => {
    const at = '2026-01-01T00:15:00.000Z';
    expect(exp.isExpired(at, new Date('2026-01-01T00:14:59.999Z'))).toBe(false);
    expect(exp.isExpired(at, new Date('2026-01-01T00:15:00.000Z'))).toBe(true);
  });
});

describe('createExport', () => {
  it('rejects an unsupported dataset or projection without touching the database', async () => {
    const r = await exp.createExport({ ownerId: 'h1', dataset: 'everything', role: 'host' });
    expect(r).toMatchObject({ success: false, statusCode: 400 });
    expect(fakeSupabase.from).not.toHaveBeenCalled();
  });

  it('denies a tenant and audits the denial without creating a record', async () => {
    queue('users', { data: { role: 'tenant' } });
    const r = await exp.createExport({ ownerId: 't1', dataset: 'host_bookings', role: 'host' });
    expect(r).toMatchObject({ success: false, statusCode: 403 });
    expect(state.inserts).toHaveLength(0);
    expect(state.audits.at(-1)).toMatchObject({ action: 'export.denied', success: false });
  });

  it('refuses exports over the row ceiling rather than truncating them', async () => {
    queue('users', { data: { role: 'host' } });
    queue('bookings', { data: null, count: exp.MAX_EXPORT_ROWS + 1 });
    const r = await exp.createExport({ ownerId: 'h1', dataset: 'host_bookings', role: 'host' });
    expect(r).toMatchObject({ success: false, statusCode: 422 });
    expect(state.inserts).toHaveLength(0);
  });

  it('creates a 15-minute record holding only a token hash, and audits metadata only', async () => {
    queue('users', { data: { role: 'host' } });
    queue('bookings', { data: null, count: 3 });
    queue('data_exports', { data: { id: 'exp-1' } });

    const r = await exp.createExport({ ownerId: 'h1', dataset: 'host_bookings', role: 'host' });
    expect(r.success).toBe(true);
    const row = state.inserts[0];
    expect(row).toMatchObject({ owner_id: 'h1', dataset: 'host_bookings', role: 'host' });
    expect(row).not.toHaveProperty('download_token');
    expect(String(row.token_hash)).toHaveLength(64);

    const audit = state.audits.at(-1);
    expect(audit).toMatchObject({ action: 'export.generated', success: true });
    expect(JSON.stringify(audit)).not.toContain('download_token');
  });
});

describe('getExportDownload', () => {
  const future = new Date(Date.now() + 60_000).toISOString();

  it('returns not-found for an unknown token', async () => {
    queue('data_exports', { data: null });
    const r = await exp.getExportDownload('nope', 'h1');
    expect(r).toMatchObject({ success: false, statusCode: 404 });
  });

  it('forbids a different host from downloading and audits the attempt', async () => {
    queue('data_exports', {
      data: { id: 'e1', owner_id: 'host-A', dataset: 'host_bookings', role: 'host', expires_at: future, metadata: {} },
    });
    const r = await exp.getExportDownload('tok', 'host-B');
    expect(r).toMatchObject({ success: false, statusCode: 403 });
    expect(state.audits.at(-1)).toMatchObject({ action: 'export.denied', error: 'not owner' });
  });

  it('returns 410 once the link has expired', async () => {
    queue('data_exports', {
      data: {
        id: 'e1',
        owner_id: 'h1',
        dataset: 'host_bookings',
        role: 'host',
        expires_at: '2020-01-01T00:00:00.000Z',
        metadata: {},
      },
    });
    const r = await exp.getExportDownload('tok', 'h1');
    expect(r).toMatchObject({ success: false, statusCode: 410 });
  });

  it('re-checks entitlement, so a revoked host cannot use an old link', async () => {
    queue('data_exports', {
      data: { id: 'e1', owner_id: 'h1', dataset: 'host_bookings', role: 'host', expires_at: future, metadata: {} },
    });
    queue('users', { data: { role: 'tenant' } });
    const r = await exp.getExportDownload('tok', 'h1');
    expect(r).toMatchObject({ success: false, statusCode: 403 });
  });

  it('streams a CSV with only the projected columns, paged in bounded batches', async () => {
    queue('data_exports', {
      data: { id: 'e1', owner_id: 'h1', dataset: 'host_bookings', role: 'host', expires_at: future, metadata: { row_count: 1 } },
    });
    queue('users', { data: { role: 'host' } });
    queue('bookings', {
      data: [
        {
          id: 'b1',
          property_id: 'p1',
          tenant_id: 'tenant-secret',
          check_in: '2026-02-01',
          check_out: '2026-02-03',
          status: 'Completed',
          total_price: '120',
          currency: 'USDC',
          created_at: '2026-01-20',
          properties: { owner_id: 'h1' },
        },
      ],
    });

    const r = await exp.getExportDownload('tok', 'h1');
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.contentType).toBe('text/csv; charset=utf-8');

    let body = '';
    for await (const chunk of r.data.stream) body += String(chunk);
    const [header, row] = body.trim().split('\n');
    expect(header).toBe(exp.EXPORT_PROJECTIONS.host_bookings.join(','));
    expect(row.split(',')).toHaveLength(exp.EXPORT_PROJECTIONS.host_bookings.length);
    expect(body).not.toContain('tenant-secret');

    const page = state.calls.find((c) => c.table === 'bookings' && c.ops.some(([m]) => m === 'limit'));
    expect(page?.ops).toContainEqual(['limit', [exp.EXPORT_PAGE_SIZE]]);
    expect(state.audits.at(-1)).toMatchObject({ action: 'export.downloaded', success: true });
  });
});
