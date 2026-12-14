/**
 * How a cancelled order is recorded. The marker sits in product_info because workflows rewrite
 * execution_status as jobs finish, and a cancelled order must stay cancelled.
 */
export const AMAZON_CANCELLED_MARKER = '_amazon_cancelled_at';
export const CANCELLED_EXECUTION_STATUS = 'cancelled';

export function readProductInfo(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null;
}

export function isCancelledOrder(row: unknown): boolean {
  if (!row || typeof row !== 'object') return false;
  const order = row as { execution_status?: unknown; product_info?: unknown };
  return order.execution_status === CANCELLED_EXECUTION_STATUS ||
    Boolean(readProductInfo(order.product_info)?.[AMAZON_CANCELLED_MARKER]);
}
