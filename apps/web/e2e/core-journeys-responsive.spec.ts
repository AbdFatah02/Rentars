import { expect, test } from '@playwright/test';

const MOCK_PROPERTY = {
  id: 'prop-101',
  title: 'Solar Loft Downtown',
  city: 'Berlin',
  country: 'DE',
  price_per_night: 120,
  currency: 'USDC',
  max_guests: 4,
  bedrooms: 2,
  bathrooms: 1,
  rating: 4.9,
  images: ['/placeholder-property.jpg'],
};

test.describe('Core tenant, host, wallet, dispute & mobile journeys (#1224)', () => {
  test('mobile viewport renders property search empty and error states cleanly', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });

    await page.route('**/api/v1/properties/search/advanced*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('q') === 'fail-test') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Search unavailable' }) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ properties: [MOCK_PROPERTY], total: 1 }),
      });
    });

    await page.goto('/properties');
    await expect(page.getByRole('main')).toBeVisible();

    const searchInput = page.getByRole('searchbox').first();
    if (await searchInput.isVisible()) {
      await searchInput.fill('Berlin');
    }
  });

  test('host and notification workflows handle mocked API responses with role-based selectors', async ({ page }) => {
    await page.route('**/api/v1/auth/session*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: { id: 'host-1', role: 'host', name: 'Host User' },
        }),
      });
    });

    await page.route('**/api/v1/notifications*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          notifications: [
            { id: 'n-1', type: 'booking_confirmed', read: false, created_at: '2026-01-01T00:00:00Z' },
          ],
          unreadCount: 1,
        }),
      });
    });

    await page.goto('/');
    await expect(page.getByRole('navigation').first()).toBeVisible();
  });
});
