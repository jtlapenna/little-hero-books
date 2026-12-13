/**
 * Order Lifecycle Management
 * 
 * Handles automatic lifecycle transitions and archiving:
 * - Active → Recently Delivered (when shipped + X days elapsed)
 * - Recently Delivered → Archived (after 15 days)
 * - Cancelled/Rejected → Archived (after 7 days)
 * 
 * @see docs/_ongoing-issues-list/15-order-archiving-and-lifecycle-management.md
 */

import { SupabaseClient } from '@supabase/supabase-js';

// Total turnaround assumptions by shipping tier (business days from print submission/start of production).
// Purpose: move orders to recently_delivered based on the advertised delivery window, not only carrier scan time.
const DELIVERY_WINDOW_BUSINESS_DAYS: Record<string, { min: number; max: number }> = {
  EXPRESS: { min: 5, max: 7 },
  EXPEDITED: { min: 6, max: 8 },
  GROUND: { min: 9, max: 11 },
  GROUND_HD: { min: 9, max: 11 },
  PRIORITY_MAIL: { min: 9, max: 11 },
  MAIL: { min: 11, max: 13 },
};

// How long orders stay in "recently_delivered" before archiving
const RECENTLY_DELIVERED_RETENTION_DAYS = 15;

// How long after cancellation before auto-archiving
const CANCELLED_ARCHIVE_DAYS = 7;

// Archive reason types
export type ArchiveReason = 'manual' | 'auto_delivered' | 'auto_cancelled';

// Result from processing lifecycle
export interface LifecycleResult {
  markedDelivered: number;
  archived: number;
  errors: string[];
}

/**
 * Add days to a date
 */
function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

/**
 * Subtract days from a date
 */
function subDays(date: Date, days: number): Date {
  return addDays(date, -days);
}

/**
 * Get assumed delivery days for a shipping level
 */
export function getDeliveryDaysForShippingLevel(level: string | null | undefined): number {
  if (!level) return DELIVERY_WINDOW_BUSINESS_DAYS.MAIL.max;
  const normalized = level.toUpperCase().replace(/[^A-Z_]/g, '');
  return DELIVERY_WINDOW_BUSINESS_DAYS[normalized]?.max ?? DELIVERY_WINDOW_BUSINESS_DAYS.MAIL.max;
}

function addBusinessDays(date: Date, days: number): Date {
  const result = new Date(date);
  let remaining = Math.max(0, days);
  while (remaining > 0) {
    result.setDate(result.getDate() + 1);
    const day = result.getDay();
    if (day !== 0 && day !== 6) remaining--;
  }
  return result;
}

function resolveLifecycleShippingLevel(order: {
  shipping_tier?: string | null;
  shipping_tier_resolved?: string | null;
  amazon_shipment_service_level?: string | null;
}): string {
  const raw =
    order.shipping_tier_resolved ||
    order.shipping_tier ||
    order.amazon_shipment_service_level ||
    'MAIL';

  const normalized = String(raw).toUpperCase().replace(/[^A-Z_]/g, '_');
  if (normalized === 'GROUND_HOME') return 'GROUND_HD';
  return normalized;
}

function resolveLifecycleAnchorAt(order: {
  print_submitted_at?: string | null;
  print_fulfillment_started_at?: string | null;
  shipped_at?: string | null;
  updated_at?: string | null;
}): string | null {
  return (
    order.print_submitted_at ||
    order.print_fulfillment_started_at ||
    order.shipped_at ||
    order.updated_at ||
    null
  );
}

function calculateAssumedDeliveredAt(order: {
  shipping_tier?: string | null;
  shipping_tier_resolved?: string | null;
  amazon_shipment_service_level?: string | null;
  print_submitted_at?: string | null;
  print_fulfillment_started_at?: string | null;
  shipped_at?: string | null;
  updated_at?: string | null;
}): string | null {
  const anchorAt = resolveLifecycleAnchorAt(order);
  if (!anchorAt) return null;

  const anchorDate = new Date(anchorAt);
  if (Number.isNaN(anchorDate.getTime())) return null;

  const level = resolveLifecycleShippingLevel(order);
  const businessDays = getDeliveryDaysForShippingLevel(level);
  return addBusinessDays(anchorDate, businessDays).toISOString();
}

