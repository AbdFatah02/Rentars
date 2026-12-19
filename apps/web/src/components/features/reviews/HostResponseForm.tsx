'use client';

import { useState } from 'react';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

export const MAX_RESPONSE_LENGTH = 1000;

interface HostResponseFormProps {
  reviewId: string;
  /** Existing host response text, if the host has already responded */
  initialResponse?: string | null;
  /** Called with the response text on successful submission */
  onSuccess?: (responseText: string) => void;
}

export default function HostResponseForm({
  reviewId,
  initialResponse,
  onSuccess,
}: HostResponseFormProps) {
  const existing = initialResponse?.trim() ?? '';
  const [response, setResponse] = useState(existing);
  const [savedResponse, setSavedResponse] = useState(existing);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasExisting = savedResponse.length > 0;
  const trimmed = response.trim();
  const isUnchanged = hasExisting && trimmed === savedResponse;
  const tooLong = trimmed.length > MAX_RESPONSE_LENGTH;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!trimmed) {
      setError('Response cannot be empty');
      return;
    }
    if (tooLong) {
      setError(`Response must be at most ${MAX_RESPONSE_LENGTH} characters`);
      return;
    }
    if (isUnchanged) {
      setError('No changes to save');
      return;
    }
    setSubmitting(true);
    setError(null);

    try {
      const token = localStorage.getItem('token');
      const res = await fetch(`${API_URL}/api/v1/reviews/${reviewId}/response`, {
        method: hasExisting ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ response: trimmed }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? 'Failed to submit response');
      }

      const saved = await res.json().catch(() => ({}));
      const savedText = saved.host_response ?? trimmed;
      setSavedResponse(savedText);
      setResponse(savedText);
      onSuccess?.(savedText);
    } catch (err) {
      // Keep the prior saved response intact so a failed edit never appears to erase it.
      setError(err instanceof Error ? err.message : 'Failed to submit response');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="mt-2 space-y-2">
      {hasExisting && (
        <div className="rounded-lg bg-gray-50 dark:bg-gray-700/50 px-3 py-2 text-sm text-gray-700 dark:text-gray-200">
          <p className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
            Current response
          </p>
          <p className="whitespace-pre-wrap break-words">{savedResponse}</p>
        </div>
      )}
      <textarea
        value={response}
        onChange={(e) => setResponse(e.target.value)}
        rows={2}
        maxLength={MAX_RESPONSE_LENGTH}
        className="w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 dark:bg-gray-800 dark:border-gray-600 dark:text-white"
        placeholder={
          hasExisting
            ? 'Edit your response to this review...'
            : 'Write your response to this review...'
        }
        aria-label="Host response"
      />
      <div className="flex items-center justify-between">
        {error && <p className="text-red-600 text-xs">{error}</p>}
        <span
          className={`text-xs ml-auto ${
            tooLong ? 'text-red-600' : 'text-gray-400'
          }`}
        >
          {response.length}/{MAX_RESPONSE_LENGTH}
        </span>
      </div>
      <button
        type="submit"
        disabled={submitting || tooLong || !trimmed || isUnchanged}
        className="text-sm bg-gray-800 dark:bg-gray-600 text-white px-4 py-1.5 rounded-lg hover:bg-gray-700 disabled:opacity-50 transition"
      >
        {submitting
          ? 'Submitting...'
          : hasExisting
            ? 'Update Response'
            : 'Post Response'}
      </button>
    </form>
  );
}
