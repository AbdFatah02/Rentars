'use client';

import { useEffect, useRef, useCallback, useState } from 'react';
import { createClient } from '@supabase/supabase-js';
import toast from 'react-hot-toast';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

// ── Reconnection config ────────────────────────────────────────────────────────

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const BACKOFF_MULTIPLIER = 2;
/** Hard cap on consecutive reconnect attempts before giving up. */
const MAX_RECONNECT_ATTEMPTS = 8;

/** Exponential backoff with ±25 % jitter so concurrent clients don't stampede. */
function calcDelay(attempt: number): number {
  const base = Math.min(
    BACKOFF_BASE_MS * Math.pow(BACKOFF_MULTIPLIER, attempt),
    BACKOFF_MAX_MS,
  );
  const jitter = base * 0.25 * (Math.random() * 2 - 1); // ±25 %
  return Math.max(0, base + jitter);
}

/** Bounded set of processed event ids used to drop duplicate deliveries. */
const MAX_TRACKED_EVENT_IDS = 500;

function makeEventKey(table: string, id: string | undefined, eventType: string): string | null {
  if (!id) return null;
  return `${table}:${eventType}:${id}`;
}
=======

// ── Connection status ──────────────────────────────────────────────────────────

export type ConnectionStatus = 'connected' | 'reconnecting' | 'disconnected';

// ── Public API ─────────────────────────────────────────────────────────────────

export interface RealtimeOptions {
  userId?: string;
  onBookingStatusChange?: (booking: unknown) => void;
  onNewBookingNotification?: (booking: unknown) => void;
  onEscrowStatusChange?: (escrow: unknown) => void;
  /** Called with notifications missed while disconnected, deduplicated. */
  onMissedNotifications?: (notifications: unknown[]) => void;
  /**
   * Called after a reconnect so the caller can refresh authoritative resources
   * (e.g. refetch bookings/notifications) and converge to persisted server state.
   */
  onReconnect?: () => void | Promise<void>;
}
=======

export interface RealtimeResult {
  /** Current connection status of the real-time channel. */
  connectionStatus: ConnectionStatus;
}

// ── Hook ───────────────────────────────────────────────────────────────────────

export function useRealTimeUpdates(options: RealtimeOptions = {}): RealtimeResult {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected');

  // Keep a stable ref to options so the subscription effect doesn't need to
  // re-run every time the caller passes a new object literal.
  const optionsRef = useRef<RealtimeOptions>(options);
  useEffect(() => {
    optionsRef.current = options;
  });

  // Persists across reconnection cycles
  const lastSeenIdRef = useRef<string | null>(null);
  const lastSeenAtRef = useRef<string | null>(null);
  // Bounded set of already-processed event keys for deduplication
  const processedEventIdsRef = useRef<Set<string>>(new Set());
  // Whether we have ever successfully subscribed (used to detect reconnects)
  const hasConnectedOnceRef = useRef(false);

  // Reconnection bookkeeping
  const retryAttemptRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);
  // Incremented on every connect/cleanup cycle so stale callbacks are ignored
  const generationRef = useRef(0);

  // Keep the current Supabase client and its channel subscriptions
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null);
  const subscriptionsRef = useRef<unknown[]>([]);

  /** Record an event key, returning false if it was already processed. */
  const markEventProcessed = useCallback((key: string | null): boolean => {
    if (!key) return true;
    const set = processedEventIdsRef.current;
    if (set.has(key)) return false;
    set.add(key);
    if (set.size > MAX_TRACKED_EVENT_IDS) {
      // Drop the oldest entries (Set preserves insertion order)
      const excess = set.size - MAX_TRACKED_EVENT_IDS;
      let removed = 0;
      for (const existing of set) {
        set.delete(existing);
        if (++removed >= excess) break;
      }
    }
    return true;
  }, []);

  /** Reset all per-account state so stale data is never retained. */
  const resetAccountState = useCallback(() => {
    lastSeenIdRef.current = null;
    lastSeenAtRef.current = null;
    processedEventIdsRef.current = new Set();
    hasConnectedOnceRef.current = false;
    retryAttemptRef.current = 0;
  }, []);
