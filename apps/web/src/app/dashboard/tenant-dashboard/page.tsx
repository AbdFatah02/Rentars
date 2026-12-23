'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useDashboard, type BookingStatus, type BookingSort, type BookingOrder } from '@/hooks/useDashboard';
import BookingHistory from '@/components/dashboard/BookingHistory';
import { getBookingActions, type BookingActionContext } from '@/lib/bookingActionMatrix';
import Analytics from '@/components/dashboard/Analytics';
import NotificationSystem from '@/components/dashboard/NotificationSystem';
import { useRealtimeReconnect } from '@/hooks/useRealtimeReconnect';
import { useAccountChange } from '@/hooks/useAccountChange';
import { BookingListSkeleton, EmptyState, ErrorState, SkeletonRegion } from '@/components/ui';
import WalletTransaction from './components/WalletTransaction';
import BookingPreferences from './components/BookingPreferences';
import ExportBookingsButton from './components/ExportBookingsButton';

export default function TenantDashboard() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const statusFilter = (searchParams.get('status') as BookingStatus) ?? null;
  const sort = (searchParams.get('sort') as BookingSort) ?? 'created';
  const order = (searchParams.get('order') as BookingOrder) ?? 'desc';

  const { bookings, isLoading, error, refetch } = useDashboard(20, statusFilter, sort, order);

  // Reconcile against authoritative server state after a realtime reconnect
  // (missed events / duplicates are resolved by the refetch, not replayed).
  // Realtime failures never block this page: the refetch is best-effort and
  // normal API-driven usage continues regardless of channel health.
  useRealtimeReconnect(() => {
    void refetch();
  });

  // Clear stale account-scoped state when the signed-in account changes.
  useAccountChange(() => {
    void refetch();
  });

  const hasActiveFilters = statusFilter !== null;
  const hasBookings = bookings.length > 0;

  function updateParam(key: string, value: string | null) {
    const params = new URLSearchParams(searchParams.toString());
    if (value) {
      params.set(key, value);
    } else {
      params.delete(key);
    }
    router.replace(`?${params.toString()}`);
  }

  const mockTransactions = [
    {
      id: '1',
      type: 'sent' as const,
      amount: 600,
      date: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      description: 'Booking payment - Downtown Apartment',
    },
    {
      id: '2',
      type: 'received' as const,
      amount: 100,
      date: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
      description: 'Refund - Cancelled booking',
    },
  ];

  const formattedBookings = bookings.map((booking) => {
    const status = booking.status.toLowerCase() as
      | 'pending'
      | 'confirmed'
      | 'completed'
      | 'cancelled'
      | 'escrow_reconcile_failed';
    const escrowStatus =
      status === 'escrow_reconcile_failed' ? 'manual_review' : booking.escrow_status;

    // Action availability comes from the shared matrix so every surface
    // (cards, detail pages, action components) agrees for the same state.
    // Authorization stays in the backend; this is presentation only.
    const actionContext: BookingActionContext = {
      role: 'tenant',
      status,
      escrowStatus,
    };

    return {
      id: booking.id,
      propertyTitle: 'Property Name',
      location: 'City, State',
      checkIn: new Date(booking.check_in),
      checkOut: new Date(booking.check_out),
      totalPrice: booking.total_price,
      status,
      escrowStatus,
      actions: getBookingActions(actionContext),
    };
  });

  return (
    <main className="min-h-screen bg-gray-50 py-8">
      <div className="max-w-7xl mx-auto px-4 space-y-8">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold text-gray-900">Tenant Dashboard</h1>
            <p className="text-gray-600 mt-1">Manage your bookings and transactions</p>
          </div>
          <div className="flex items-center gap-3">
            <ExportBookingsButton bookings={formattedBookings} />
            <NotificationSystem onReconnect={() => void refetch()} />
          </div>
        </div>

        {/* Error State — "the request failed", not "you have no bookings".
            Announced via role="alert"; the retry button cannot double-fire
            (ErrorState's ref guard + useDashboard's in-flight guard), and the
            URL-backed filters/sort are untouched by a retry. */}
        {error && (
          <ErrorState
            message={`We couldn't load your bookings: ${error}`}
            onRetry={refetch}
            retryLabel="Try again"
          />
        )}

        {/* Loading State — fixed-dimension booking-card skeleton, announced
            politely; swapping to content afterwards doesn't shift the page
            (the heading stays in place either way). */}
        {isLoading && (
          <SkeletonRegion label="Loading your bookings">
            <BookingListSkeleton count={3} />
          </SkeletonRegion>
        )}

        {/* Content */}
        {!isLoading && !error && (
          <>
            {/* Booking History with filters */}
            <div>
              <h2 className="text-2xl font-bold text-gray-900 mb-4">Your Bookings</h2>
              {/* Empty State — a confirmed successful response with zero rows.
                  Distinguished from the error state above; active filters are
                  preserved and surfaced so users can widen their search. */}
              {!hasBookings ? (
                <EmptyState
                  title={hasActiveFilters ? 'No bookings match your filters' : 'No bookings yet'}
                  description={
                    hasActiveFilters
                      ? 'Try clearing the status filter to see all of your bookings.'
                      : 'Once you book a stay, it will appear here.'
                  }
                  action={
                    hasActiveFilters
                      ? { label: 'Clear filters', onClick: () => updateParam('status', null) }
                      : undefined
                  }
                />
              ) : (
                <BookingHistory
                  bookings={formattedBookings}
                  statusFilter={statusFilter}
                  sort={sort}
                  order={order}
                  onStatusChange={(s) => updateParam('status', s)}
                  onSortChange={(s) => updateParam('sort', s)}
                  onOrderChange={(o) => updateParam('order', o)}
                />
              )}
            </div>

            {/* Analytics and Transactions */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <Analytics />
              <WalletTransaction transactions={mockTransactions} />
            </div>

            {/* Booking Preferences */}
            <BookingPreferences bookings={formattedBookings} />
          </>
        )}
      </div>
    </main>
  );
}
