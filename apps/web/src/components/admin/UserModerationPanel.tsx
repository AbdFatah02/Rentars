'use client';

import { useState, type FormEvent } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

/** Consequences shown before an operator applies a change. Mirrors userModeration.service.ts. */
export const SUSPENSION_EFFECTS = [
  'The user cannot sign in until the account is restored.',
  'The user cannot create new bookings or send new messages.',
  'New payments from the user are refused.',
  'Existing bookings are not cancelled, and funds already held are not released.',
];

export const RESTORATION_EFFECTS = [
  'The user can sign in, book, message and receive payouts again.',
  'Bookings, messages and payments are not changed retroactively.',
  'Funds held in escrow are not released by this action.',
];

const MIN_REASON_LENGTH = 10;

export interface UserModerationPanelProps {
  userId: string;
  status: string;
  suspendedAt?: string | null;
  suspensionReason?: string | null;
  onChanged: () => void;
}

export function UserModerationPanel({ userId, status, suspendedAt, suspensionReason, onChanged }: UserModerationPanelProps) {
  const suspended = status === 'suspended';
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [approverId, setApproverId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const effects = suspended ? RESTORATION_EFFECTS : SUSPENSION_EFFECTS;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    setMessage(null);

    if (reason.trim().length < MIN_REASON_LENGTH) {
      setFormError(`Enter a reason of at least ${MIN_REASON_LENGTH} characters.`);
      return;
    }
    if (!confirmed) {
      setFormError('Confirm that you understand the consequences before continuing.');
      return;
    }
    if (!suspended && approverId.trim() === '') {
      setFormError("Suspension needs a second admin's user ID to approve it.");
      return;
    }

    const token = localStorage.getItem('token');
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    if (!suspended) headers['X-Approval-Actor'] = approverId.trim();

    setSubmitting(true);
    try {
      const res = await fetch(
        `${API_URL}/api/v1/admin/users/${userId}/${suspended ? 'activate' : 'suspend'}`,
        { method: 'POST', headers, body: JSON.stringify({ reason: reason.trim(), confirmed: true }) },
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFormError(json?.error?.message ?? `Request failed (${res.status}).`);
        return;
      }
      setMessage(suspended ? 'Account restored.' : 'Account suspended.');
      setReason('');
      setConfirmed(false);
      setApproverId('');
      onChanged();
    } catch {
      setFormError('Could not reach the server. Nothing was changed.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>Account moderation</CardTitle></CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div>
          <p>
            Current state: <strong>{suspended ? 'Suspended' : 'Active'}</strong>
            {suspended && suspendedAt && <> since {new Date(suspendedAt).toLocaleString()}</>}
          </p>
          {suspended && suspensionReason && (
            <p className="text-gray-600">Reason on record: {suspensionReason}</p>
          )}
        </div>

        <div>
          <p className="font-medium text-gray-900">
            {suspended ? 'Restoring this account will:' : 'Suspending this account will:'}
          </p>
          <ul className="list-disc pl-5 text-gray-700">
            {effects.map((effect) => <li key={effect}>{effect}</li>)}
          </ul>
        </div>

        <form onSubmit={submit} className="space-y-3" aria-label={suspended ? 'Restore account' : 'Suspend account'}>
          <div>
            <label htmlFor="moderation-reason" className="block font-medium text-gray-900">Reason</label>
            <textarea
              id="moderation-reason"
              className="mt-1 w-full rounded border border-gray-300 p-2"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={2000}
              required
            />
          </div>

          {!suspended && (
            <div>
              <label htmlFor="moderation-approver" className="block font-medium text-gray-900">
                Second admin&apos;s user ID
              </label>
              <input
                id="moderation-approver"
                className="mt-1 w-full rounded border border-gray-300 p-2 font-mono"
                value={approverId}
                onChange={(e) => setApproverId(e.target.value)}
                required
              />
              <p className="mt-1 text-xs text-gray-500">
                A different admin must approve suspensions. Their ID is sent as the approval header.
              </p>
            </div>
          )}

          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              required
            />
            I understand the consequences listed above.
          </label>

          {formError && <p role="alert" className="text-red-600">{formError}</p>}
          {message && <p role="status" className="text-green-700">{message}</p>}

          <button
            type="submit"
            disabled={submitting}
            className="rounded bg-gray-900 px-4 py-2 text-white disabled:opacity-50"
          >
            {submitting ? 'Applying…' : suspended ? 'Restore account' : 'Suspend account'}
          </button>
        </form>
      </CardContent>
    </Card>
  );
}