// Apply the delivery date only to the exact snapshot whose eligibility we checked.
// A newer import can reuse the book ID even within one cron run.
async function markDelivered(
  db: SupabaseClient,
  order: { id: number; updated_at: string | null; print_provider?: string },
  deliveredAt: string,
) {
  let patch = db.from('orders')
    .update({ lifecycle_status: 'recently_delivered', assumed_delivered_at: deliveredAt })
    .eq('id', order.id);
  patch = order.updated_at == null ? patch.is('updated_at', null) : patch.eq('updated_at', order.updated_at);
  patch = order.print_provider === 'gelato'
    ? patch.eq('gelato_status', 'delivered')
    : patch.or('lifecycle_status.eq.active,lifecycle_status.is.null');
  const { data, error } = await patch.select('id,updated_at').maybeSingle();
  return !error && data?.id === order.id ? data : null;
}

/**
 * Process order lifecycle transitions
 * Called by cron router daily
 */
export async function processOrderLifecycle(supabase: SupabaseClient): Promise<LifecycleResult> {
  const now = new Date();
  const result: LifecycleResult = { markedDelivered: 0, archived: 0, errors: [] };

  try {
    const { data: gelatoOrders, error } = await supabase.from('orders').select('*').eq('print_provider', 'gelato').in('gelato_status', ['delivered', 'canceled']);
    if (error) result.errors.push('Gelato lifecycle lookup failed');
    else for (const order of gelatoOrders ?? []) {
      if (order.gelato_order_type !== 'order' || order.gelato_action_reason || !order.gelato_updated_at) continue;
      const acceptedAt = new Date(order.gelato_updated_at);
      if (!Number.isFinite(acceptedAt.getTime())) continue;
      if (order.gelato_status === 'delivered' && order.lifecycle_status !== 'recently_delivered') {
        const saved = await markDelivered(supabase, order, acceptedAt.toISOString());
        if (!saved) {
          result.errors.push('Gelato delivered projection failed or order changed');
          continue;
        }
        result.markedDelivered++;
        order.updated_at = saved.updated_at;
      }
      const retention = order.gelato_status === 'delivered' ? RECENTLY_DELIVERED_RETENTION_DAYS : CANCELLED_ARCHIVE_DAYS;
      if (now >= addDays(acceptedAt, retention)) {
        try { await archiveOrder(supabase, order, order.gelato_status === 'delivered' ? 'auto_delivered' : 'auto_cancelled'); result.archived++; }
        catch { result.errors.push('Gelato archive requires resolved group and notifications'); }
      }
    }
  } catch { result.errors.push('Gelato lifecycle processing failed'); }

  // 1a. DELIVERED orders without shipped_at — Lulu says delivered but webhook never set shipped_at.
  //     Transition immediately; use updated_at as best-guess delivery date.
  try {
    const { data: deliveredNoShip, error: deliveredNoShipErr } = await supabase
      .from('orders')
      .select('id, orderId, updated_at, print_provider')
      .eq('lulu_status', 'DELIVERED')
      .or('lifecycle_status.eq.active,lifecycle_status.is.null')
      .is('shipped_at', null);

    if (deliveredNoShipErr) {
      result.errors.push(`Fetch delivered-no-shipped: ${deliveredNoShipErr.message}`);
    } else if (deliveredNoShip) {
      for (const order of deliveredNoShip) {
        if (order.print_provider === 'gelato') continue;
        const deliveredAt = order.updated_at || now.toISOString();
        if (!await markDelivered(supabase, order, deliveredAt)) {
          result.errors.push(`Delivery update failed or order changed for ${order.orderId}`);
        } else {
          result.markedDelivered++;
        }
      }
    }
  } catch (err: any) {
    result.errors.push(`Delivered-no-shipped processing: ${err.message}`);
  }

  // 1b. Completed shipped/delivered orders — use explicit delivery signals or the tier-based business-day window.
  try {
    const { data: shippedOrders, error: shippedError } = await supabase
      .from('orders')
      .select('id, orderId, print_provider, lulu_status, delivered_at, shipped_at, print_submitted_at, print_fulfillment_started_at, shipping_tier, shipping_tier_resolved, amazon_shipment_service_level, updated_at')
      .in('lulu_status', ['SHIPPED', 'DELIVERED'])
      .or('lifecycle_status.eq.active,lifecycle_status.is.null')
      .or('shipped_at.not.is.null,print_submitted_at.not.is.null,print_fulfillment_started_at.not.is.null,delivered_at.not.is.null');

    if (shippedError) {
      result.errors.push(`Fetch shipped orders: ${shippedError.message}`);
    } else if (shippedOrders) {
      for (const order of shippedOrders) {
        if (order.print_provider === 'gelato') continue;
        // Purpose: if we have any explicit delivery signal, move immediately.
        if (order.lulu_status === 'DELIVERED' || order.delivered_at) {
          const deliveredAt = order.delivered_at || order.updated_at || now.toISOString();
          if (!await markDelivered(supabase, order, deliveredAt)) {
            result.errors.push(`Delivery update failed or order changed for ${order.orderId}`);
          } else {
            result.markedDelivered++;
          }
          continue;
        }

        const assumedDeliveredAt = calculateAssumedDeliveredAt(order);
        if (!assumedDeliveredAt) continue;
        const assumedDeliveryDate = new Date(assumedDeliveredAt);

        if (now >= assumedDeliveryDate) {
          if (!await markDelivered(supabase, order, assumedDeliveredAt)) {
            result.errors.push(`Delivery update failed or order changed for ${order.orderId}`);
          } else {
            result.markedDelivered++;
          }
        }
      }
    }
  } catch (err: any) {
    result.errors.push(`Shipped orders processing: ${err.message}`);
  }

  // 2. Archive "recently_delivered" orders after retention period
  try {
    const cutoffDelivered = subDays(now, RECENTLY_DELIVERED_RETENTION_DAYS).toISOString();
    const { data: deliveredOrders, error: deliveredError } = await supabase
      .from('orders')
      .select('*')
      .eq('lifecycle_status', 'recently_delivered')
      .lt('assumed_delivered_at', cutoffDelivered);

    if (deliveredError) {
      result.errors.push(`Fetch delivered orders: ${deliveredError.message}`);
    } else if (deliveredOrders) {
      for (const order of deliveredOrders) {
        if (order.print_provider === 'gelato') continue;
        try {
          await archiveOrder(supabase, order, 'auto_delivered');
          result.archived++;
        } catch (err: any) {
          result.errors.push(`Archive delivered ${order.orderId}: ${err.message}`);
        }
      }
    }
  } catch (err: any) {
    result.errors.push(`Delivered orders archiving: ${err.message}`);
  }

  // 3. Archive cancelled/rejected orders after waiting period
  try {
    const cutoffCancelled = subDays(now, CANCELLED_ARCHIVE_DAYS).toISOString();
    const { data: cancelledOrders, error: cancelledError } = await supabase
      .from('orders')
      .select('*')
      .in('lulu_status', ['CANCELED', 'REJECTED'])
      .lt('updated_at', cutoffCancelled)
      .or('lifecycle_status.eq.active,lifecycle_status.is.null');

    if (cancelledError) {
      result.errors.push(`Fetch cancelled orders: ${cancelledError.message}`);
    } else if (cancelledOrders) {
      for (const order of cancelledOrders) {
        if (order.print_provider === 'gelato') continue;
        try {
          await archiveOrder(supabase, order, 'auto_cancelled');
          result.archived++;
        } catch (err: any) {
          result.errors.push(`Archive cancelled ${order.orderId}: ${err.message}`);
        }
      }
    }
  } catch (err: any) {
    result.errors.push(`Cancelled orders archiving: ${err.message}`);
  }

  return result;
}

