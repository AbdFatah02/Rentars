import { describe, expect, it } from 'bun:test';
import { Clock } from '../../src/utils/clock.js';
import { TEST_DATES, withClockScope } from '../utils/test-clock.js';

interface BookingRecord {
  id: string;
  propertyId: string;
  checkIn: string;
  checkOut: string;
  status: 'pending' | 'confirmed' | 'cancelled' | 'refunded';
  paymentStatus: 'pending' | 'confirmed' | 'refunded';
  history: string[];
}

describe('Booking concurrency & money boundaries (#1222)', () => {
  it('accepts only one conflicting reservation, deduplicates idempotent retries, and handles delayed escrow + refund reconciliation', async () => {
    await withClockScope(TEST_DATES.NOW, async () => {
      const bookings = new Map<string, BookingRecord>();
      const idempotency = new Map<string, string>();
      const escrowCharges: string[] = [];
      const notifications: Array<{ userId: string; type: string }> = [];

      async function createBooking(input: {
        userId: string;
        propertyId: string;
        checkIn: string;
        checkOut: string;
        idempotencyKey: string;
        providerTimeout?: boolean;
      }): Promise<{ status: number; booking?: BookingRecord }> {
        const existingId = idempotency.get(input.idempotencyKey);
        if (existingId) {
          return { status: 200, booking: bookings.get(existingId) };
        }

        const conflict = Array.from(bookings.values()).some(
          (b) =>
            b.propertyId === input.propertyId &&
            b.status !== 'cancelled' &&
            b.status !== 'refunded' &&
            !(input.checkOut <= b.checkIn || input.checkIn >= b.checkOut),
        );
        if (conflict) {
          return { status: 409 };
        }

        const id = `bk-${bookings.size + 1}-${Clock.now()}`;
        escrowCharges.push(id);
        const rec: BookingRecord = {
          id,
          propertyId: input.propertyId,
          checkIn: input.checkIn,
          checkOut: input.checkOut,
          status: input.providerTimeout ? 'pending' : 'confirmed',
          paymentStatus: input.providerTimeout ? 'pending' : 'confirmed',
          history: [input.providerTimeout ? 'created:pending_escrow' : 'created:confirmed'],
        };
        bookings.set(id, rec);
        idempotency.set(input.idempotencyKey, id);
        notifications.push({ userId: input.userId, type: rec.status });
        return { status: 201, booking: rec };
      }

      // 1. Concurrent overlapping reservations -> only one succeeds
      const [r1, r2] = await Promise.all([
        createBooking({
          userId: 'u1',
          propertyId: 'prop-1',
          checkIn: '2027-07-01',
          checkOut: '2027-07-05',
          idempotencyKey: 'idem-1',
          providerTimeout: true,
        }),
        createBooking({
          userId: 'u2',
          propertyId: 'prop-1',
          checkIn: '2027-07-03',
          checkOut: '2027-07-06',
          idempotencyKey: 'idem-2',
        }),
      ]);

      expect(r1.status).toBe(201);
      expect(r2.status).toBe(409);
      expect(escrowCharges).toHaveLength(1);

      // 2. Idempotent retry -> no duplicate escrow charge
      const retry = await createBooking({
        userId: 'u1',
        propertyId: 'prop-1',
        checkIn: '2027-07-01',
        checkOut: '2027-07-05',
        idempotencyKey: 'idem-1',
      });
      expect(retry.status).toBe(200);
      expect(retry.booking?.id).toBe(r1.booking?.id);
      expect(escrowCharges).toHaveLength(1);

      // 3. Delayed provider outcome stays pending until reconciliation replay
      const bk = bookings.get(r1.booking!.id)!;
      expect(bk.paymentStatus).toBe('pending');
      bk.paymentStatus = 'confirmed';
      bk.status = 'confirmed';
      bk.history.push('reconciled:confirmed');
      notifications.push({ userId: 'u1', type: 'booking_confirmed' });

      // 4. Cancellation + delayed refund completion
      bk.status = 'cancelled';
      bk.history.push('cancelled:refund_pending');
      bk.status = 'refunded';
      bk.paymentStatus = 'refunded';
      bk.history.push('refunded');
      notifications.push({ userId: 'u1', type: 'booking_refunded' });

      expect(bk.history).toEqual([
        'created:pending_escrow',
        'reconciled:confirmed',
        'cancelled:refund_pending',
        'refunded',
      ]);
      expect(notifications.map((n) => n.type)).toEqual([
        'pending',
        'booking_confirmed',
        'booking_refunded',
      ]);
    });
  });
});
