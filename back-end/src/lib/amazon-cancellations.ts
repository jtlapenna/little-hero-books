/**
 * Amazon cancellations. The router records them on open orders, and every reminder asks Amazon
 * about its own order first, so a cancellation made since the last sync is still caught.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { callSellingPartnerApi, getAccessToken, getAmazonSpApiConfig, resolveAmazonOrderId } from '@/lib/amazon-sp-api';
import { AMAZON_CANCELLED_MARKER, CANCELLED_EXECUTION_STATUS, isCancelledOrder, readProductInfo } from '@/lib/order-cancellation';

const LOOKBACK_DAYS = 60;
const MAX_PAGES = 10;

async function amazonGet(path: string, query: Record<string, string>) {
  const loaded = getAmazonSpApiConfig();
  if (!loaded.ok) throw new Error('Amazon is not configured');
  const config = loaded.config;
  const accessToken = await getAccessToken(config, { safeLogging: true });
  const response = await callSellingPartnerApi({
    method: 'GET', path, accessToken, config, safeLogging: true,
    query: { MarketplaceIds: config.marketplaceId || 'ATVPDKIKX0DER', ...query },
  }) as { payload?: Record<string, any> };
  if (!response.payload) throw new Error('Amazon returned no order data');
  return response.payload;
}

/** Throws when Amazon cannot say, so callers can hold the message rather than guess. */
export async function isCancelledInAmazon(amazonOrderId: string): Promise<boolean> {
  const payload = await amazonGet(`/orders/v0/orders/${encodeURIComponent(amazonOrderId)}`, {});
  if (typeof payload.OrderStatus !== 'string') throw new Error('Amazon returned no order status');
  return payload.OrderStatus === 'Canceled';
}

export async function listCancelledAmazonOrderIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  let query: Record<string, string> = { LastUpdatedAfter: since, OrderStatuses: 'Canceled' };
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const payload = await amazonGet('/orders/v0/orders', query);
    for (const order of payload.Orders ?? []) {
      if (order?.AmazonOrderId && order.OrderStatus === 'Canceled') ids.add(String(order.AmazonOrderId));
    }
    if (!payload.NextToken) return ids;
    query = { NextToken: String(payload.NextToken) };
  }
  throw new Error('Too many cancelled orders to read in one run');
}

export async function markOrderCancelled(supabase: SupabaseClient, row: Record<string, any>): Promise<void> {
  const now = new Date().toISOString();
  const info = readProductInfo(row.product_info) ?? (row.product_info == null ? {} : null);
  const marked = info && { ...info, [AMAZON_CANCELLED_MARKER]: now };
  let update = supabase.from('orders').update({
    status: 'cancelled',
    execution_status: CANCELLED_EXECUTION_STATUS,
    // Keep the stored shape, and leave a shape we do not understand alone.
    ...(marked ? { product_info: typeof row.product_info === 'string' ? JSON.stringify(marked) : marked } : {}),
    updated_at: now,
  }).eq('id', row.id);
  if (row.updated_at) update = update.eq('updated_at', row.updated_at);
  const { data, error } = await update.select('id');
  if (error) throw new Error(`Could not record the cancellation: ${error.message}`);
  if (!data?.length) throw new Error('Order changed while recording the cancellation; the next run retries');
}

export async function syncAmazonCancellations(
  supabase: SupabaseClient,
  dependencies: { listCancelled?: typeof listCancelledAmazonOrderIds } = {},
): Promise<{ cancelled: string[]; atPrinter: string[]; errors: string[] }> {
  const result = { cancelled: [] as string[], atPrinter: [] as string[], errors: [] as string[] };
  const { data: rows, error } = await supabase.from('orders').select('*')
    .not('amazon_order_id', 'is', null)
    .is('shipped_at', null);
  if (error) {
    result.errors.push(`Read open orders: ${error.message}`);
    return result;
  }
  const open = (rows ?? []).filter(row => row.platform !== 'd2c' && !isCancelledOrder(row));
  if (!open.length) return result;

  const cancelledIds = await (dependencies.listCancelled ?? listCancelledAmazonOrderIds)();
  for (const row of open) {
    const amazonOrderId = resolveAmazonOrderId(row);
    if (!amazonOrderId || !cancelledIds.has(amazonOrderId)) continue;
    const orderId = String(row.orderId ?? row.order_id ?? row.id);
    // Cancelling in Amazon does not stop a book the printer already has. Noted before the write,
    // which the database refuses while an order is being handed to the printer (retried next run).
    if (row.gelato_status || row.lulu_status || row.print_submission_id) result.atPrinter.push(orderId);
    try {
      await markOrderCancelled(supabase, row);
      result.cancelled.push(orderId);
    } catch (err: any) {
      result.errors.push(`Order ${orderId}: ${err?.message ?? err}`);
    }
  }
  return result;
}
