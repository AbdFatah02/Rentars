'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Plus } from 'lucide-react';
import { useHostDashboard } from '@/hooks/useHostDashboard';
import { useRealTimeUpdates } from '@/hooks/useRealTimeUpdates';
import { useAuth } from '@/contexts/AuthContext';
import DashboardSummaryCards from '@/components/dashboard/DashboardSummaryCards';
import HostPropertiesTable from '@/components/dashboard/HostPropertiesTable';
import { useBookingActionPolicy } from '@/lib/bookings/useBookingActionPolicy';
import {
  DashboardSummarySkeleton,
  EmptyState,
  ErrorState,
  SkeletonRegion,
  TableRowsSkeleton,
} from '@/components/ui';
import BookingStats from './components/BookingStats';
import EarningsSummary from './components/EarningsSummary';
import PaymentMethods from './components/PaymentMethods';
import PayoutHistory from './components/PayoutHistory';
import RecentTransactions from './components/RecentTransactions';
import AvailableBalance from './components/AvailableBalance';
import AddPropertyModal from './components/AddPropertyModal';
import EarningsTrendChart from './components/EarningsTrendChart';
import ComparativeGrowth from './components/ComparativeGrowth';
import OccupancyInsights from './components/OccupancyInsights';
import OccupancyHeatmap from './components/OccupancyHeatmap';
import ExportReportButton from './components/ExportReportButton';
import MetricMetadataPanel from './components/MetricMetadataPanel';
import { mockHostData } from './mockData';

