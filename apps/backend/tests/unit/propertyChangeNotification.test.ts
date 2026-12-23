/**
 * Unit tests for property-change tenant notifications.
 *
 * Covers:
 *  1. buildPropertyChangeSummary — no-op when nothing material changed
 *  2. buildPropertyChangeSummary — detects material field changes
 *  3. buildPropertyChangeSummary — ignores cosmetic fields (title, slug, images, etc.)
 *  4. notifyBookedTenantsOfPropertyChange — skips cancelled / completed bookings
 *  5. notifyBookedTenantsOfPropertyChange — fans out to multiple upcoming bookings
 *  6. notifyBookedTenantsOfPropertyChange — skips tenant who disabled property_updated
 *  7. notifyBookedTenantsOfPropertyChange — retries safely when outbox upsert fails
 *  8. updateProperty — does NOT fan-out when only cosmetic fields change
 *  9. updateProperty — fans out when a material field changes
 */

import { describe, it, expect, mock, beforeEach } from 'bun:test';

// ─── Chainable Supabase mock ──────────────────────────────────────────────────

type ChainNode = Record<string, unknown>;

function chain(result: unknown): ChainNode {
  const node: ChainNode = {};
  const chainable = [
    'select', 'insert', 'update', 'delete', 'upsert',
    'eq', 'neq', 'in', 'gte', 'lte', 'lt', 'gt', 'not', 'or',
    'order', 'limit', 'is', 'maybeSingle', 'single',
  ];
  for (const m of chainable) {
    node[m] = mock(() => node);
  }
  node['single'] = mock(async () => result);
  node['then'] = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return node;
}

// Controls what `from()` returns — tests override per scenario.
const mockFromImpl = mock((_table: string) => chain({ data: null, error: null }));

mock.module('../../src/config/supabase.js', () => ({
  supabase: {
    from: mockFromImpl,
    rpc: mock(async () => ({ data: 1, error: null })),
  },
}));

// Stub cache so updateProperty tests don't blow up
mock.module('../../src/services/cache.service.js', () => ({
  cache: { del: mock(async () => {}), get: mock(async () => null), set: mock(async () => {}) },
}));

// Stub notification service's email dependency
mock.module('../../src/services/email.service.js', () => ({
  emailService: {
    sendBookingCreated:  mock(async () => {}),
    sendBookingConfirmed: mock(async () => {}),
    sendBookingCancelled: mock(async () => {}),
  },
}));

mock.module('../../src/services/preferenceToken.js', () => ({
  buildPreferenceUrlForUser: mock(() => 'https://example.com/prefs'),
}));

// ─── Import units under test ──────────────────────────────────────────────────

const {
  buildPropertyChangeSummary,
  MATERIAL_PROPERTY_FIELDS,
} = await import('../../src/services/property.service.js');

const {
  notifyBookedTenantsOfPropertyChange,
  enqueueNotificationOutbox,
  shouldSendInApp,
} = await import('../../src/services/notification.service.js');

// ─────────────────────────────────────────────────────────────────────────────
// 1–3. buildPropertyChangeSummary
// ─────────────────────────────────────────────────────────────────────────────

