'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { notFound } from 'next/navigation';
import BookingConfirmationPage from '@/components/booking/confirmation/BookingConfirmationPage';

interface ConfirmationPageProps {
  params: {
    bookingId: string;
  };
}

type EscrowState =
  | 'pending'
  | 'secured'
  | 'released'
  | 'failed'
  | 'indeterminate';

interface ReviewEligibilityResponse {
  eligible: boolean;
  reason?:
    | 'booking_not_completed'
    | 'booking_cancelled'
    | 'booking_pending'
    | 'not_participant'
    | 'already_reviewed'
    | 'outside_policy_window'
    | 'legacy_review'
    | 'unknown';
  availableAt?: string | null;
  expiresAt?: string | null;
  canReviewProperty?: boolean;
  canReviewHost?: boolean;
  canReviewGuest?: boolean;
  message?: string;
}

interface BookingStatusResponse {
  bookingId: string;
  status: 'pending' | 'confirmed' | 'failed' | 'cancelled';
  paymentStatus: 'pending' | 'succeeded' | 'failed';
  escrowStatus: EscrowState;
  reviewEligibility?: ReviewEligibilityResponse | null;
  lastEventId?: string | null;
  accountId?: string | null;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'unauthorized' }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: BookingStatusResponse };

const BOOKING_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const MAX_POLL_ATTEMPTS = 8;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;
const MAX_JITTER_MS = 500;

function isValidBookingId(value: unknown): value is string {
  return typeof value === 'string' && BOOKING_ID_PATTERN.test(value);
}

function backoffDelay(attempt: number): number {
  const delay = BASE_BACKOFF_MS * Math.pow(2, attempt);
  const bounded = Math.min(delay, MAX_BACKOFF_MS);
  const jitter = Math.floor(Math.random() * MAX_JITTER_MS);
  return bounded + jitter;
}

function reviewEligibilityMessage(
  eligibility: ReviewEligibilityResponse | null | undefined,
): string {
  if (!eligibility) {
    return 'Review availability could not be determined right now.';
  }
  if (eligibility.eligible) {
    return 'You can leave a review for this booking.';
  }
  switch (eligibility.reason) {
    case 'booking_not_completed':
      return 'Reviews become available once your stay is completed.';
    case 'booking_cancelled':
      return 'This booking was cancelled, so reviews are not available.';
    case 'booking_pending':
      return 'Reviews are available after the booking is confirmed and completed.';
    case 'not_participant':
      return 'Only booking participants can leave a review.';
    case 'already_reviewed':
      return 'You have already submitted a review for this booking.';
    case 'outside_policy_window':
      return 'The review window for this booking has closed.';
    case 'legacy_review':
      return 'A review already exists for this booking.';
    default:
      return eligibility.message ?? 'Reviews are not available for this booking.';
  }
}

function isPending(data: BookingStatusResponse): boolean {
  return (
    data.status === 'pending' ||
    data.paymentStatus === 'pending' ||
    data.escrowStatus === 'pending'
  );
}

