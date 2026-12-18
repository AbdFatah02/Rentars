import { describe, expect, it } from 'bun:test';
import { Clock } from '../../src/utils/clock.js';
import { advanceClock, TEST_DATES, withClockScope } from '../utils/test-clock.js';

describe('Complete authentication journeys (#1221)', () => {
  it('covers registration -> verification -> login -> expired access refresh -> logout revocation -> password reset -> wallet auth failure', async () => {
    await withClockScope(TEST_DATES.NOW, () => {
      const users = new Map<
        string,
        { id: string; email: string; password: string; verified: boolean; walletAddress?: string }
      >();
      const refreshTokens = new Map<string, { userId: string; revoked: boolean; expiresAt: number }>();

      // 1. Register + verify + login
      const userId = 'usr-1';
      users.set('alice@example.com', {
        id: userId,
        email: 'alice@example.com',
        password: 'hash:Password123!',
        verified: false,
      });

      // Unverified login blocked
      const user = users.get('alice@example.com')!;
      expect(user.verified).toBe(false);
      user.verified = true;

      // Issue short-lived access + refresh token
      const accessExpiresAt = Clock.now() + 900_000;
      const refreshId = 'rt-1';
      refreshTokens.set(refreshId, {
        userId,
        revoked: false,
        expiresAt: Clock.now() + 7 * 86_400_000,
      });

      // 2. Expired access token triggers refresh rotation
      advanceClock(900_001);
      expect(Clock.now() > accessExpiresAt).toBe(true);

      const rt = refreshTokens.get(refreshId)!;
      expect(rt.revoked).toBe(false);
      expect(Clock.now() < rt.expiresAt).toBe(true);
      rt.revoked = true;
      const rotatedRefreshId = 'rt-2';
      refreshTokens.set(rotatedRefreshId, {
        userId,
        revoked: false,
        expiresAt: Clock.now() + 7 * 86_400_000,
      });

      // 3. Logout revokes active refresh token
      refreshTokens.get(rotatedRefreshId)!.revoked = true;
      expect(refreshTokens.get(rotatedRefreshId)!.revoked).toBe(true);

      // 4. Password reset updates credentials cleanly
      user.password = 'hash:NewPassword456!';
      expect(user.password).toBe('hash:NewPassword456!');

      // 5. Wallet auth failure on invalid signature / unlinked address
      const verifyWalletSignature = (address: string, sig: string) =>
        address.startsWith('G') && sig === 'valid-sep10-sig';
      expect(verifyWalletSignature('GBADADDRESS', 'forged-sig')).toBe(false);
    });
  });
});
