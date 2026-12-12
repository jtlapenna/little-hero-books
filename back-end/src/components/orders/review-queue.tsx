'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Order, OrderListItem } from '@/types/order';
import { DualStatusBadge } from '@/components/ui/dual-status-badge';
import { FlaggedBadge } from '@/components/ui/flagged-badge';
import { formatDate, formatPlatformName } from '@/lib/utils';
import { getOrderFlagSummary } from '@/lib/review-state';
import { OrderStatus } from '@/constants/statuses';
import { ArrowRight, Clock, AlertCircle, Search, ChevronDown, RefreshCw } from 'lucide-react';
import { buildOrderListItem } from '@/lib/status-display';
import { REVIEW_TABS, ReviewTabId, getOrdersForTab } from '@/lib/review-page-tabs';

export default function ReviewPage() {
  const router = useRouter();
  const [allOrders, setAllOrders] = useState<OrderListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ReviewTabId>('poses');
  const [searchTerm, setSearchTerm] = useState('');
  const [sortBy, setSortBy] = useState<'orderDate' | 'firstName' | 'lastName' | 'platform'>('orderDate');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');

  const fetchOrders = async (isRefresh = false) => {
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
      // Build order list items - we'll filter by tab later
      const orderListItems: OrderListItem[] = data
        .filter((order) => order.status !== OrderStatus.COMPLETED)
        .map((order) => buildOrderListItem(order));

      setAllOrders(orderListItems);
      setLoadError(null);
    } catch (error) {
      console.error('Error fetching orders:', error);
      setAllOrders([]);
      setLoadError('Unable to load real order data. Please refresh or check the backend/API.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    fetchOrders();
  }, []);

  const handleRefresh = () => {
    fetchOrders(true);
  };

  // Get orders for the active tab
  const tabOrders = getOrdersForTab(allOrders, activeTab);
  const activeTabConfig = REVIEW_TABS.find(tab => tab.id === activeTab);

  // Filter and sort orders for the active tab
  const filteredAndSortedOrders = tabOrders
    .filter(order => {
      const searchLower = searchTerm.toLowerCase();
      return (
        order.orderId.toLowerCase().includes(searchLower) ||
        order.firstName.toLowerCase().includes(searchLower) ||
        order.lastName.toLowerCase().includes(searchLower) ||
        order.platform.toLowerCase().includes(searchLower) ||
        (order.characterHash && order.characterHash.toLowerCase().includes(searchLower))
      );
    })
    .sort((a, b) => {
      let aValue: string | number;
      let bValue: string | number;

      switch (sortBy) {
        case 'orderDate':
          aValue = new Date(a.orderDate).getTime();
          bValue = new Date(b.orderDate).getTime();
          break;
        case 'firstName':
          aValue = a.firstName.toLowerCase();
          bValue = b.firstName.toLowerCase();
          break;
        case 'lastName':
          aValue = a.lastName.toLowerCase();
          bValue = b.lastName.toLowerCase();
          break;
        case 'platform':
          aValue = a.platform.toLowerCase();
          bValue = b.platform.toLowerCase();
          break;
        default:
          return 0;
      }

      if (sortOrder === 'asc') {
        return aValue < bValue ? -1 : aValue > bValue ? 1 : 0;
      } else {
        return aValue > bValue ? -1 : aValue < bValue ? 1 : 0;
      }
    });

  if (loading) {
    return (
      <div className="min-h-40 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto"></div>
          <p className="mt-4 text-gray-600">Loading pending reviews...</p>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="min-h-40 flex items-center justify-center px-4">
        <div className="w-full max-w-xl rounded-xl border border-red-200 bg-white p-8 shadow-sm">
          <div className="flex items-start gap-3">
            <AlertCircle className="mt-0.5 h-6 w-6 text-red-600" />
            <div className="flex-1">
              <h2 className="text-xl font-semibold">Unable to load review queue</h2>
              <p className="mt-2 text-sm text-gray-700">{loadError}</p>
              <div className="mt-6 flex gap-3">
                <button
                  onClick={handleRefresh}
                  disabled={refreshing}
                  className="inline-flex items-center rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <RefreshCw className={`mr-2 h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
                  Retry
                </button>
                <button
                  onClick={() => router.push('/')}
                  className="inline-flex items-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
                >
                  Back to Dashboard
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0">
      <div className="min-w-0">
        <div className="mb-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-xl font-semibold">Ready to review</h2>
              <p className="mt-2 text-gray-600">
                Orders requiring human review organized by stage
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                onClick={handleRefresh}
                disabled={refreshing || loading}
                className="px-4 py-2 rounded-lg text-sm font-medium transition-colors bg-white text-gray-700 border border-gray-300 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed flex items-center space-x-2"
                title="Refresh orders"
              >
                <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
              <span className="text-sm text-gray-500">
                {filteredAndSortedOrders.length} {filteredAndSortedOrders.length === 1 ? 'order' : 'orders'} in {activeTabConfig?.label || 'current tab'}
              </span>
            </div>
          </div>
        </div>

        {/* Tab Navigation */}
        <div className="mb-6 border-b border-gray-200">
          <nav className="flex gap-5 overflow-x-auto" aria-label="Review stages">
            {REVIEW_TABS.map((tab) => {
              const tabOrderCount = getOrdersForTab(allOrders, tab.id).length;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  className={`
                    py-4 px-1 border-b-2 font-medium text-sm transition-colors
                    ${isActive
                      ? 'border-blue-500 text-blue-600'
                      : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                    }
                  `}
                >
                  <div className="flex items-center space-x-2">
                    <span className="text-lg">{tab.icon}</span>
                    <span>{tab.label}</span>
                    {tabOrderCount > 0 && (
                      <span className={`
                        ml-2 px-2 py-0.5 rounded-full text-xs font-bold
                        ${isActive
                          ? 'bg-blue-100 text-blue-700'
                          : 'bg-gray-100 text-gray-600'
                        }
                      `}>
                        {tabOrderCount}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Search and Controls */}
        <div className="mb-6 space-y-4">
          <div className="flex items-center gap-2 sm:gap-4">
            {/* Search */}
            <div className="relative min-w-0 flex-1">
              <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 h-4 w-4" />
              <input
                type="text"
                aria-label="Search review orders"
                placeholder="Search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="min-h-11 w-full pl-10 pr-1 py-2 text-sm sm:pr-4 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent placeholder:text-gray-600 text-gray-900"
              />
            </div>

            {/* Sort Controls */}
            <div className="flex gap-2">
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as any)}
                className="min-h-11 px-1 py-2 text-sm sm:px-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-700"
                aria-label="Sort by"
              >
                <option value="orderDate">Order Date</option>
                <option value="firstName">First Name</option>
                <option value="lastName">Last Name</option>
                <option value="platform">Platform</option>
              </select>

              <button
                onClick={() => setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc')}
                className="px-3 py-2 border border-gray-300 rounded-lg hover:bg-gray-50 focus:ring-2 focus:ring-blue-500 focus:border-transparent flex items-center"
                aria-label={`Sort ${sortOrder === 'asc' ? 'descending' : 'ascending'}`}
                title={`Sort ${sortOrder === 'asc' ? 'descending' : 'ascending'}`}
              >
                <ChevronDown className={`h-4 w-4 transition-transform ${sortOrder === 'asc' ? 'rotate-180' : ''}`} />
              </button>
            </div>


          </div>
        </div>

        {filteredAndSortedOrders.length === 0 ? (
          <div className="text-center py-12">
            <div className="mx-auto h-12 w-12 text-gray-400">
              <AlertCircle className="h-12 w-12" />
            </div>
            <h3 className="mt-2 text-sm font-medium text-gray-900">
              {searchTerm ? 'No orders found' : `No orders in ${activeTabConfig?.label || 'this tab'}`}
            </h3>
            <p className="mt-1 text-sm text-gray-500">
              {searchTerm
                ? 'Try adjusting your search criteria.'
                : activeTabConfig?.description || 'No orders require review in this stage.'
              }
            </p>
            <div className="mt-6">
              {searchTerm ? (
                <button
                  onClick={() => setSearchTerm('')}
                  className="bg-gray-600 text-white px-4 py-2 rounded-lg hover:bg-gray-700 mr-2"
                >
                  Clear Search
                </button>
              ) : null}
              <button
                onClick={() => router.push('/orders')}
                className="bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700"
              >
                View All Orders
              </button>
            </div>
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
            {filteredAndSortedOrders.map((order) => {
              const flags = getOrderFlagSummary(order);
              const count = activeTab === 'poses' ? flags.preBria : activeTab === 'backgrounds' ? flags.postBria : activeTab === 'pages' ? flags.postPdf : flags.total;
              return (
                <Link key={order.orderId}
                  href={'/orders/' + encodeURIComponent(order.orderId) + (activeTab === 'secondary' ? '' : '?stage=' + activeTab)}
                  className="admin-review-row border-b border-gray-200 p-3 last:border-0 hover:bg-gray-50">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <div className="font-semibold">{order.firstName} {order.lastName}</div>
                    <small className="text-gray-600">{order.orderId} · {formatPlatformName(order.platform)}</small>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <DualStatusBadge className="max-w-full flex-wrap" workflowStatus={order.workflowStatus} technicalStatus={order.technicalStatus}
                      revisionCount={order.revisionCount} errors={order.errors} />
                    {count > 0 ? <FlaggedBadge count={count} /> : <small>{activeTabConfig?.getCardLabel(order)}</small>}
                  </div>
                  <span className="admin-review-date text-sm text-gray-600">{formatDate(order.orderDate)}</span>
                  <ArrowRight size={17} className="justify-self-end text-[var(--admin-accent)]" aria-hidden="true" />
                </Link>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