export default function ConfirmationPage({ params }: ConfirmationPageProps) {
  const bookingId = params?.bookingId;
  const validId = isValidBookingId(bookingId);

  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [retryNonce, setRetryNonce] = useState(0);
  const [reconciling, setReconciling] = useState(false);
  const pollAttemptsRef = useRef(0);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelledRef = useRef(false);
  const lastEventIdRef = useRef<string | null>(null);
  const accountIdRef = useRef<string | null>(null);
  const lastAppliedRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);

  const clearPendingTimeout = useCallback(() => {
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const fetchStatus = useCallback(
    async (id: string): Promise<LoadState> => {
      try {
        const headers: Record<string, string> = {
          Accept: 'application/json',
        };
        if (lastEventIdRef.current) {
          headers['X-Last-Event-Id'] = lastEventIdRef.current;
        }
        const response = await fetch(
          `/api/bookings/${encodeURIComponent(id)}/status`,
          {
            method: 'GET',
            headers,
            cache: 'no-store',
          },
        );

        if (response.status === 401 || response.status === 403) {
          return { kind: 'unauthorized' };
        }

        if (response.status === 404) {
          return { kind: 'not-found' };
        }

        if (!response.ok) {
          return {
            kind: 'error',
            message: 'We could not verify your booking status right now.',
          };
        }

        const data = (await response.json()) as BookingStatusResponse;

        if (!data || data.bookingId !== id) {
          return {
            kind: 'error',
            message: 'We received an unexpected response while verifying your booking.',
          };
        }

        // Detect account switch: clear stale account-scoped state.
        if (
          data.accountId &&
          accountIdRef.current &&
          data.accountId !== accountIdRef.current
        ) {
          lastEventIdRef.current = null;
          lastAppliedRef.current = null;
        }
        if (data.accountId) {
          accountIdRef.current = data.accountId;
        }

        // Deduplicate by event identity so replays never re-apply actions.
        if (data.lastEventId) {
          if (data.lastEventId === lastAppliedRef.current) {
            return { kind: 'ready', data };
          }
          lastEventIdRef.current = data.lastEventId;
          lastAppliedRef.current = data.lastEventId;
        }

        return { kind: 'ready', data };
      } catch {
        return {
          kind: 'error',
          message: 'A network error occurred while verifying your booking status.',
        };
      }
    },
    [],
  );

  useEffect(() => {
    if (!validId) {
      setState({ kind: 'not-found' });
      return;
    }

    cancelledRef.current = false;
    pollAttemptsRef.current = 0;
    clearPendingTimeout();
    setState({ kind: 'loading' });

    const run = async () => {
      const result = await fetchStatus(bookingId);
      if (cancelledRef.current) return;

      setState(result);

      if (result.kind === 'ready' && isPending(result.data)) {
        schedulePoll(bookingId);
      }
    };

    const schedulePoll = (id: string) => {
      if (pollAttemptsRef.current >= MAX_POLL_ATTEMPTS) {
        return;
      }
      const delay = backoffDelay(pollAttemptsRef.current);
      pollAttemptsRef.current += 1;

      timeoutRef.current = setTimeout(async () => {
        if (cancelledRef.current) return;
        const result = await fetchStatus(id);
        if (cancelledRef.current) return;

        setState(result);

        if (result.kind === 'ready' && isPending(result.data)) {
          schedulePoll(id);
        }
      }, delay);
    };

    void run();

    return () => {
      cancelledRef.current = true;
      clearPendingTimeout();
    };
  }, [bookingId, validId, retryNonce, fetchStatus, clearPendingTimeout]);

  // Reconcile authoritative server state after reconnect or visibility gaps.
  useEffect(() => {
    if (!validId) return;

    const reconcile = async () => {
      if (inFlightRef.current || cancelledRef.current) return;
      inFlightRef.current = true;
      setReconciling(true);
      try {
        const result = await fetchStatus(bookingId);
        if (cancelledRef.current) return;
        setState(result);
        if (result.kind === 'ready' && isPending(result.data)) {
          pollAttemptsRef.current = 0;
        }
      } finally {
        inFlightRef.current = false;
        if (!cancelledRef.current) setReconciling(false);
      }
    };

    const handleOnline = () => {
      void reconcile();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void reconcile();
      }
    };

    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [bookingId, validId, fetchStatus]);

  if (!validId) {
    notFound();
  }

  const handleRetry = () => {
    setRetryNonce((n) => n + 1);
  };

  return (
    <main className="min-h-screen bg-gray-50 py-8">
      <div className="max-w-2xl mx-auto px-4">
        {state.kind === 'loading' && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-lg bg-white p-6 shadow text-center text-gray-600"
          >
            Verifying your booking and payment status…
          </div>
        )}

        {state.kind === 'unauthorized' && (
          <div
            role="alert"
            className="rounded-lg bg-white p-6 shadow text-center"
          >
            <h1 className="text-lg font-semibold text-gray-900">
              You don&apos;t have access to this booking
            </h1>
            <p className="mt-2 text-gray-600">
              Sign in with the account used to make this booking, or contact
              support if you believe this is a mistake.
            </p>
          </div>
        )}

        {state.kind === 'not-found' && (
          <div
            role="alert"
            className="rounded-lg bg-white p-6 shadow text-center"
          >
            <h1 className="text-lg font-semibold text-gray-900">
              Booking not found
            </h1>
            <p className="mt-2 text-gray-600">
              We couldn&apos;t find a booking with that reference. Check the link
              in your confirmation email or contact support.
            </p>
          </div>
        )}

        {state.kind === 'error' && (
          <div
            role="alert"
            className="rounded-lg bg-white p-6 shadow text-center"
          >
            <h1 className="text-lg font-semibold text-gray-900">
              We couldn&apos;t verify your booking
            </h1>
            <p className="mt-2 text-gray-600">{state.message}</p>
            <p className="mt-2 text-gray-600">
              Your payment may still be processing. Refreshing this page is
              safe and will not charge you again.
            </p>
            <button
              type="button"
              onClick={handleRetry}
              className="mt-4 inline-flex items-center rounded-md bg-blue-600 px-4 py-2 text-white hover:bg-blue-700"
            >
              Retry verification
            </button>
          </div>
        )}

        {state.kind === 'ready' && (
          <>
            {reconciling && (
              <div
                role="status"
                aria-live="polite"
                className="mb-4 rounded-md bg-blue-50 px-4 py-2 text-sm text-blue-700"
              >
                Reconnecting and refreshing your booking status…
              </div>
            )}
            <BookingConfirmationPage
              bookingId={state.data.bookingId}
              status={state.data.status}
              paymentStatus={state.data.paymentStatus}
              escrowStatus={state.data.escrowStatus}
              onRetry={handleRetry}
            />
            <section
              aria-label="Review eligibility"
              className="mt-6 rounded-lg bg-white p-6 shadow"
            >
              <h2 className="text-base font-semibold text-gray-900">
                Reviews
              </h2>
              <p className="mt-2 text-sm text-gray-600">
                {reviewEligibilityMessage(state.data.reviewEligibility)}
              </p>
              {state.data.reviewEligibility?.eligible ? (
                <a
                  href={`/booking/${encodeURIComponent(
                    state.data.bookingId,
                  )}/review`}
                  className="mt-4 inline-flex items-center rounded-md bg-blue-600 px-4 py-2 text-white hover:bg-blue-700"
                >
                  Leave a review
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  className="mt-4 inline-flex cursor-not-allowed items-center rounded-md bg-gray-200 px-4 py-2 text-gray-500"
                >
                  Review unavailable
                </button>
              )}
            </section>
          </>
        )}
      </div>
    </main>
  );
}