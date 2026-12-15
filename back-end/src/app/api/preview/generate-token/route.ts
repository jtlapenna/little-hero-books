/**
 * API Route: Generate Preview Token
 * 
 * POST /api/preview/generate-token
 * 
 * Generates a secure preview token for an order when the preview is ready.
 * This is typically called by the workflow-3-complete webhook.
 */

import { NextRequest, NextResponse } from 'next/server';
import { generatePreviewToken } from '@/lib/preview-tokens';
import { restartedReminderClock } from '@/lib/notifications/reminder-limit';
import { getOrderFromSupabase, supabase } from '@/lib/supabase-client';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { orderId } = body;

    if (!orderId) {
      return NextResponse.json(
        { error: 'orderId is required' },
        { status: 400 }
      );
    }

    // Verify order exists
    const order = await getOrderFromSupabase(orderId);
    if (!order) {
      return NextResponse.json(
        { error: 'Order not found' },
        { status: 404 }
      );
    }

    if (order.customer_approval_status === 'admin_override') {
      return NextResponse.json({ error: 'This proof is closed for printing.' }, { status: 409 });
    }

    // Generate token
    const bookId = order.orderId ?? order.order_id;
    if (!bookId || (bookId !== orderId && String(order.id) !== String(orderId))) {
      return NextResponse.json({ error: 'An exact book is required' }, { status: 409 });
    }
    const token = await generatePreviewToken(bookId, order.id);

    // Update order status to indicate preview is ready
    let update = supabase.from('orders').update({
      customer_approval_status: 'pending',
      ...restartedReminderClock(new Date().toISOString()),
      updated_at: new Date().toISOString(),
    }).eq('id', order.id);
    if (order.updated_at) update = update.eq('updated_at', order.updated_at);
    const { data, error } = await update.select('id').maybeSingle();
    if (error || !data) return NextResponse.json({ error: 'Book changed. Refresh the order.' }, { status: 409 });

    // Generate preview URL for customer-facing site
    // Determine customer site URL based on environment
    // In production, use littleherolabs.com; in development, use localhost
    const isProduction = process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
    const customerSiteUrl = process.env.CUSTOMER_SITE_URL?.replace(/\/+$/, '') || 
      (isProduction ? 'https://littleherolabs.com' : 'http://localhost:4321');
    const previewUrl = `${customerSiteUrl}/approve/${token}`;

    return NextResponse.json({
      success: true,
      token: token,
      previewUrl: previewUrl,
      expiresIn: '3 days'
    });

  } catch (error: any) {
    console.error('[API] Error generating preview token:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to generate preview token' },
      { status: 500 }
    );
  }
}

