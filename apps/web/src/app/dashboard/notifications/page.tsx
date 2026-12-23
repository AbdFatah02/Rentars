'use client';

import NotificationPreferences from '@/components/shared/NotificationPreferences';
import { type AppNotification, useNotifications } from '@/hooks/useNotifications';
import { Bell, CheckCheck, ChevronLeft, ChevronRight, RefreshCw, Settings, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';

const TYPE_LABELS: Record<string, string> = {
  booking_created: 'New Booking',
  booking_confirmed: 'Booking Confirmed',
  booking_cancelled: 'Booking Cancelled',
  payment_received: 'Payment Received',
  booking_reminder: 'Booking Reminder',
  review_requested: 'Review Requested',
  review_submitted: 'New Review',
  host_response: 'Host Response',
  dispute_initiated: 'Dispute Initiated',
  new_property: 'New Listing',
  system_alert: 'System Alert',
};

type FilterType = 'all' | 'unread' | 'booking' | 'payment' | 'dispute' | 'review' | 'system';

const FILTERS: { value: FilterType; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'unread', label: 'Unread' },
  { value: 'booking', label: 'Booking' },
  { value: 'payment', label: 'Payment' },
  { value: 'dispute', label: 'Dispute' },
  { value: 'review', label: 'Review' },
  { value: 'system', label: 'System' },
];

const CATEGORY_TYPES: Record<Exclude<FilterType, 'all' | 'unread'>, string[]> = {
  booking: ['booking_created', 'booking_confirmed', 'booking_cancelled', 'booking_reminder'],
  payment: ['payment_received'],
  dispute: ['dispute_initiated'],
  review: ['review_requested', 'review_submitted', 'host_response'],
  system: ['new_property', 'system_alert'],
};

const PAGE_SIZE = 10;

