'use client';

import { useState } from 'react';

type Busy = 'generate' | 'use' | 'redo' | null;

export function BaseCharacterActions({ orderId, onChanged }: { orderId: string; onChanged: () => void | Promise<void> }) {
  const [busy, setBusy] = useState<Busy>(null);
  const [candidateUrl, setCandidateUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [queued, setQueued] = useState(false);

  async function send(kind: Exclude<Busy, null>, path: string, body: Record<string, unknown>) {
    setBusy(kind);
    setError(null);
    try {
      const response = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
      return data;
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Request failed');
      return null;
    } finally {
      setBusy(null);
    }
  }

  const button = 'px-3 py-2 text-sm font-medium rounded-md border disabled:opacity-50';
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={`${button} border-gray-300`} disabled={busy !== null}
          onClick={async () => {
            const data = await send('generate', 'base-character', { action: 'generate' });
            if (data?.candidateUrl) setCandidateUrl(data.candidateUrl);
          }}>
          {busy === 'generate' ? 'Generating, about a minute…' : candidateUrl ? 'Try another base' : 'Generate a new base'}
        </button>
        <button type="button" className={`${button} border-purple-700 bg-purple-700 text-white`} disabled={busy !== null || candidateUrl !== null}
          onClick={async () => {
            if (!confirm('Redo every pose from the base shown above? The current poses will be replaced.')) return;
            if (!(await send('redo', 'regenerate-2a', { keepBase: true }))) return;
            setQueued(true);
            await onChanged();
          }}>
          {busy === 'redo' ? 'Queuing…' : 'Redo all poses from this base'}
        </button>
      </div>
      <p className="mt-2 text-xs text-gray-600">To use your own image instead, open the base image and choose Replace.</p>
      {queued && !error && <p role="status" className="mt-2 text-sm text-gray-900">Queued. It starts the next time the router runs.</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
      {candidateUrl && (
        <div className="mt-4">
          <p className="text-sm font-medium text-gray-900">New base option (not in use yet)</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={candidateUrl} alt="New base character option" className="mt-2 w-64 rounded border border-gray-200" />
          <div className="mt-2 flex gap-2">
            <button type="button" className={`${button} border-purple-700 bg-purple-700 text-white`} disabled={busy !== null}
              onClick={async () => {
                if (!(await send('use', 'base-character', { action: 'use' }))) return;
                setCandidateUrl(null);
                await onChanged();
              }}>
              {busy === 'use' ? 'Saving…' : 'Use this base'}
            </button>
            <button type="button" className={`${button} border-gray-300`} disabled={busy !== null} onClick={() => setCandidateUrl(null)}>
              Discard
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
