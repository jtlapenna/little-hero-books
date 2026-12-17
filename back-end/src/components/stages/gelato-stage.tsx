'use client';

import { GelatoReleaseReview } from './gelato-release-review';
import { WorkflowTestPrintReview } from './workflow-test-print-review';

import { useEffect, useRef, useState } from 'react';
import type { Order } from '@/types/order';
import { gelatoStatusLabel } from '@/lib/books/gelato-status';
import type { GelatoPrintInspection } from '@/lib/books/gelato-admin-inspection';
import { GelatoObservationDetails } from './gelato-observation-details';

type Inspection = GelatoPrintInspection;

export function GelatoStage(props: { order: Order; onRefresh: () => Promise<void> }) {
  return <ScopedGelatoStage key={`${props.order.orderId}:${props.order.printSubmissionId ?? 'none'}`} {...props} />;
}
function ScopedGelatoStage({ order, onRefresh }: { order: Order; onRefresh: () => Promise<void> }) {
  const [details, setDetails] = useState<Inspection | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const scope = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const [cancelResults, setCancelResults] = useState<Array<{ providerOrderId: string; verifiedStatus: string | null }>>([]);
  const url = `/api/admin/gelato-print?orderId=${encodeURIComponent(order.orderId)}`;
  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    setDetails(null); setError(''); setMessage('');
    fetch(url, { signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error('Print details unavailable. Reload to try again.');
      const loaded = await response.json();
      if (!controller.signal.aborted) setDetails(loaded);
    }).catch((failure) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [url]);
  async function update(action: 'refresh' | 'recover' | 'reload' | 'cancel' | 'retry') {
    const controller = scope.current;
    if (!controller || controller.signal.aborted || inFlight.current) return;
    inFlight.current = true;
    if (action === 'reload') setDetails(null);
    setBusy(true); setError(''); setMessage(''); setCancelResults([]);
    let resultMessage = '';
    try {
      if (action !== 'reload') {
        const response = await fetch('/api/admin/gelato-print', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: order.orderId, action }) });
        if (!response.ok) throw new Error(action === 'refresh'
          ? 'Could not verify the latest Gelato status. Check the existing order in Gelato before taking action. Do not create another draft.'
          : 'Gelato update was not confirmed. Reload details before retrying.');
        const result = await response.json();
        if (controller.signal.aborted) return;
        if (action === 'refresh') setRefreshFailed(false);
        if (action === 'cancel') {
          setCancelResults(result.providerOrders ?? []);
          resultMessage = result.canceled ? 'All connected print orders are confirmed canceled.' : 'Cancellation is incomplete or unconfirmed. Review each order below.';
        } else if (action === 'retry') {
          resultMessage = 'The failed print attempt was cleared. The order is queued for print again: the router will pick it up on its next run, or use Send to Print.';
        } else if (result.needsAttention) resultMessage = 'Gelato details updated. Review is still needed.';
      }
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error('Print details unavailable. Reload to try again.');
      const loaded = await response.json();
      if (controller.signal.aborted) return;
      setDetails(loaded);
      await onRefresh();
      if (controller.signal.aborted) return;
      setMessage(resultMessage || (action === 'reload' ? 'Details reloaded.' : 'Gelato details updated.'));
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (action === 'refresh') setRefreshFailed(true);
        setError(failure instanceof Error ? failure.message : 'Print update failed.');
      }
    }
    finally { inFlight.current = false; if (!controller.signal.aborted) setBusy(false); }
  }
  const unverified = refreshFailed || order.gelatoActionReason === 'provider_refresh_requires_review' ||
    details?.orders.some(entry => entry.actionReason === 'provider_refresh_requires_review');
  const tracking = order.gelatoTracking ?? [];
  const notices = details?.notifications?.filter(n => !details.amazonTracking || !n.notification_type.startsWith('amazon-shipped:')) ?? [];
  return <section className="space-y-5 text-gray-900" aria-label="Gelato print status">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-lg font-semibold text-gray-900">Gelato print status</h2>
        <p className="mt-1 text-sm text-gray-600">{order.isWorkflowTest && order.gelatoStatus === 'prepared' ? 'Print file and quote ready for review' : gelatoStatusLabel(order.gelatoStatus, order.gelatoOrderType, order.gelatoActionReason)}</p></div>
      <div className="flex flex-wrap gap-2">
        <button className="rounded-md border px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50" disabled={busy} onClick={() => update('reload')}>Reload details</button>
        {details?.canRefresh && <button className="rounded-md bg-blue-600 px-3 py-2 text-sm text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50" disabled={busy} onClick={() => update('refresh')}>{busy ? 'Updating…' : 'Refresh Gelato status'}</button>}
        {details?.canCancel && <button className="rounded-md border border-red-300 px-3 py-2 text-sm text-red-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-red-600 disabled:opacity-50" disabled={busy} onClick={() => dialog.current?.showModal()}>Cancel print group</button>}
        {details?.canRecover && <button className="rounded-md bg-blue-600 px-3 py-2 text-sm text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50" disabled={busy} onClick={() => update('recover')}>Check submission outcome</button>}
        {details?.canRetry && <button className="rounded-md bg-blue-600 px-3 py-2 text-sm text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50" disabled={busy} onClick={() => update('retry')}>Retry print</button>}
      </div>
    </div>
    <dialog ref={dialog} className="max-w-sm rounded-lg p-5 shadow-lg backdrop:bg-black/40" aria-labelledby="gelato-cancel-heading">
      <h3 id="gelato-cancel-heading" className="font-semibold">Cancel this print group?</h3>
      <p className="mt-2 text-sm text-gray-600">This requests cancellation of all {details?.orders.length ?? 0} connected print orders. Each result must be confirmed by Gelato.</p>
      <div className="mt-4 flex flex-wrap gap-3"><button autoFocus className="rounded-md border px-3 py-2 text-sm" onClick={() => dialog.current?.close()}>Keep printing</button>
      <button className="rounded-md bg-red-700 px-3 py-2 text-sm text-white" onClick={() => { dialog.current?.close(); void update('cancel'); }}>Request cancellation</button></div>
    </dialog>
    {cancelResults.length > 0 && <ul className="space-y-2 text-sm" aria-label="Cancellation results">{cancelResults.map((result) => <li key={result.providerOrderId} className="break-all">{result.providerOrderId}: {result.verifiedStatus === 'canceled' ? 'Confirmed canceled' : `Not confirmed canceled (${result.verifiedStatus ?? 'status unavailable'})`}</li>)}</ul>}
    {order.isWorkflowTest && details?.submissionId && details.state === 'operator_review' && <WorkflowTestPrintReview key={`${order.orderId}:${details.submissionId}`} orderId={order.orderId} submissionId={details.submissionId} onRefresh={() => update('reload')} />}
    {order.isWorkflowTest && details?.submissionId && details.state === 'submitted' && !details.releaseAttempt?.attempted && details.orders.length === 1 && details.orders[0].orderType === 'draft' && <GelatoReleaseReview key={`${order.orderId}:${details.submissionId}`} orderId={order.orderId} submissionId={details.submissionId} onRefresh={() => update('refresh')} />}
    {details?.releaseAttempt?.attempted && <p role="status" className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">{details.releaseAttempt.state === 'converted' ? 'Print release was confirmed. Refresh Gelato status to see the latest fulfillment progress.' : 'A print release is already recorded. Refresh Gelato status to confirm its outcome. Another release is blocked.'}</p>}
    {order.gelatoOrderType === 'draft' && !details?.releaseAttempt?.attempted && (
      <div className="space-y-2 rounded-lg bg-amber-50 p-4 text-sm text-amber-950">
        <h3 className="font-semibold">{unverified ? 'Last saved status was draft' : 'Draft held for review'}</h3>
        {order.isWorkflowTest ? <p>Review the saved test draft before authorizing fulfillment.</p> : <>
          <p>{unverified
            ? 'The book may already be printing. Check the existing order in Gelato, then refresh its status here.'
            : 'W4 prepared the book. Check the existing order in Gelato before approving payment and printing.'}</p>
          {details?.reference && <p className="break-all">Order reference <strong className="select-all">{details.reference}</strong></p>}
          <a className="inline-flex min-h-11 items-center font-semibold underline" href="https://dashboard.gelato.com/orders/list" target="_blank" rel="noopener noreferrer">Open Gelato Orders ↗</a>
        </>}
      </div>
    )}
    {details?.amazonTracking && <div className="space-y-1 text-sm">
      <h3 className="font-semibold">Amazon shipment confirmation</h3>
      {details.amazonTracking === 'off' && <p role="alert">Automatic tracking is off. Check Seller Central when the book ships.</p>}
      {!details.notifications?.some(n => n.notification_type.startsWith('amazon-shipped:')) && details.amazonTracking === 'configured' &&
        <p>{tracking.length ? 'Tracking received. Amazon confirmation is still pending.' : 'Waiting for Gelato to report shipment and tracking.'}</p>}
      {details.notifications?.filter(n => n.notification_type.startsWith('amazon-shipped:')).map(n =>
        <p key={n.id}>{n.delivery_state === 'delivered' ? 'Amazon accepted tracking.' :
          ['held', 'ambiguous', 'failed'].includes(n.delivery_state) ? 'Check the shipment in Seller Central before retrying.' :
          n.delivery_state === 'suppressed' ? 'Skipped after a status change.' : 'Awaiting confirmation from Amazon.'}</p>)}
    </div>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {message && <p role="status" className="text-sm text-gray-600">{message}</p>}
    {!details && !error && <p role="status" className="text-sm text-gray-600">Loading print details…</p>}
    {details && details.state !== 'operator_review' && <details><summary className="cursor-pointer text-sm font-semibold">Status checks and costs</summary><GelatoObservationDetails details={details} /></details>}
    {details && details.orders.length === 0 && <p className="text-sm text-gray-600">{details.state === 'operator_review' ? 'Print preparation is held here for your review.' : details.state === 'not_submitted' ? 'No Gelato submission yet.' : 'Provider acceptance is not confirmed. Check the saved submission before creating another draft.'}</p>}
    {details?.orders.map((entry) => <div key={entry.id} className="rounded-lg border border-gray-200 p-4">
      <p className="text-sm font-medium text-gray-900">{gelatoStatusLabel(entry.status, entry.orderType, entry.actionReason)}</p>
      <p className="mt-1 break-all text-xs text-gray-500">{entry.id}</p>
      {entry.actionReason && entry.actionReason !== 'awaiting_draft_review' && <p className="mt-2 text-sm text-amber-800">Provider state needs review. Refresh before taking further action.</p>}
    </div>)}
    {details && details.items.length > 1 && <div><h3 className="text-sm font-medium">Books in this submission</h3><ul className="mt-2 space-y-2 text-sm">
      {details.items.map((item) => <li key={item.orderId} className="flex flex-wrap justify-between gap-2">{item.active !== false ? <a className="break-all text-blue-700 underline" href={`/orders/${encodeURIComponent(item.orderId)}`}>{item.orderId}</a> : <span className="break-all">{item.orderId} (archived)</span>}<span>{item.actionReason && item.actionReason !== 'awaiting_draft_review' ? 'Needs review' : item.status === 'draft' ? (unverified ? 'Last saved as draft' : 'Draft awaiting review') : item.status ?? 'Awaiting provider'}</span></li>)}
    </ul></div>}
    {notices.length > 0 && <div><h3 className="text-sm font-medium">Customer notifications</h3><ul className="mt-2 space-y-2 text-sm">
      {notices.map((notification) => <li key={notification.id}>{notification.notification_type.startsWith('notification-review:') ? 'Notification review' : notification.notification_type.includes('shipped') ? 'Shipping notice' : 'Printing notice'}: {notification.delivery_state === 'delivered' ? 'Sent' : notification.delivery_state === 'suppressed' ? 'Skipped after status changed' : ['held', 'ambiguous'].includes(notification.delivery_state) ? 'Needs delivery review' : 'Not sent'}</li>)}
    </ul></div>}
    {tracking.length > 0 && <div><h3 className="text-sm font-medium">Packages for this book</h3><ul className="mt-2 space-y-2 text-sm">
      {tracking.map((parcel) => <li key={`${parcel.providerOrderId}:${parcel.packageId}`} className="break-all">{parcel.carrier} {parcel.trackingNumber} {/^https?:\/\//.test(parcel.trackingUrl) && <a className="ml-2 text-blue-700 underline" href={parcel.trackingUrl} target="_blank" rel="noopener noreferrer">Track package</a>}</li>)}
    </ul></div>}
  </section>;
}
