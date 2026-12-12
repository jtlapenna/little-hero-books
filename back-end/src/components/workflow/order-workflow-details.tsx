'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { formatDate } from '@/lib/utils';

type RecentJob = {
  id: number;
  orderId: string | null;
  stage: string;
  status: string;
  activityAt: string;
  lastErrorMessage: string | null;
  externalRequestId: string | null;
};
type Inspection = {
  orderRow: { orderId: string | null } | null;
  jobs: RecentJob[];
};

export function OrderWorkflowDetails({ orderId, initiallyOpen = false }: { orderId: string; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details id="workflow" open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="admin-order-details">
      <summary>Workflow details</summary>
      {open && <RecentRuns key={orderId} orderId={orderId} />}
    </details>
  );
}

function RecentRuns({ orderId }: { orderId: string }) {
  const [jobs, setJobs] = useState<RecentJob[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    async function load() {
      try {
        const params = new URLSearchParams({ orderId, limit: '10' });
        const response = await fetch('/api/admin/workflow-jobs?' + params, {
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]),
        });
        if (!response.ok) throw new Error('Inspection unavailable');
        const payload = await response.json() as { inspectedOrder: Inspection | null };
        if (payload.inspectedOrder && payload.inspectedOrder.orderRow?.orderId !== orderId) throw new Error('Order identity unverified');
        if (!controller.signal.aborted) setJobs((payload.inspectedOrder?.jobs ?? []).filter((job) => job.orderId === orderId));
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [orderId, refresh]);

  return (
    <div className="pt-3 text-sm">
      {failed ? <p role="status">Could not verify the run history. <button type="button" className="underline" onClick={() => setRefresh(refresh + 1)}>Retry</button></p> :
        jobs === null ? <p role="status">Loading recent runs…</p> :
        jobs.length === 0 ? <p>No recent job records matched this book. Order status appears above.</p> :
        <ol aria-label="Recent verified runs" className="divide-y divide-gray-200">
          {jobs.map((job) => (
            <li key={job.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2 [overflow-wrap:anywhere]">
              <span><strong>{job.stage}</strong> · {job.status.replaceAll('_', ' ')} · job {job.id}</span>
              <small className="whitespace-nowrap">{formatDate(job.activityAt)}</small>
              {job.lastErrorMessage && <p className="w-full">{job.lastErrorMessage}</p>}
              {job.externalRequestId && <p className="w-full text-xs text-gray-600">Provider request {job.externalRequestId}</p>}
            </li>
          ))}
        </ol>}
      <Link className="mt-2 inline-flex min-h-11 items-center font-semibold text-[var(--admin-accent)] hover:underline"
        href={'/admin/workflow-jobs?orderId=' + encodeURIComponent(orderId)}>Open filtered Operations</Link>
    </div>
  );
}
