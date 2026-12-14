'use client';

import { type ReactNode, useState } from 'react';
import { OrderListItem } from '@/types/order';
import { DualStatusBadge } from '@/components/ui/dual-status-badge';
import { FlaggedBadge } from '@/components/ui/flagged-badge';
import { ReprintBadge } from '@/components/ui/reprint-badge';
import { SiblingCountBadge } from '@/components/ui/sibling-count-badge';
import { formatDate } from '@/lib/utils';
import { getActiveStageFlagCount } from '@/lib/review-state';
import { DisplayStatus } from '@/constants/statuses';
import { Search, Archive, Loader2 } from 'lucide-react';

interface OrdersTableProps {
  orders: OrderListItem[];
  toolbarActions: ReactNode;
  onOrderClick: (orderId: string) => void;
  archiving?: ReadonlySet<string>;
  onArchiveOrder?: (order: OrderListItem) => void;
}

export function OrdersTable({ orders, onOrderClick, onArchiveOrder, archiving, toolbarActions }: OrdersTableProps) {
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | DisplayStatus>('all');
  const [platformFilter, setPlatformFilter] = useState('all');

  const filteredOrders = orders.filter(order => {
    const matchesSearch = 
      order.orderId.toLowerCase().includes(searchTerm.toLowerCase()) ||
      order.firstName.toLowerCase().includes(searchTerm.toLowerCase()) ||
      order.lastName.toLowerCase().includes(searchTerm.toLowerCase()) ||
      order.platform.toLowerCase().includes(searchTerm.toLowerCase()) ||
      (order.characterHash && order.characterHash.toLowerCase().includes(searchTerm.toLowerCase()));
    
    const matchesStatus = statusFilter === 'all' || order.workflowStatus === statusFilter;
    const matchesPlatform = platformFilter === 'all' || order.platform === platformFilter;
    
    return matchesSearch && matchesStatus && matchesPlatform;
  });

  const statusOptions: { value: DisplayStatus; label: string }[] = [
    { value: DisplayStatus.IN_QUEUE, label: 'In Queue' },
    { value: DisplayStatus.REVIEW_POSES, label: 'Review Poses' },
    { value: DisplayStatus.REVIEW_BACKGROUNDS, label: 'Review Backgrounds' },
    { value: DisplayStatus.REVIEW_PAGES, label: 'Review Pages' },
    { value: DisplayStatus.PROOF_READY, label: 'Proof Ready' },
    { value: DisplayStatus.AWAITING_CUSTOMER, label: 'Awaiting Customer' },
    { value: DisplayStatus.NEEDS_REVISION, label: 'Needs Revision' },
    { value: DisplayStatus.READY_TO_PRINT, label: 'Ready to Print' },
    { value: DisplayStatus.PRINTING, label: 'Printing' },
    { value: DisplayStatus.SHIPPED, label: 'Shipped' },
    { value: DisplayStatus.DELIVERED, label: 'Delivered' },
    { value: DisplayStatus.ACTION_REQUIRED, label: 'Action Required' },
    { value: DisplayStatus.CANCELLED, label: 'Cancelled' },
  ];

  return (
    <div className="space-y-4">
      {/* Search and Filters */}
      <div className="admin-order-toolbar">
        <div className="relative min-w-0">
          <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 h-4 w-4" />
          <input
            type="search"
            aria-label="Search orders"
            placeholder="Search"
            title="Search by order ID, character hash, name, or platform"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="min-h-11 w-full bg-white pl-10 pr-4 py-2 border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent placeholder:text-gray-600 text-gray-900"
          />
        </div>
        
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as 'all' | DisplayStatus)}
          className="min-h-11 w-full min-w-0 bg-white px-3 py-2 border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-700"
          aria-label="Filter by status"
        >
          <option value="all">Status</option>
          {statusOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>

        <select
          value={platformFilter}
          onChange={(e) => setPlatformFilter(e.target.value)}
          className="min-h-11 w-full min-w-0 bg-white px-3 py-2 border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-700"
          aria-label="Filter by platform"
        >
          <option value="all">Platform</option>
          <option value="amazon">Amazon</option>
          <option value="d2c">D2C (Website)</option>
          <option value="etsy">Etsy</option>
        </select>
        {toolbarActions}
      </div>
      <p className="text-sm text-gray-600" aria-live="polite">
        {filteredOrders.length} {filteredOrders.length === 1 ? 'order' : 'orders'} in this view
      </p>

      <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
        <div className="admin-order-row admin-order-labels" aria-hidden="true">
          <span>Order</span><span>Status</span><span>Order date</span><span>Actions</span>
        </div>
        {filteredOrders.map((order) => {
          const flagCount = getActiveStageFlagCount(order);
          return (
            <div key={order.orderId} className="admin-order-row">
              <div className="min-w-0">
                <button type="button" onClick={() => onOrderClick(order.orderId)}
                  className="min-h-11 max-w-full text-left font-semibold text-[var(--admin-accent)] [overflow-wrap:anywhere] hover:underline"
                  aria-label={'Open order ' + order.orderId}>
                  {[order.firstName, order.lastName].filter(Boolean).join(' ') || order.orderId}
                </button>
                <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
                  <span className="[overflow-wrap:anywhere]">{order.orderId}</span><span className="capitalize">{order.platform}</span>
                  <SiblingCountBadge isSibling={order.isSibling} totalSiblings={order.totalSiblings} />
                </div>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <DualStatusBadge className="max-w-full flex-wrap" workflowStatus={order.workflowStatus} technicalStatus={order.technicalStatus}
                  revisionCount={order.revisionCount} errors={order.errors} />
                <ReprintBadge count={order.reprintCount ?? 0} reason={order.reprintReason} note={order.reprintNote} />
                {flagCount > 0 && <FlaggedBadge count={flagCount} />}
              </div>
              <div className="admin-order-date text-sm text-gray-600">{formatDate(order.orderDate)}</div>
              {onArchiveOrder && order.archiveRowId && (
                <button type="button" onClick={() => onArchiveOrder(order)}
                  disabled={archiving?.has(order.orderId)} aria-busy={archiving?.has(order.orderId)}
                  className="admin-archive-button inline-flex h-11 w-11 items-center justify-center rounded-lg text-gray-600 hover:bg-gray-100"
                  title={archiving?.has(order.orderId) ? 'Archiving…' : 'Archive'}
                  aria-label={(archiving?.has(order.orderId) ? 'Archiving order ' : 'Archive order ') + order.orderId}>
                  {archiving?.has(order.orderId)
                    ? <Loader2 size={18} className="animate-spin" aria-hidden="true" />
                    : <Archive size={16} aria-hidden="true" />}
                </button>
              )}
            </div>
          );
        })}
        {filteredOrders.length === 0 && (
          <p className="px-4 py-10 text-center text-gray-600">No orders match this view.</p>
        )}
      </div>
    </div>
  );
}
