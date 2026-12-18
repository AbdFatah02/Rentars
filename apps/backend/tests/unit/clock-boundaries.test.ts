import { afterEach, describe, expect, it } from 'bun:test';
import { Clock } from '../../src/utils/clock.js';
import { advanceClock, TEST_DATES, withClockScope } from '../utils/test-clock.js';

describe('Deterministic test clock boundaries (#1223)', () => {
  afterEach(() => {
    Clock.reset();
  });

  it('tests token expiry, reminder timing, booking window, promotion expiry, and retention cutoffs without sleeping', async () => {
    await withClockScope(TEST_DATES.NOW, () => {
      const issuedAt = Clock.now();
      const tokenTtlMs = 15 * 60 * 1000;
      const tokenExpiresAt = issuedAt + tokenTtlMs;

      const isTokenValid = () => Clock.now() < tokenExpiresAt;
      const isReminderDue = (checkInMs: number) => checkInMs - Clock.now() <= 24 * 3600 * 1000;
      const isPromoActive = (promoEndMs: number) => Clock.now() <= promoEndMs;
      const isPastRetention = (createdAtMs: number, days: number) =>
        Clock.now() - createdAtMs >= days * 86_400_000;

      // Just before expiry
      advanceClock(tokenTtlMs - 1);
      expect(isTokenValid()).toBe(true);

      // Exactly at expiry
      advanceClock(1);
      expect(isTokenValid()).toBe(false);

      // Booking reminder window (24h before check-in)
      const checkIn = Clock.now() + 24 * 3600 * 1000 + 1;
      expect(isReminderDue(checkIn)).toBe(false);
      advanceClock(1);
      expect(isReminderDue(checkIn)).toBe(true);

      // Promotion expiration & retention cutoff
      const promoEnd = Clock.now() + 3600_000;
      expect(isPromoActive(promoEnd)).toBe(true);
      advanceClock(3600_001);
      expect(isPromoActive(promoEnd)).toBe(false);

      const oldLog = Clock.now() - 90 * 86_400_000;
      expect(isPastRetention(oldLog, 90)).toBe(true);
      expect(isPastRetention(oldLog, 91)).toBe(false);
    });

    // Scope guarantees real time is restored
    expect(Clock.isFixed()).toBe(false);
  });

  it('resets clock even when scoped callback throws', async () => {
    await expect(
      withClockScope(TEST_DATES.NOW, () => {
        expect(Clock.isFixed()).toBe(true);
        throw new Error('simulated test failure');
      }),
    ).rejects.toThrow('simulated test failure');

    expect(Clock.isFixed()).toBe(false);
  });
});
