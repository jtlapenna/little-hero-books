import { requireAdminAuth } from '@/lib/admin-auth';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { archiveOrdersBulk, isArchiveRowId } from '@/lib/order-lifecycle';

export const dynamic = 'force-dynamic';

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

/**
 * POST /api/admin/orders/archive-bulk
 * 
 * Archives multiple orders at once (e.g., "Archive All" for recently delivered).
 * 
 * Body: { orders: { orderId: string, rowId: number }[] }
 * 
 * Returns: { success: boolean, archived: number, errors: string[] }
 */
export async function POST(request: NextRequest) {
  const auth = await requireAdminAuth(request);
  if (!auth.ok) return auth.response;

  if (!supabaseUrl || !supabaseKey) {
    return NextResponse.json(
      { error: 'Supabase credentials not configured' },
      { status: 500 }
    );
  }

  // An ID-only request could archive a later reimport on retry. Reject the
  // entire malformed batch before writing anything.
  const body = await request.json().catch(() => null);
  const orders = body?.orders;
  if (!Array.isArray(orders) || !orders.length || orders.some(item =>
    typeof item?.orderId !== 'string' || !item.orderId.trim() ||
    !isArchiveRowId(item.rowId)
  ) || new Set(orders.map(item => item.rowId)).size !== orders.length ||
       new Set(orders.map(item => item.orderId)).size !== orders.length) {
    return NextResponse.json({ error: 'Select each book and its current row ID once.' }, { status: 400 });
  }

  const supabase = createClient(supabaseUrl, supabaseKey);
  const result = await archiveOrdersBulk(supabase, orders, auth.actor);
  const success = result.errors.length === 0;
  return NextResponse.json({ success, ...result }, { status: success ? 200 : 409 });
}
