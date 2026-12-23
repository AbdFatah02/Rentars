import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const openapi = JSON.parse(
  readFileSync(resolve(import.meta.dir, '../../openapi.json'), 'utf-8'),
) as {
  paths: Record<string, unknown>;
  components: {
    schemas: Record<string, { required?: string[]; properties?: Record<string, any> }>;
  };
};

const ApiErrorSchema = z.object({
  error: z.string().min(1),
  message: z.string().optional(),
  code: z.string().optional(),
});

const PaymentStatusSchema = z.object({
  id: z.string().min(1),
  booking_id: z.string().min(1),
  status: z.enum([
    'pending',
    'submitted',
    'confirmed',
    'paid',
    'failed',
    'timed_out',
    'refunded',
    'under_review',
  ]),
  amount: z.union([z.number(), z.string()]),
});

const AuthSuccessSchema = z.object({
  user: z.object({
    id: z.string().min(1),
    role: z.enum(['tenant', 'host', 'admin']),
  }),
  accessToken: z.string().min(1).optional(),
  token: z.string().min(1).optional(),
});

const BookingDetailSchema = z.object({
  id: z.string().min(1),
  property_id: z.string().min(1),
  tenant_id: z.string().min(1),
  status: z.string().min(1),
  check_in: z.string().min(1),
  check_out: z.string().min(1),
});

const AdvancedSearchResponseSchema = z.object({
  properties: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string().min(1),
      price_per_night: z.number(),
    }),
  ),
  total: z.number().int().nonnegative(),
});

function parseBoundary<T>(schema: z.ZodType<T>, payload: unknown) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    return {
      ok: false as const,
      issues: result.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
    };
  }
  return { ok: true as const, data: result.data };
}

describe('Frontend/Backend API contract alignment (#1226)', () => {
  it('verifies OpenAPI spec defines core search, booking, auth, payment, and error schemas', () => {
    const schemas = openapi.components.schemas;
    expect(schemas.AdvancedSearchResponse).toBeDefined();
    expect(schemas.BookingDetail).toBeDefined();
    expect(schemas.AuthSuccessResponse).toBeDefined();
    expect(schemas.PaymentStatus).toBeDefined();
    expect(schemas.Error).toBeDefined();

    expect(openapi.paths['/api/v1/properties/search/advanced']).toBeDefined();
    expect(openapi.paths['/api/bookings/{id}']).toBeDefined();
    expect(openapi.paths['/api/v1/auth/me']).toBeDefined();
    expect(openapi.paths['/api/v1/payments/{id}/status']).toBeDefined();
  });

  it('accepts valid boundary payloads and rejects malformed/drifted responses without crashing', () => {
    expect(
      parseBoundary(AdvancedSearchResponseSchema, {
        properties: [{ id: 'p1', title: 'Loft', price_per_night: 120 }],
        total: 1,
      }).ok,
    ).toBe(true);

    expect(
      parseBoundary(BookingDetailSchema, {
        id: 'b1',
        property_id: 'p1',
        tenant_id: 'u1',
        status: 'confirmed',
        check_in: '2026-05-01',
        check_out: '2026-05-04',
      }).ok,
    ).toBe(true);

    expect(
      parseBoundary(AuthSuccessSchema, {
        user: { id: 'u1', role: 'tenant' },
        accessToken: 'jwt-token',
      }).ok,
    ).toBe(true);

    expect(
      parseBoundary(PaymentStatusSchema, {
        id: 'pay-1',
        booking_id: 'b1',
        status: 'confirmed',
        amount: 360,
      }).ok,
    ).toBe(true);

    // Drift / malformed payloads must fail cleanly with actionable diff
    const badPayment = parseBoundary(PaymentStatusSchema, {
      id: 'pay-1',
      booking_id: 'b1',
      status: 'unknown_drifted_enum',
      amount: 360,
    });
    expect(badPayment.ok).toBe(false);
    if (!badPayment.ok) {
      expect(badPayment.issues[0]).toContain('status');
    }

    expect(parseBoundary(ApiErrorSchema, { error: 'Unauthorized', code: 'AUTH_REQUIRED' }).ok).toBe(
      true,
    );
    expect(parseBoundary(ApiErrorSchema, {}).ok).toBe(false);
  });
});
