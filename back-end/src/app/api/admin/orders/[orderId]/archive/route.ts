import { requireAdminAuth } from '@/lib/admin-auth';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { archiveOrderById, ArchiveConflict, isArchiveRowId } from '@/lib/order-lifecycle';

export const dynamic = 'force-dynamic';

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

/**
 * POST /api/admin/orders/[orderId]/archive
 * 
 * Archives a single order, moving it from orders to archived_orders table.
 * 
 * Body: { rowId: number } - The active row selected in the queue
 * 
 * Returns: { success: true, orderId: string, archivedAt: string }
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ orderId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.ok) return auth.response;

  if (!supabaseUrl || !supabaseKey) {
    return NextResponse.json(
      { error: 'Supabase credentials not configured' },
      { status: 500 }
    );
  }

  const { orderId } = await params;

  if (!orderId) {
    return NextResponse.json({ error: 'Order ID is required' }, { status: 400 });
  }

  const body = await request.json().catch(() => null);
  const rowId = body?.rowId;
  if (!isArchiveRowId(rowId)) {
    return NextResponse.json({ error: 'Refresh orders before archiving.' }, { status: 409 });
  }
  const supabase = createClient(supabaseUrl, supabaseKey);
  try {
    const { archivedAt } = await archiveOrderById(supabase, orderId, rowId, 'manual', auth.actor);
    return NextResponse.json({ success: true, orderId, rowId, archivedAt });
  } catch (error) {
    if (error instanceof ArchiveConflict) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error('[Archive Order] Error:', error);
    return NextResponse.json({ error: 'Archive could not be confirmed. Refresh orders to check.' }, { status: 500 });
  }
}
