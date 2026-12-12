'use client';

import { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { OrdersTable } from '@/components/orders/orders-table';
import { Order, OrderListItem } from '@/types/order';
import { OrderPhase, groupOrdersByPhase, ACTIVE_PHASE_ORDER, PhaseLabels } from '@/constants/phases';
import { DisplayStatus } from '@/constants/statuses';
import { DualStatusBadge } from '@/components/ui/dual-status-badge';
import { SiblingCountBadge } from '@/components/ui/sibling-count-badge';
import { formatDate } from '@/lib/utils';
import { buildOrderListItem } from '@/lib/status-display';
import { RefreshCw, Archive, ChevronDown, ChevronUp } from 'lucide-react';

export default function OrdersQueue({ view }: { view: 'all' | 'customer' | 'print' }) {
  const router = useRouter();
  const [orders, setOrders] = useState<OrderListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [archiveError, setArchiveError] = useState(false);
  const [selectedPhase, setSelectedPhase] = useState<OrderPhase | null>(null);
  const [showRecentlyDelivered, setShowRecentlyDelivered] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [archivedOrders, setArchivedOrders] = useState<OrderListItem[]>([]);
  const [archivedLoaded, setArchivedLoaded] = useState(false);
  const [archivedLoading, setArchivedLoading] = useState(false);

  const mapOrderListItems = useCallback((data: Order[]): OrderListItem[] => {
    const orderListItems: OrderListItem[] = data
      .map((order) => {
        try {
          return buildOrderListItem(order);
        } catch (error: unknown) {
          console.error(`[Orders Page] Failed to build order list item for ${order.orderId}:`, error);
          return {
            orderId: order.orderId || 'unknown',
            platform: order.platform || 'amazon',
            rootOrderId: order.rootOrderId,
            isSibling: order.isSibling,
            itemNumber: order.itemNumber,
            totalSiblings: order.totalSiblings,
            firstName: order.customer?.firstName || 'Unknown',
            lastName: order.customer?.lastName || '',
            workflowStatus: DisplayStatus.ACTION_REQUIRED,
            technicalStatus: DisplayStatus.ACTION_REQUIRED,
            status: DisplayStatus.ACTION_REQUIRED,
            rawStatus: order.status || 'unknown',
            phase: OrderPhase.IN_QUEUE,
            orderDate: order.orderDate || new Date().toISOString(),
            characterHash: order.characterHash,
            reviewStages: order.reviewStages,
            customerApprovalStatus: order.customerApprovalStatus ?? null,
            hasFlags: order.hasFlags ?? false,
            flags: order.flags || {},
            revisionCount: typeof order.revisionCount === 'number' ? order.revisionCount : 0,
            errors: [DisplayStatus.ACTION_REQUIRED],
            lifecycle_status: order.lifecycle_status || 'active',
          };
        }
      })
      .filter((item): item is OrderListItem => item !== null && item !== undefined);

    const lifecycleCounts = orderListItems.reduce((acc, order) => {
      const status = order.lifecycle_status || 'undefined';
      acc[status] = (acc[status] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    console.log(`[Orders Page] Loaded ${orderListItems.length} orders. Lifecycle distribution:`, lifecycleCounts);

    return orderListItems;
  }, []);

  const fetchActiveOrders = useCallback(async (isRefresh = false) => {
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }

    try {
      const response = await fetch('/api/orders');
      if (!response.ok) {
        throw new Error('Failed to fetch orders');
      }
      const data: Order[] = await response.json();
      setOrders(mapOrderListItems(data));
      setLoadError(false);
      setHasLoaded(true);
    } catch (error) {
      console.error('Error fetching orders:', error);
      setLoadError(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [mapOrderListItems]);

  const fetchArchivedOrders = useCallback(async () => {
    setArchivedLoading(true);

    try {
      const response = await fetch('/api/orders?include_archived=true');
      if (!response.ok) {
        throw new Error('Failed to fetch archived orders');
      }

      const data: Order[] = await response.json();
      const archivedOnly = mapOrderListItems(data).filter(
        (order) => order.lifecycle_status === 'archived'
      );

      setArchivedOrders(archivedOnly);
      setArchivedLoaded(true);
      setArchiveError(false);
    } catch (error) {
      console.error('Error fetching archived orders:', error);
      setArchiveError(true);
    } finally {
      setArchivedLoading(false);
    }
  }, [mapOrderListItems]);

  useEffect(() => {
    fetchActiveOrders();
  }, [fetchActiveOrders]);

  const handleRefresh = () => {
    fetchActiveOrders(true);
    if (archivedLoaded) {
      fetchArchivedOrders();
    }
  };

  const handleOrderClick = (orderId: string) => {
    router.push('/orders/' + encodeURIComponent(orderId));
  };

  const handleArchiveOrder = async (orderId: string) => {
    try {
      const response = await fetch(`/api/admin/orders/${orderId}/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'manual' }),
      });

      if (!response.ok) {
        throw new Error('Failed to archive order');
      }

      console.log(`[Orders Page] Archived order ${orderId}`);
      handleRefresh();
    } catch (error) {
      console.error('Error archiving order:', error);
      alert('Failed to archive order. Please try again.');
    }
  };

  const ordersByPhase = groupOrdersByPhase(orders);

  // Separate active orders from recently delivered and archived
  const activeOrders = orders.filter(
    (o) => o.lifecycle_status !== 'recently_delivered' && o.lifecycle_status !== 'archived'
  );
  const recentlyDeliveredOrders = ordersByPhase[OrderPhase.RECENTLY_DELIVERED] || [];
  const archivedPhaseOrders = archivedLoaded ? archivedOrders : [];

  const filteredOrders = activeOrders.filter((order) => {
    if (view === 'customer') return order.workflowStatus === DisplayStatus.AWAITING_CUSTOMER;
    if (view === 'print') return order.workflowStatus === DisplayStatus.READY_TO_PRINT;
    return !selectedPhase || selectedPhase === order.phase;
  });

  if (loading) {
    return (
      <div className="flex min-h-40 items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto"></div>
          <p className="mt-4 text-gray-600">Loading orders...</p>
        </div>
      </div>
    );
  }

  if (loadError && !hasLoaded) return <section className="rounded-xl border border-gray-200 bg-white p-6">
    <h2 className="text-xl font-semibold">Orders could not be loaded</h2>
    <p role="alert" className="my-4">Check your connection and try again.</p>
    <button onClick={() => fetchActiveOrders()} className="underline text-blue-700 focus-visible:outline-2">Retry loading orders</button>
  </section>;

  return (
    <section aria-label="Order list">
        {loadError && <p role="alert" className="mb-4">Orders could not be refreshed. Showing the last loaded results. <button onClick={() => fetchActiveOrders(true)} className="underline">Retry refresh</button></p>}
        {archiveError && <p role="alert" className="mb-4">Archived orders could not be loaded. <button onClick={() => fetchArchivedOrders()} className="underline">Retry archived orders</button></p>}
        <OrdersTable
          orders={filteredOrders}
          onOrderClick={handleOrderClick}
          onArchiveOrder={handleArchiveOrder}
          toolbarActions={<>
            {view === 'all' && <select aria-label="Filter by phase" className="min-h-11 min-w-0 rounded-lg border border-gray-200 bg-white px-3 text-sm" value={selectedPhase ?? ''}
              onChange={(event) => setSelectedPhase(ACTIVE_PHASE_ORDER.find((phase) => phase === event.target.value) ?? null)}>
              <option value="">Phase</option>
              {ACTIVE_PHASE_ORDER.filter((phase) => phase !== OrderPhase.RECENTLY_DELIVERED).map((phase) => (
                <option key={phase} value={phase}>{PhaseLabels[phase]}</option>
              ))}
            </select>}
            <button type="button" onClick={handleRefresh} disabled={refreshing || loading}
              className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-gray-200 bg-white px-3 text-sm font-semibold hover:bg-gray-100 disabled:opacity-50">
              <RefreshCw size={15} aria-hidden="true" className={refreshing ? 'animate-spin' : undefined} /> <span className="sr-only md:not-sr-only">Refresh</span>
            </button>
          </>}
        />

        {view === 'all' && <>
        {/* Recently Delivered Section (collapsible) */}
        {recentlyDeliveredOrders.length > 0 && (
          <div className="mt-8">
            <button
              onClick={() => setShowRecentlyDelivered(!showRecentlyDelivered)}
              className="w-full flex items-center justify-between px-4 py-3 bg-teal-50 border border-teal-200 rounded-lg hover:bg-teal-100 transition-colors"
            >
              <div className="flex items-center space-x-2">
                <span className="text-lg">📦</span>
                <span className="font-medium text-teal-700">Recently Delivered</span>
                <span className="text-sm text-teal-600">({recentlyDeliveredOrders.length})</span>
              </div>
              {showRecentlyDelivered ? (
                <ChevronUp className="h-5 w-5 text-teal-600" />
              ) : (
                <ChevronDown className="h-5 w-5 text-teal-600" />
              )}
            </button>
            {showRecentlyDelivered && (
              <div className="mt-2 bg-white rounded-lg border border-gray-200 divide-y divide-gray-100">
                {recentlyDeliveredOrders.map((order) => (
                  <div
                    key={order.orderId}
                    className="flex items-center justify-between gap-2 px-4 py-3"
                  >
                    <Link href={'/orders/' + encodeURIComponent(order.orderId)} className="min-w-0 flex-1 rounded py-1 hover:underline">
                      <div className="flex items-center space-x-2">
                        <span className="text-sm font-medium text-gray-900">
                          {order.firstName} {order.lastName}
                        </span>
                        <span className="text-xs text-gray-500">({order.orderId})</span>
                        <SiblingCountBadge
                          isSibling={order.isSibling}
                          totalSiblings={order.totalSiblings}
                        />
                      </div>
                      <div className="mt-1 whitespace-nowrap text-xs text-gray-500">
                        {formatDate(order.orderDate)}
                      </div>
                    </Link>
                    <button
                      type="button"
                      onClick={() => handleArchiveOrder(order.orderId)}
                      className="ml-4 px-3 py-1 text-xs rounded border border-gray-300 text-gray-600 hover:bg-gray-100 flex items-center space-x-1"
                    >
                      <Archive className="h-3 w-3" />
                      <span>Archive</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Archived Orders Section (collapsible) */}
        <div className="mt-4">
            <button
              onClick={() => {
                const next = !showArchived;
                setShowArchived(next);
                if (next && !archivedLoaded && !archivedLoading) {
                  void fetchArchivedOrders();
                }
              }}
              className="w-full flex items-center justify-between px-4 py-3 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 transition-colors"
            >
              <div className="flex items-center space-x-2">
                <span className="text-lg">🗄️</span>
                <span className="font-medium text-slate-600">Archived</span>
                {archivedLoaded && (
                  <span className="text-sm text-slate-500">({archivedPhaseOrders.length})</span>
                )}
              </div>
              {showArchived ? (
                <ChevronUp className="h-5 w-5 text-slate-500" />
              ) : (
                <ChevronDown className="h-5 w-5 text-slate-500" />
              )}
            </button>
            {showArchived && archivedLoading && (
              <div className="mt-2 bg-white rounded-lg border border-gray-200 px-6 py-4 text-sm text-gray-500">
                Loading archived orders...
              </div>
            )}
            {showArchived && archivedLoaded && archivedPhaseOrders.length === 0 && (
              <div className="mt-2 bg-white rounded-lg border border-gray-200 px-6 py-4 text-sm text-gray-500">
                No archived orders found.
              </div>
            )}
            {showArchived && archivedLoaded && archivedPhaseOrders.length > 0 && (
              <div className="mt-2 bg-white rounded-lg border border-gray-200 divide-y divide-gray-100">
                {archivedPhaseOrders.map((order) => (
                  <Link key={order.orderId} href={'/orders/' + encodeURIComponent(order.orderId)}
                    className="block px-4 py-3 [overflow-wrap:anywhere] hover:bg-gray-50">
                    <div className="flex items-center space-x-2">
                      <span className="text-sm font-medium text-gray-500">
                        {order.firstName} {order.lastName}
                      </span>
                      <span className="text-xs text-gray-400">({order.orderId})</span>
                      <SiblingCountBadge
                        isSibling={order.isSibling}
                        totalSiblings={order.totalSiblings}
                      />
                    </div>
                    <div className="mt-1 whitespace-nowrap text-xs text-gray-400">
                      {formatDate(order.orderDate)}
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </div>
        </>}
    </section>
  );
}