export default function HostDashboard() {
  const [showAddProperty, setShowAddProperty] = useState(false);
  const {
    summary,
    properties,
    totalProperties,
    isLoadingSummary,
    isLoadingProperties,
    summaryError,
    propertiesError,
    propertiesPage,
    propertiesLimit,
    refetchSummary,
    refetchProperties,
    updatePropertyStatus,
  } = useHostDashboard();

  // Realtime reconciliation: track the last processed event id so replays
  // after a reconnect are de-duplicated, and refresh authoritative resources
  // once the channel comes back. A failed realtime channel must never block
  // normal API-driven usage of the dashboard.
  const { user } = useAuth();
  const accountId = user?.id ?? null;
  const lastEventIdRef = useRef<string | null>(null);
  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const accountIdRef = useRef<string | null>(accountId);

  const reconcileAuthoritativeState = useCallback(() => {
    // Re-fetch persisted state so the UI converges after a disconnect.
    refetchSummary();
    refetchProperties();
  }, [refetchSummary, refetchProperties]);

  const handleRealtimeEvent = useCallback(
    (event: { id?: string; type?: string }) => {
      const eventId = event?.id;
      if (eventId) {
        if (seenEventIdsRef.current.has(eventId)) {
          // Duplicate delivery (e.g. replay after reconnect) — ignore.
          return;
        }
        seenEventIdsRef.current.add(eventId);
        lastEventIdRef.current = eventId;
        // Bound the dedupe set so long-lived sessions don't leak memory.
        if (seenEventIdsRef.current.size > 500) {
          const oldest = seenEventIdsRef.current.values().next().value;
          if (oldest !== undefined) {
            seenEventIdsRef.current.delete(oldest);
          }
        }
      }

      const type = event?.type ?? '';
      if (
        type.startsWith('booking') ||
        type.startsWith('notification') ||
        type.startsWith('property')
      ) {
        reconcileAuthoritativeState();
      }
    },
    [reconcileAuthoritativeState]
  );

  const { status: realtimeStatus } = useRealTimeUpdates({
    channels: ['host-dashboard'],
    lastEventId: lastEventIdRef.current ?? undefined,
    onEvent: handleRealtimeEvent,
    onReconnect: reconcileAuthoritativeState,
    enabled: Boolean(accountId),
  });

  // Clean up subscriptions and dedupe state on unmount or account change so
  // stale account data is never carried across sessions.
  useEffect(() => {
    if (accountIdRef.current !== accountId) {
      accountIdRef.current = accountId;
      lastEventIdRef.current = null;
      seenEventIdsRef.current.clear();
      if (accountId) {
        reconcileAuthoritativeState();
      }
    }
  }, [accountId, reconcileAuthoritativeState]);

  useEffect(() => {
    return () => {
      lastEventIdRef.current = null;
      seenEventIdsRef.current.clear();
    };
  }, []);

  // Derive host-role booking action availability from the shared action
  // matrix so the same booking state yields the same actions as tenant views.
  // Backend services remain authoritative for authorization.
  const { getActionsForBooking, getUnavailableReason } = useBookingActionPolicy('host');

  const handleAddProperty = () => {
    setShowAddProperty(false);
    // Refresh both after adding
    refetchSummary();
    refetchProperties();
  };

  // For heatmap we use real property ids only when the properties request
  // succeeded; while loading or after an error we fall back to mock data
  // rather than presenting stale/partial results as confirmed.
  const heatmapProperties =
    !propertiesError && properties.length > 0
      ? properties.map((p) => ({ id: p.id, title: p.title }))
      : mockHostData.properties.map((p) => ({ id: p.id, title: p.title }));

  return (
    <main className="min-h-screen bg-gray-50 dark:bg-gray-950 py-8">
      <div className="max-w-7xl mx-auto px-4 space-y-8">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold text-gray-900 dark:text-white">Host Dashboard</h1>
            <p className="text-gray-600 dark:text-gray-400 mt-1">
              Manage your properties and earnings
            </p>
            {realtimeStatus === 'reconnecting' && (
              <p
                role="status"
                aria-live="polite"
                className="text-xs text-amber-600 dark:text-amber-400 mt-1"
              >
                Reconnecting live updates… data will refresh automatically.
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            <ExportReportButton />
            <button
              onClick={() => setShowAddProperty(true)}
              className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-medium py-2 px-4 rounded-lg transition"
            >
              <Plus size={20} aria-hidden="true" />
              Add Property
            </button>
          </div>
        </div>

        {/* ── Real API: Dashboard Summary ────────────────────────────────── */}
        {/* Loading / error / empty / success are four distinct states: the
            skeleton mirrors the real cards' dimensions (no layout shift),
            errors are announced and retry-safe, and "no data" is never
            reported as an error. */}
        {isLoadingSummary ? (
          <SkeletonRegion label="Loading dashboard summary" className="min-h-0">
            <DashboardSummarySkeleton />
          </SkeletonRegion>
        ) : summaryError ? (
          <ErrorState
            variant="inline"
            message={`Could not load dashboard summary: ${summaryError}`}
            onRetry={refetchSummary}
            retryLabel="Retry"
            retrying={isLoadingSummary}
          />
        ) : summary ? (
          <DashboardSummaryCards summary={summary} />
        ) : (
          <EmptyState
            title="No summary data yet"
            description="Once your property gets bookings, revenue and occupancy totals will appear here."
            action={
              <button
                type="button"
                onClick={refetchSummary}
                className="text-sm font-medium text-blue-600 dark:text-blue-400 hover:underline"
              >
                Refresh
              </button>
            }
          />
        )}

        {/* Available Balance (kept from existing earnings flow). Only the
            confirmed summary value is shown; otherwise we fall back to the
            placeholder earnings figure rather than a stale API value. */}
        <AvailableBalance
          amount={
            !summaryError && summary
              ? summary.net_revenue
              : mockHostData.earningsStats.pendingPayout
          }
          onWithdraw={() => {}}
        />

        {/* Booking Stats — use real active count only on confirmed success */}
        <BookingStats
          activeBookings={
            !summaryError && summary
              ? summary.active_bookings
              : mockHostData.bookingStats.activeBookings
          }
          completedBookings={mockHostData.bookingStats.completedBookings}
          cancelledBookings={mockHostData.bookingStats.cancelledBookings}
          totalReviews={mockHostData.bookingStats.totalReviews}
        />

        {/* Earnings breakdown with period selector */}
        <EarningsSummary />

        {/* Analytics charts (keep mock for now — charting needs historical data) */}
        <EarningsTrendChart data={mockHostData.monthlyMetrics} />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <ComparativeGrowth metrics={mockHostData.monthlyMetrics} />
          <OccupancyInsights occupancy={mockHostData.occupancy} />
        </div>

        {/* Occupancy heatmap */}
        {heatmapProperties.length > 0 && (
          <OccupancyHeatmap properties={heatmapProperties} />
        )}

        {/* ── Real API: Properties Table ─────────────────────────────────── */}
        <section aria-labelledby="properties-heading">
          <div className="flex items-center justify-between mb-3">
            <h2
              id="properties-heading"
              className="text-lg font-semibold text-gray-900 dark:text-white"
            >
              Your Properties
            </h2>
            <Link
              href="/list"
              className="text-sm text-blue-600 dark:text-blue-400 hover:underline"
            >
              List a new property →
            </Link>
          </div>

          {isLoadingProperties ? (
            <SkeletonRegion label="Loading your properties">
              <TableRowsSkeleton rows={3} />
            </SkeletonRegion>
          ) : propertiesError ? (
            <ErrorState
              variant="inline"
              message={propertiesError}
              onRetry={refetchProperties}
              retryLabel="Retry"
              retrying={isLoadingProperties}
            />
          ) : properties.length === 0 ? (
            <EmptyState
              title="No properties yet"
              description="Add your first property to start receiving bookings and tracking performance."
              action={
                <button
                  type="button"
                  onClick={() => setShowAddProperty(true)}
                  className="text-sm font-medium text-blue-600 dark:text-blue-400 hover:underline"
                >
                  Add a property
                </button>
              }
            />
          ) : (
            <HostPropertiesTable
              properties={properties}
              total={totalProperties}
              page={propertiesPage}
              totalPages={Math.max(1, Math.ceil(totalProperties / propertiesLimit))}
              onStatusChange={updatePropertyStatus}
              getBookingActions={getActionsForBooking}
              getBookingUnavailableReason={getUnavailableReason}
            />
          )}
        </section>

        {/* Transactions and Payouts */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <RecentTransactions transactions={mockHostData.recentTransactions} />
          <PayoutHistory payouts={mockHostData.payoutHistory} />
        </div>

        {/* Payment Methods */}
        <PaymentMethods onAddMethod={() => {}} />
      </div>

      <AddPropertyModal
        isOpen={showAddProperty}
        onClose={() => setShowAddProperty(false)}
        onSubmit={handleAddProperty}
      />
    </main>
  );
}