export default function NotificationsPage() {
  const {
    notifications,
    isLoading,
    error,
    unreadCount,
    markRead,
    markAllRead,
    removeNotification,
    refetch,
  } = useNotifications();
  const [filter, setFilter] = useState<FilterType>('all');
  const [page, setPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showSettings, setShowSettings] = useState(false);

  useEffect(() => {
    setPage(1);
    setSelectedIds(new Set());
  }, [filter]);

  const filtered = useMemo(() => {
    if (filter === 'all') return notifications;
    if (filter === 'unread') return notifications.filter((n) => !n.read);
    const types = CATEGORY_TYPES[filter];
    return notifications.filter((n) => types.includes(n.type));
  }, [notifications, filter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const displayed = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const selectableIds = useMemo(
    () => displayed.filter((n) => !n.read).map((n) => n.id),
    [displayed],
  );
  const allSelectableSelected =
    selectableIds.length > 0 && selectableIds.every((id) => selectedIds.has(id));

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelectableSelected) {
        selectableIds.forEach((id) => next.delete(id));
      } else {
        selectableIds.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const bulkMarkRead = async () => {
    const ids = Array.from(selectedIds);
    await Promise.all(ids.map((id) => markRead(id)));
    setSelectedIds(new Set());
  };

  const bulkRemove = async () => {
    const ids = Array.from(selectedIds);
    await Promise.all(ids.map((id) => removeNotification(id)));
    setSelectedIds(new Set());
  };

  const hasError = Boolean(error) && !isLoading;
  const showEmpty = !isLoading && !hasError && displayed.length === 0;

  return (
    <div className="max-w-3xl mx-auto">
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <Bell size={24} className="text-gray-700 dark:text-gray-200" />
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Notifications</h1>
          {unreadCount > 0 && (
            <span className="px-2 py-0.5 bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 text-xs font-semibold rounded-full">
              {unreadCount} unread
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setShowSettings((v) => !v)}
          className="flex items-center gap-2 text-sm text-gray-500 hover:text-gray-900 dark:hover:text-white transition"
          aria-label="Notification settings"
        >
          <Settings size={18} />
          Settings
        </button>
        <Link
          href="/dashboard/saved-searches"
          className="text-sm text-blue-600 hover:underline dark:text-blue-400"
        >
          Saved searches
        </Link>
      </div>

      {showSettings && (
        <div className="mb-8">
          <NotificationPreferences />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Notification filters">
          {FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              role="tab"
              aria-selected={filter === f.value}
              onClick={() => setFilter(f.value)}
              className={`px-4 py-1.5 rounded-full text-sm font-medium transition ${
                filter === f.value
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {unreadCount > 0 && (
          <button
            type="button"
            onClick={markAllRead}
            className="flex items-center gap-1.5 text-sm text-blue-600 dark:text-blue-400 hover:underline"
          >
            <CheckCheck size={16} />
            Mark all read
          </button>
        )}
      </div>

      {selectedIds.size > 0 && (
        <div className="flex items-center justify-between gap-3 mb-4 px-4 py-2 rounded-lg bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700">
          <span className="text-sm text-gray-600 dark:text-gray-300">
            {selectedIds.size} selected
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={bulkMarkRead}
              className="flex items-center gap-1.5 text-sm text-blue-600 dark:text-blue-400 hover:underline"
            >
              <CheckCheck size={16} />
              Mark selected read
            </button>
            <button
              type="button"
              onClick={bulkRemove}
              className="flex items-center gap-1.5 text-sm text-red-600 dark:text-red-400 hover:underline"
            >
              <Trash2 size={16} />
              Remove selected
            </button>
          </div>
        </div>
      )}

      <div className="space-y-2" aria-live="polite" aria-busy={isLoading}>
        <p className="sr-only">
          {isLoading
            ? 'Loading notifications'
            : hasError
              ? 'Failed to load notifications'
              : showEmpty
                ? 'No notifications to display'
                : `${displayed.length} notifications loaded`}
        </p>

        {isLoading && (
          <div className="space-y-2">
            {[1, 2, 3].map((i) => (
              <div key={i} className="animate-pulse h-20 bg-gray-100 dark:bg-gray-800 rounded-xl" />
            ))}
          </div>
        )}

        {hasError && (
          <div
            role="alert"
            className="text-center py-16 text-gray-500 dark:text-gray-400"
          >
            <Bell size={40} className="mx-auto mb-3 opacity-30" />
            <p className="font-medium text-gray-900 dark:text-white">
              We couldn&apos;t load your notifications
            </p>
            <p className="text-sm mt-1">
              {error instanceof Error ? error.message : 'Something went wrong. Please try again.'}
            </p>
            <button
              type="button"
              onClick={() => refetch()}
              className="mt-4 inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 transition"
            >
              <RefreshCw size={16} />
              Retry
            </button>
          </div>
        )}

        {showEmpty && (
          <div className="text-center py-16 text-gray-500 dark:text-gray-400">
            <Bell size={40} className="mx-auto mb-3 opacity-30" />
            <p className="font-medium">
              {filter === 'unread' ? 'No unread notifications' : 'No notifications yet'}
            </p>
            <p className="text-sm mt-1">
              {filter === 'unread'
                ? 'All caught up! Switch to All to see your notification history.'
                : "You're all set. New activity will appear here."}
            </p>
            {filter === 'unread' && (
              <button
                type="button"
                onClick={() => setFilter('all')}
                className="mt-4 text-sm text-blue-600 dark:text-blue-400 hover:underline"
              >
                View all notifications
              </button>
            )}
          </div>
        )}

        {!isLoading && !hasError && displayed.length > 0 && (
          <div className="flex items-center gap-2 pb-2">
            <input
              type="checkbox"
              checked={allSelectableSelected}
              onChange={toggleSelectAll}
              disabled={selectableIds.length === 0}
              aria-label="Select all unread notifications on this page"
              className="h-4 w-4 rounded border-gray-300 text-blue-600"
            />
            <span className="text-xs text-gray-500 dark:text-gray-400">Select all unread</span>
          </div>
        )}

        {!isLoading &&
          !hasError &&
          displayed.map((n) => (
            <NotificationItem
              key={n.id}
              notification={n}
              selected={selectedIds.has(n.id)}
              onToggleSelect={toggleSelect}
              onRead={markRead}
              onRemove={removeNotification}
            />
          ))}

        {!isLoading && !hasError && filtered.length > PAGE_SIZE && (
          <div className="flex items-center justify-between pt-4">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={currentPage <= 1}
              className="flex items-center gap-1 text-sm text-gray-600 dark:text-gray-300 disabled:opacity-40"
            >
              <ChevronLeft size={16} />
              Previous
            </button>
            <span className="text-sm text-gray-500 dark:text-gray-400">
              Page {currentPage} of {totalPages}
            </span>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={currentPage >= totalPages}
              className="flex items-center gap-1 text-sm text-gray-600 dark:text-gray-300 disabled:opacity-40"
            >
              Next
              <ChevronRight size={16} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

interface NotificationItemProps {
  notification: AppNotification;
  selected: boolean;
  onToggleSelect: (id: string) => void;
  onRead: (id: string) => void;
  onRemove: (id: string) => void;
}

function NotificationItem({
  notification: n,
  selected,
  onToggleSelect,
  onRead,
  onRemove,
}: NotificationItemProps) {
  return (
    <div
      className={`flex items-start gap-3 p-4 rounded-xl border transition ${
        !n.read
          ? 'bg-blue-50 dark:bg-blue-950 border-blue-100 dark:border-blue-900'
          : 'bg-white dark:bg-gray-900 border-gray-200 dark:border-gray-700'
      }`}
    >
      <input
        type="checkbox"
        checked={selected}
        onChange={() => onToggleSelect(n.id)}
        disabled={n.read}
        aria-label={`Select notification ${TYPE_LABELS[n.type] ?? n.type}`}
        className="mt-1 h-4 w-4 shrink-0 rounded border-gray-300 text-blue-600 disabled:opacity-40"
      />
      {!n.read && (
        <span className="mt-1.5 shrink-0 w-2 h-2 rounded-full bg-blue-500" aria-hidden="true" />
      )}
      <div className="flex-1 min-w-0">
        <button
          type="button"
          disabled={n.read}
          onClick={() => onRead(n.id)}
          className="w-full text-left"
        >
          <p className="text-sm font-semibold text-gray-900 dark:text-white">
            {TYPE_LABELS[n.type] ?? n.type}
          </p>
          {n.data?.message && (
            <p className="text-sm text-gray-600 dark:text-gray-300 mt-0.5 line-clamp-2">
              {String(n.data.message)}
            </p>
          )}
          <p className="text-xs text-gray-400 mt-1">{new Date(n.created_at).toLocaleString()}</p>
        </button>
      </div>
      <button
        type="button"
        onClick={() => onRemove(n.id)}
        className="shrink-0 p-1 text-gray-400 hover:text-red-500 transition rounded"
        aria-label="Remove notification"
      >
        <Trash2 size={16} />
      </button>
    </div>
  );
}