=======

  /** Fetch notifications created after lastSeenAt and merge them in. */
  const catchUpMissedNotifications = useCallback(async () => {
    const { userId, onMissedNotifications } = optionsRef.current;
    if (!userId || !lastSeenAtRef.current) return;

    const token =
      typeof window !== 'undefined' ? localStorage.getItem('token') : null;
    if (!token) return;

    try {
      const params = new URLSearchParams({ after: lastSeenAtRef.current, limit: '50' });
      const res = await fetch(
        `${API_URL}/api/v1/notifications?${params.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!res.ok) return;

      const body: unknown = await res.json();
      const items = Array.isArray(body)
        ? body
        : Array.isArray((body as { data?: unknown[] }).data)
          ? (body as { data: unknown[] }).data
          : [];

      if (items.length === 0) return;

      // Deduplicate against already-processed event ids
      const fresh = items.filter((n) => {
        const item = n as { id?: string };
        const key = makeEventKey('notifications', item.id, 'INSERT');
        return markEventProcessed(key);
      });

      if (fresh.length > 0) {
        const newest = fresh[fresh.length - 1] as { id?: string; created_at?: string };
        if (newest.id) lastSeenIdRef.current = newest.id;
        if (newest.created_at) lastSeenAtRef.current = newest.created_at;
        onMissedNotifications?.(fresh);
      }
    } catch {
      // Network errors during catch-up are non-fatal; data will arrive later
    }
  }, [markEventProcessed]);

  const cleanup = useCallback(() => {
    generationRef.current += 1;
    if (!supabaseRef.current) {
      subscriptionsRef.current = [];
      return;
    }
    subscriptionsRef.current.forEach((channel) => {
      try {
        supabaseRef.current?.removeChannel(channel);
      } catch {
        /* ignore */
      }
    });
    subscriptionsRef.current = [];
  }, []);
=======

  const connect = useCallback(() => {
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
      console.warn('[useRealTimeUpdates] Supabase credentials not configured');
      // Realtime is optional: leave status disconnected so API-driven usage continues.
      setConnectionStatus('disconnected');
      return;
    }

    cleanup();
    const generation = generationRef.current;

    try {
      if (!supabaseRef.current) {
        supabaseRef.current = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
      }

      const { userId } = optionsRef.current;

      const handleSubscribeStatus = (status: string) => {
        if (!isMountedRef.current || generation !== generationRef.current) return;

        if (status === 'SUBSCRIBED') {
          retryAttemptRef.current = 0;
          setConnectionStatus('connected');

          const isReconnect = hasConnectedOnceRef.current;
          hasConnectedOnceRef.current = true;

          // Always reconcile with authoritative server state after (re)connect.
          void catchUpMissedNotifications();
          if (isReconnect) {
            try {
              void optionsRef.current.onReconnect?.();
            } catch {
              /* refresh errors are non-fatal */
            }
          }
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          setConnectionStatus('reconnecting');
          scheduleReconnect();
        }
      };

      // ── Booking status changes ───────────────────────────────────────────────
      const bookingChannel = supabaseRef.current
        .channel('rt-bookings')
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'bookings',
            filter: userId ? `tenant_id=eq.${userId}` : undefined,
          },
          (payload) => {
            if (generation !== generationRef.current) return;
            if (payload.eventType === 'UPDATE') {
              const row = payload.new as { id?: string; updated_at?: string };
              const key = makeEventKey('bookings', row.id, 'UPDATE');
              if (!markEventProcessed(key)) return;
              if (row.id) lastSeenIdRef.current = row.id;
              if (row.updated_at) lastSeenAtRef.current = row.updated_at;
              optionsRef.current.onBookingStatusChange?.(payload.new);
              toast.success('Booking status updated');
            }
          },
        )
        .subscribe(handleSubscribeStatus);

      subscriptionsRef.current.push(bookingChannel);

      // ── Host new-booking notifications ───────────────────────────────────────
      if (userId) {
        const hostChannel = supabaseRef.current
          .channel('rt-host-notifications')
          .on(
            'postgres_changes',
            {
              event: 'INSERT',
              schema: 'public',
              table: 'bookings',
              filter: `owner_id=eq.${userId}`,
            },
            (payload) => {
              if (generation !== generationRef.current) return;
              const row = payload.new as { id?: string; created_at?: string };
              const key = makeEventKey('bookings', row.id, 'INSERT');
              if (!markEventProcessed(key)) return;
              if (row.id) lastSeenIdRef.current = row.id;
              if (row.created_at) lastSeenAtRef.current = row.created_at;
              optionsRef.current.onNewBookingNotification?.(payload.new);
              toast.success('New booking received!');
            },
          )
          .subscribe(handleSubscribeStatus);

        subscriptionsRef.current.push(hostChannel);
      }

      // ── Escrow status updates ────────────────────────────────────────────────
      const escrowChannel = supabaseRef.current
        .channel('rt-escrow-updates')
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'escrow_transactions',
          },
          (payload) => {
            if (generation !== generationRef.current) return;
            const row = payload.new as { id?: string; updated_at?: string; status?: string };
            const key = makeEventKey('escrow_transactions', row.id, payload.eventType);
            if (!markEventProcessed(key)) return;
            if (row.id) lastSeenIdRef.current = row.id;
            if (row.updated_at) lastSeenAtRef.current = row.updated_at;
            optionsRef.current.onEscrowStatusChange?.(payload.new);
            if (payload.eventType === 'UPDATE') {
              if (row.status === 'released') toast.success('Escrow released!');
              else if (row.status === 'locked') toast('Escrow locked');
            }
          },
        )
        .subscribe(handleSubscribeStatus);

      subscriptionsRef.current.push(escrowChannel);

    } catch (error) {
      console.error('[useRealTimeUpdates] Failed to set up subscriptions:', error);
      setConnectionStatus('reconnecting');
      scheduleReconnect();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cleanup, catchUpMissedNotifications, markEventProcessed]);
=======

  // Forward-declare so connect() can reference it before it's defined
  // (the real implementation is assigned below)
  // eslint-disable-next-line prefer-const
  let scheduleReconnect: () => void;

  // eslint-disable-next-line prefer-const
  scheduleReconnect = useCallback(() => {
    if (!isMountedRef.current) return;
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);

    const attempt = retryAttemptRef.current;
    if (attempt >= MAX_RECONNECT_ATTEMPTS) {
      // Bounded retries exhausted: stop trying and let API-driven usage continue.
      setConnectionStatus('disconnected');
      console.warn(
        `[useRealTimeUpdates] Giving up after ${MAX_RECONNECT_ATTEMPTS} reconnect attempts`,
      );
      return;
    }

    const delay = calcDelay(attempt);
    retryAttemptRef.current = attempt + 1;

    console.log(
      `[useRealTimeUpdates] Reconnecting in ${Math.round(delay)}ms (attempt ${attempt + 1})`,
    );

    retryTimerRef.current = setTimeout(() => {
      if (isMountedRef.current) connect();
    }, delay);
  }, [connect]);
=======

  // ── Mount / unmount / account change ─────────────────────────────────────────
  const userId = options.userId;

  useEffect(() => {
    isMountedRef.current = true;

    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
      console.warn('[useRealTimeUpdates] Supabase credentials not configured');
      setConnectionStatus('disconnected');
      return;
    }

    connect();

    return () => {
      isMountedRef.current = false;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      cleanup();
    };
    // connect / cleanup are stable callbacks — intentional dep list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Account switch: tear down subscriptions and drop all per-account state so
  // stale data from the previous account is never retained.
  const previousUserIdRef = useRef<string | undefined>(userId);
  useEffect(() => {
    if (previousUserIdRef.current === userId) return;
    previousUserIdRef.current = userId;

    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    cleanup();
    resetAccountState();
    setConnectionStatus('disconnected');

    if (isMountedRef.current && SUPABASE_URL && SUPABASE_ANON_KEY) {
      connect();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // Token refresh: when the auth token changes, rebuild channels so they use
  // the refreshed credentials and reconcile with server state.
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== 'token' || !event.newValue) return;
      if (!isMountedRef.current) return;
      if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return;

      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      retryAttemptRef.current = 0;
      connect();
    };

    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { connectionStatus };
}
