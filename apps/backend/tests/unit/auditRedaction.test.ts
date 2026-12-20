import { describe, expect, it } from 'bun:test';
import { sanitizeAuditMeta } from '../../src/services/auditLogger.service.js';

describe('sanitizeAuditMeta', () => {
  it('redacts credentials, key material and raw payloads by key name', () => {
    const out = sanitizeAuditMeta({
      password: 'hunter2',
      refresh_token: 'abc',
      secretSeed: 'S...',
      rawProviderResponse: { body: 'provider says hi' },
      messageBody: 'private text',
      booking_id: 'b-1',
    });
    expect(out).toEqual({
      password: '[REDACTED]',
      refresh_token: '[REDACTED]',
      secretSeed: '[REDACTED]',
      rawProviderResponse: '[REDACTED]',
      messageBody: '[REDACTED]',
      booking_id: 'b-1',
    });
  });

  it('redacts sensitive keys nested inside arrays', () => {
    const out = sanitizeAuditMeta({
      attempts: [{ password: 'x', reason: 'late' }],
    });
    expect(out).toEqual({ attempts: [{ password: '[REDACTED]', reason: 'late' }] });
  });

  it('keeps arrays as arrays', () => {
    const out = sanitizeAuditMeta({ ids: ['a', 'b'] });
    expect(Array.isArray(out?.ids)).toBe(true);
    expect(out?.ids).toEqual(['a', 'b']);
  });

  it('truncates long strings', () => {
    const out = sanitizeAuditMeta({ reason: 'x'.repeat(300) });
    expect(String(out?.reason).endsWith('...[TRUNCATED]')).toBe(true);
  });

  it('returns undefined for missing metadata', () => {
    expect(sanitizeAuditMeta(undefined)).toBeUndefined();
  });
});

import { isSensitiveAuditKey, redactAuditMetadata } from '../../src/services/auditRedaction.js';

describe('audit redaction matches whole words (#1172)', () => {
  it('redacts secrets and personal data in camelCase and snake_case', () => {
    for (const key of ['passwordHash', 'accessToken', 'access_token', 'ipAddress', 'ip_address', 'fullName', 'apiKey', 'privateKey', 'creditCard', 'email', 'phone_number']) {
      expect(isSensitiveAuditKey(key)).toBe(true);
    }
  });

  it('keeps ordinary keys that merely contain a sensitive substring', () => {
    for (const key of ['author_id', 'authorName', 'description', 'shipping', 'tipAmount', 'keyboardLayout', 'booking_id', 'previous_status', 'reason', 'dispute_id']) {
      expect(isSensitiveAuditKey(key)).toBe(false);
    }
  });

  it('redacts sensitive keys at any depth while keeping the rest of the record', () => {
    const out = redactAuditMetadata({
      reason: 'chargeback investigation',
      contact: { email: 'a@example.com', city: 'Lagos' },
      history: [{ accessToken: 'abc', status: 'open' }],
      author_id: 'u-1',
    });
    expect(out).toEqual({
      reason: 'chargeback investigation',
      contact: { email: '[REDACTED]', city: 'Lagos' },
      history: [{ accessToken: '[REDACTED]', status: 'open' }],
      author_id: 'u-1',
    });
  });

  it('returns undefined for missing metadata', () => {
    expect(redactAuditMetadata(null)).toBeUndefined();
  });
});

import { buildAuditRow } from '../../src/services/auditLogger.service.js';

describe('buildAuditRow matches the audit_logs schema (#1172)', () => {
  const actor = '11111111-1111-4111-8111-111111111111';
  const target = '22222222-2222-4222-8222-222222222222';
  const correlation = '33333333-3333-4333-8333-333333333333';

  it('maps fields to the real columns and never stores a raw IP', () => {
    const row = buildAuditRow(
      {
        actorId: actor,
        actorRole: 'admin',
        action: 'admin.user_suspend',
        resourceType: 'user',
        resourceId: target,
        ip: '10.0.0.7',
        requestId: 'req-42',
        meta: { reason: 'chargeback', email: 'user@example.com' },
      },
      correlation,
    );
    expect(row.actor_id).toBe(actor);
    expect(row.target_type).toBe('user');
    expect(row.target_id).toBe(target);
    expect(row.correlation_id).toBe(correlation);
    expect(row.request_id).toBe('req-42');
    expect(row.actor_role).toBe('admin');
    expect(row.success).toBe(true);
    expect(row.metadata).toEqual({ reason: 'chargeback', email: '[REDACTED]' });
    expect(row).not.toHaveProperty('ip');
    expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.ip_hash).not.toContain('10.0.0.7');
  });

  it('keeps non-UUID targets out of uuid columns and in metadata', () => {
    const row = buildAuditRow(
      { actorId: actor, action: 'admin.permission_denied', resourceType: 'admin', resourceId: 'admin:users:suspend' },
      correlation,
    );
    expect(row.target_id).toBeNull();
    expect(row.metadata).toEqual({ resource_ref: 'admin:users:suspend' });
  });

  it('replaces a non-UUID correlation id with a fresh UUID', () => {
    const row = buildAuditRow({ actorId: actor, action: 'auth.login', resourceType: 'auth' }, 'not-a-uuid');
    expect(row.correlation_id).toMatch(/^[0-9a-f]{8}-/);
  });

  it('keeps only UUID ids in target_ids', () => {
    const row = buildAuditRow(
      { actorId: actor, action: 'property.bulk_moderate', resourceType: 'property', targetIds: [target, 'bad'] },
      correlation,
    );
    expect(row.target_ids).toEqual([target]);
  });
});