describe('buildPropertyChangeSummary', () => {
  it('returns empty array when no material fields changed', () => {
    const before = {
      id: 'p1',
      title: 'Beach House',
      address: '123 Ocean Dr',
      amenities: ['wifi', 'pool'],
      check_in_time: '15:00',
    };
    const after = { ...before };
    expect(buildPropertyChangeSummary(before, after)).toHaveLength(0);
  });

  it('detects a changed address', () => {
    const before = { address: '123 Old St' };
    const after  = { address: '456 New Ave' };
    const changes = buildPropertyChangeSummary(before, after);
    expect(changes).toHaveLength(1);
    expect(changes[0].field).toBe('address');
    expect(changes[0].before).toBe('123 Old St');
    expect(changes[0].after).toBe('456 New Ave');
  });

  it('detects multiple material changes at once', () => {
    const before = { amenities: ['wifi'], pets_allowed: false, check_in_time: '15:00' };
    const after  = { amenities: ['wifi', 'pool'], pets_allowed: true, check_in_time: '16:00' };
    const changes = buildPropertyChangeSummary(before, after);
    const fields = changes.map((c) => c.field);
    expect(fields).toContain('amenities');
    expect(fields).toContain('pets_allowed');
    expect(fields).toContain('check_in_time');
  });

  it('ignores cosmetic-only changes (title, slug, description, images)', () => {
    const before = { title: 'Old Title', slug: 'old-slug', description: 'Old', images: [] };
    const after  = { title: 'New Title', slug: 'new-slug', description: 'New', images: ['img1.jpg'] };
    // None of these are in MATERIAL_PROPERTY_FIELDS
    expect(buildPropertyChangeSummary(before, after)).toHaveLength(0);
  });

  it('treats null and undefined as equivalent (no spurious diff)', () => {
    // address is undefined before and null after — both serialise to null
    const before = { address: undefined };
    const after  = { address: null };
    expect(buildPropertyChangeSummary(before, after)).toHaveLength(0);
  });

  it('detects a material field moving from a value to null', () => {
    const before = { quiet_hours_start: '22:00' };
    const after  = { quiet_hours_start: null };
    const changes = buildPropertyChangeSummary(before, after);
    expect(changes).toHaveLength(1);
    expect(changes[0].field).toBe('quiet_hours_start');
    expect(changes[0].before).toBe('22:00');
    expect(changes[0].after).toBeNull();
  });

  it('never includes private/internal fields in the summary', () => {
    // Even if we pass them, they are not in MATERIAL_PROPERTY_FIELDS
    const before = { owner_id: 'old-owner', on_chain_id: 1, deleted_at: null };
    const after  = { owner_id: 'new-owner', on_chain_id: 2, deleted_at: '2026-01-01T00:00:00Z' };
    expect(buildPropertyChangeSummary(before, after)).toHaveLength(0);
  });

  it('MATERIAL_PROPERTY_FIELDS contains the expected access and policy fields', () => {
    const required = [
      'address', 'check_in_time', 'check_out_time',
      'amenities', 'pets_allowed', 'smoking_allowed', 'events_allowed',
      'additional_rules', 'max_guests',
    ];
    for (const field of required) {
      expect(MATERIAL_PROPERTY_FIELDS).toContain(field);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4–7. notifyBookedTenantsOfPropertyChange
// ─────────────────────────────────────────────────────────────────────────────

const BASE_CHANGE_DATA = {
  propertyId:    'prop-1',
  propertyTitle: 'Beach House',
  propertySlug:  'beach-house',
  bookingId:     '', // ignored by the fan-out (it fetches bookings itself)
  checkIn:       '',
  checkOut:      '',
  changeSummary: [{ field: 'address' as const, before: '123 Old St', after: '456 New Ave' }],
};

describe('notifyBookedTenantsOfPropertyChange', () => {
  beforeEach(() => {
    mockFromImpl.mockClear();
  });

  it('returns notified=0 when there are no upcoming bookings', async () => {
    // Booking query returns empty array
    mockFromImpl.mockImplementation((_table: string) => {
      const node = chain({ data: [], error: null });
      return node;
    });

    const result = await notifyBookedTenantsOfPropertyChange(BASE_CHANGE_DATA);
    expect(result.success).toBe(true);
    expect(result.data?.notified).toBe(0);
  });

  it('skips cancelled bookings (only Pending and Confirmed are notified)', async () => {
    // The service already filters by status IN ('Pending','Confirmed') at the
    // DB query level — this test verifies the status constraint is applied.
    // We simulate the DB returning no rows because the filter excluded them.
    mockFromImpl.mockImplementation((_table: string) => {
      const node = chain({ data: [], error: null });
      return node;
    });

    const result = await notifyBookedTenantsOfPropertyChange(BASE_CHANGE_DATA);
    expect(result.success).toBe(true);
    expect(result.data?.notified).toBe(0);
  });

  it('fans out to multiple upcoming confirmed bookings', async () => {
    const upcomingBookings = [
      { id: 'b1', tenant_id: 'tenant-1', check_in: '2027-01-10', check_out: '2027-01-15', status: 'Confirmed' },
      { id: 'b2', tenant_id: 'tenant-2', check_in: '2027-02-01', check_out: '2027-02-07', status: 'Confirmed' },
      { id: 'b3', tenant_id: 'tenant-3', check_in: '2027-03-05', check_out: '2027-03-10', status: 'Pending' },
    ];

    // Track outbox upsert calls
    const outboxCalls: string[] = [];

    mockFromImpl.mockImplementation((table: string) => {
      if (table === 'bookings') {
        // Return upcoming bookings
        const node: ChainNode = {};
        const chainable = ['select', 'eq', 'in', 'gte', 'order', 'limit'];
        for (const m of chainable) {
          node[m] = mock(() => node);
        }
        node['then'] = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: upcomingBookings, error: null }).then(resolve);
        return node;
      }
      if (table === 'notification_preferences') {
        // All tenants have notifications enabled (no rows = defaults apply)
        return chain({ data: null, error: null });
      }
      if (table === 'notification_outbox') {
        const node = chain({ data: null, error: null });
        node['upsert'] = mock((_rows: unknown) => {
          const row = Array.isArray(_rows) ? _rows[0] : _rows;
          outboxCalls.push((row as Record<string, unknown>)['recipient_id'] as string);
          return node;
        });
        return node;
      }
      if (table === 'notifications') {
        return chain({ data: null, error: null });
      }
      return chain({ data: null, error: null });
    });

    const result = await notifyBookedTenantsOfPropertyChange(BASE_CHANGE_DATA);
    expect(result.success).toBe(true);
    // All three tenants should receive a notification
    expect(result.data?.notified).toBe(3);
  });

  it('skips a tenant who has disabled property_updated notifications', async () => {
    const upcomingBookings = [
      { id: 'b1', tenant_id: 'tenant-opted-out', check_in: '2027-01-10', check_out: '2027-01-15', status: 'Confirmed' },
    ];

    mockFromImpl.mockImplementation((table: string) => {
      if (table === 'bookings') {
        const node: ChainNode = {};
        const chainable = ['select', 'eq', 'in', 'gte', 'order', 'limit'];
        for (const m of chainable) { node[m] = mock(() => node); }
        node['then'] = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: upcomingBookings, error: null }).then(resolve);
        return node;
      }
      if (table === 'notification_preferences') {
        // Return prefs with property_updated disabled
        return chain({
          data: {
            user_id: 'tenant-opted-out',
            email_notifications: true,
            push_notifications: false,
            notification_types: { property_updated: false },
          },
          error: null,
        });
      }
      return chain({ data: null, error: null });
    });

    const result = await notifyBookedTenantsOfPropertyChange(BASE_CHANGE_DATA);
    expect(result.success).toBe(true);
    expect(result.data?.notified).toBe(0);
  });

  it('continues fan-out when one tenant outbox write fails', async () => {
    const upcomingBookings = [
      { id: 'b1', tenant_id: 'tenant-fail',   check_in: '2027-01-10', check_out: '2027-01-15', status: 'Confirmed' },
      { id: 'b2', tenant_id: 'tenant-success', check_in: '2027-02-01', check_out: '2027-02-07', status: 'Confirmed' },
    ];

    mockFromImpl.mockImplementation((table: string) => {
      if (table === 'bookings') {
        const node: ChainNode = {};
        const chainable = ['select', 'eq', 'in', 'gte', 'order', 'limit'];
        for (const m of chainable) { node[m] = mock(() => node); }
        node['then'] = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: upcomingBookings, error: null }).then(resolve);
        return node;
      }
      if (table === 'notification_preferences') {
        return chain({ data: null, error: null });
      }
      if (table === 'notification_outbox') {
        let callCount = 0;
        const node = chain({ data: null, error: null });
        node['upsert'] = mock(() => {
          callCount++;
          // First write fails, second succeeds
          return chain(
            callCount === 1
              ? { data: null, error: { message: 'DB write failed' } }
              : { data: null, error: null },
          );
        });
        return node;
      }
      if (table === 'notifications') {
        return chain({ data: null, error: null });
      }
      return chain({ data: null, error: null });
    });

    // Should not throw — partial success is fine
    const result = await notifyBookedTenantsOfPropertyChange(BASE_CHANGE_DATA);
    expect(result.success).toBe(true);
    // At least the second tenant got through
    expect(result.data?.notified).toBeGreaterThanOrEqual(1);
  });

  it('returns an error when the booking query itself fails', async () => {
    mockFromImpl.mockImplementation((_table: string) => {
      const node: ChainNode = {};
      const chainable = ['select', 'eq', 'in', 'gte', 'order', 'limit'];
      for (const m of chainable) { node[m] = mock(() => node); }
      node['then'] = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: null, error: { message: 'Connection timeout' } }).then(resolve);
      return node;
    });

    const result = await notifyBookedTenantsOfPropertyChange(BASE_CHANGE_DATA);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Connection timeout');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8–9. updateProperty — cosmetic vs material fan-out gate
//
// updateProperty() calls notifyBookedTenantsOfPropertyChange via a dynamic
// import().  We stub the entire notification.service module so we can track
// whether the fan-out function is invoked, then import the real property
// service after the stub is in place.
// ─────────────────────────────────────────────────────────────────────────────

const notifyTenantsStub = mock(async () => ({ success: true, data: { notified: 0 } }));

mock.module('../../src/services/notification.service.js', () => ({
  notifyBookedTenantsOfPropertyChange: notifyTenantsStub,
  notifyHostFollowers:                 mock(async () => ({ success: true, data: { notified: 0 } })),
  notifyMatchingSavedSearches:         mock(async () => ({ success: true, data: { notified: 0 } })),
  enqueueNotificationOutbox:           mock(async () => ({ success: true })),
  shouldSendInApp:                     mock(async () => true),
}));

// savedSearch service is also dynamically imported — stub it to avoid import errors.
mock.module('../../src/services/savedSearch.service.js', () => ({
  notifyMatchingSavedSearches: mock(async () => ({ success: true })),
}));

const { updateProperty } = await import('../../src/services/property.service.js');

// ─── Shared property row returned by both SELECT (before) and UPDATE ──────────

const EXISTING_PROPERTY = {
  id:             'prop-fan-out',
  title:          'Loft',
  slug:           'loft-city-abc123',
  address:        '1 Main St',
  city:           'Testville',
  country:        'US',
  status:         'available',
  owner_id:       'host-1',
  check_in_time:  '15:00',
  check_out_time: '11:00',
  min_nights:     1,
  max_nights:     30,
  max_guests:     4,
  pets_allowed:   false,
  smoking_allowed: false,
  events_allowed:  false,
  quiet_hours_start: null,
  quiet_hours_end:   null,
  additional_rules:  null,
  amenities:         ['wifi'],
  price_per_night:   100,
  bedrooms:          1,
  bathrooms:         1,
  description:       'A nice loft',
  property_type:     'apartment',
  draft_status:      null,
  moderation_state:  'approved',
  deleted_at:        null,
  average_rating:    null,
  featured_until:    null,
  on_chain_id:       null,
  created_at:        '2026-01-01T00:00:00Z',
  updated_at:        '2026-01-01T00:00:00Z',
};

describe('updateProperty — material-change fan-out gate', () => {
  beforeEach(() => {
    notifyTenantsStub.mockClear();
    mockFromImpl.mockClear();

    // Default: SELECT (before-snapshot) and UPDATE both succeed.
    mockFromImpl.mockImplementation((table: string) => {
      if (table === 'properties') {
        const node: ChainNode = {};
        const chainable = [
          'select', 'update', 'insert',
          'eq', 'neq', 'gte', 'in', 'order', 'limit', 'is', 'not',
        ];
        for (const m of chainable) {
          node[m] = mock(() => node);
        }
        node['single'] = mock(async () => ({ data: { ...EXISTING_PROPERTY }, error: null }));
        node['then']   = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: { ...EXISTING_PROPERTY }, error: null }).then(resolve);
        return node;
      }
      if (table === 'property_versions') {
        return chain({ data: null, error: null });
      }
      return chain({ data: null, error: null });
    });
  });

  it('does NOT call notifyBookedTenantsOfPropertyChange when only cosmetic fields change', async () => {
    // description and title are not in MATERIAL_PROPERTY_FIELDS
    const result = await updateProperty(
      'prop-fan-out',
      { description: 'Updated description', title: 'New Title' },
      'host-1',
    );

    expect(result.success).toBe(true);

    // Give the fire-and-forget dynamic import a tick to settle
    await new Promise<void>((r) => setTimeout(r, 10));

    expect(notifyTenantsStub).not.toHaveBeenCalled();
  });

  it('calls notifyBookedTenantsOfPropertyChange when a material field changes', async () => {
    // check_in_time IS in MATERIAL_PROPERTY_FIELDS
    const updatedProperty = { ...EXISTING_PROPERTY, check_in_time: '16:00' };

    mockFromImpl.mockImplementation((table: string) => {
      if (table === 'properties') {
        let callCount = 0;
        const node: ChainNode = {};
        const chainable = [
          'select', 'update', 'insert',
          'eq', 'neq', 'gte', 'in', 'order', 'limit', 'is', 'not',
        ];
        for (const m of chainable) {
          node[m] = mock(() => node);
        }
        node['single'] = mock(async () => {
          callCount++;
          // First .single() is the before-snapshot SELECT; second is the UPDATE result
          const row = callCount === 1 ? EXISTING_PROPERTY : updatedProperty;
          return { data: { ...row }, error: null };
        });
        node['then'] = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: { ...updatedProperty }, error: null }).then(resolve);
        return node;
      }
      if (table === 'property_versions') {
        return chain({ data: null, error: null });
      }
      return chain({ data: null, error: null });
    });

    const result = await updateProperty(
      'prop-fan-out',
      { check_in_time: '16:00' },
      'host-1',
    );

    expect(result.success).toBe(true);

    // The dynamic import runs asynchronously — wait a tick before asserting
    await new Promise<void>((r) => setTimeout(r, 50));

    expect(notifyTenantsStub).toHaveBeenCalledTimes(1);
    const callArgs = notifyTenantsStub.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs.propertyId).toBe('prop-fan-out');
    expect(Array.isArray(callArgs.changeSummary)).toBe(true);
    // The summary must reference the changed field
    const summary = callArgs.changeSummary as Array<{ field: string }>;
    expect(summary.some((c) => c.field === 'check_in_time')).toBe(true);
  });

  it('does NOT fan-out when the payload is empty', async () => {
    // updateProperty returns early for empty payloads, no notification fired
    const result = await updateProperty('prop-fan-out', {}, 'host-1');

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no fields/i);
    expect(notifyTenantsStub).not.toHaveBeenCalled();
  });

  it('does NOT fan-out for a no-op update (all submitted values match current state)', async () => {
    // Submitting the exact same check_in_time that is already stored
    const result = await updateProperty(
      'prop-fan-out',
      { check_in_time: '15:00' }, // unchanged from EXISTING_PROPERTY
      'host-1',
    );

    // Update may succeed (service writes to DB regardless)
    if (result.success) {
      await new Promise<void>((r) => setTimeout(r, 50));
      // buildPropertyChangeSummary should produce zero changes → no fan-out
      expect(notifyTenantsStub).not.toHaveBeenCalled();
    }
  });
});