export class ArchiveConflict extends Error {}

export function isArchiveRowId(value: unknown): value is number {
  // public.orders.id and the RPC argument are PostgreSQL integers.
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

// The cron worker already has a snapshot. Reject reimports and rows updated
// since the worker checked the retention window.
export async function archiveOrder(
  supabase: SupabaseClient,
  order: Record<string, any>,
  reason: ArchiveReason,
  archivedBy?: string
): Promise<void> {
  if (!isArchiveRowId(order.id)) throw new ArchiveConflict('Missing order row ID.');
  await archiveOrderById(supabase, order.orderId, order.id, reason, archivedBy, order.updated_at);
}

export async function archiveOrderById(
  supabase: SupabaseClient,
  orderId: string,
  rowId: number,
  reason: ArchiveReason,
  archivedBy?: string,
  updatedAt?: string
): Promise<{ archivedAt: string }> {
  if (!orderId) throw new ArchiveConflict('Missing book ID.');
  if (!isArchiveRowId(rowId)) throw new ArchiveConflict('Refresh orders before archiving.');
  const { data, error } = await supabase.rpc('archive_order_version', {
    p_order_id: orderId,
    p_row_id: rowId,
    p_reason: reason,
    p_actor: archivedBy ?? null,
    p_updated_at: updatedAt ?? null,
  });
  if (error) {
    if (error.message.includes('unresolved Gelato print item')) {
      throw new ArchiveConflict('Resolve the Gelato print job before archiving this book.');
    }
    if (error.message.includes('Gelato root busy')) {
      throw new ArchiveConflict('Gelato is updating this book. Try again in a moment.');
    }
    throw new Error(`Unable to confirm archive (${error.code || 'connection error'}).`);
  }
  if (data?.status === 'changed') throw new ArchiveConflict('This order changed. Refresh orders before archiving.');
  if (!['archived', 'already_archived'].includes(data?.status) || !data.archivedAt) {
    throw new Error('Unable to confirm archive.');
  }
  return { archivedAt: data.archivedAt };
}

/**
 * Bulk archive orders
 * Used by "Archive All" functionality
 */
export async function archiveOrdersBulk(
  supabase: SupabaseClient,
  selections: { orderId: string; rowId: number }[],
  archivedBy?: string
): Promise<{ archived: number; errors: string[] }> {
  const result = { archived: 0, errors: [] as string[] };

  for (const { orderId, rowId } of selections) {
    try {
      await archiveOrderById(supabase, orderId, rowId, 'manual', archivedBy);
      result.archived++;
    } catch (err: any) {
      result.errors.push(`${orderId}: ${err.message}`);
    }
  }

  return result;
}

/**
 * Get archived orders with pagination and search
 * Returns orders with order_data expanded for compatibility
 */
export async function getArchivedOrders(
  supabase: SupabaseClient,
  options: {
    page?: number;
    limit?: number;
    search?: string;
  } = {}
): Promise<{ orders: any[]; total: number; page: number; limit: number }> {
  const { page = 1, limit = 50, search } = options;
  const offset = (page - 1) * limit;

  let query = supabase
    .from('archived_orders')
    .select('*', { count: 'exact' })
    .order('archived_at', { ascending: false })
    .range(offset, offset + limit - 1);

  // Add search filter on indexed columns
  if (search && search.trim()) {
    const searchTerm = `%${search.trim()}%`;
    query = query.or(
      `order_id.ilike.${searchTerm},amazon_order_id.ilike.${searchTerm},customer_email.ilike.${searchTerm}`
    );
  }

  const { data, error, count } = await query;

  if (error) {
    throw new Error(`Failed to fetch archived orders: ${error.message}`);
  }

  // Expand order_data for each archived order so it looks like a regular order
  const expandedOrders = (data || []).map((archived: any) => ({
    ...archived.order_data,
    // Add archive metadata
    archived_at: archived.archived_at,
    archive_reason: archived.archive_reason,
    archived_by: archived.archived_by,
    lifecycle_status: 'archived',
  }));

  return {
    orders: expandedOrders,
    total: count || 0,
    page,
    limit,
  };
}

/**
 * Get a single archived order by ID
 * Returns the archived order with order_data expanded, or null if not found
 */
export async function getArchivedOrderById(
  supabase: SupabaseClient,
  orderId: string
): Promise<any | null> {
  const trimmedId = orderId.trim();
  
  // Try to find by order_id or amazon_order_id
  const { data, error } = await supabase
    .from('archived_orders')
    .select('*')
    .or(`order_id.eq.${trimmedId},amazon_order_id.eq.${trimmedId}`)
    .limit(1)
    .single();

  if (error) {
    // PGRST116 = no rows found, which is expected when order doesn't exist
    if (error.code === 'PGRST116') {
      return null;
    }
    console.warn(`[getArchivedOrderById] Error fetching archived order ${orderId}:`, error);
    return null;
  }

  if (!data) {
    return null;
  }

  // Expand order_data and add archive metadata
  return {
    ...data.order_data,
    archived_at: data.archived_at,
    archive_reason: data.archive_reason,
    archived_by: data.archived_by,
    lifecycle_status: 'archived',
  };
}
