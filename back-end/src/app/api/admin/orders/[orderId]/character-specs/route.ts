import { NextRequest, NextResponse } from 'next/server';
import { requireAdminAuth } from '@/lib/admin-auth';
import { putObject, R2_ORDERS_BUCKET } from '@/lib/r2-client';
import { getOrderFromSupabase, supabase } from '@/lib/supabase-client';
import { downloadManifest } from '@/lib/r2-service';
import { finishedBookIssue } from '@/lib/w2a-fresh-run';
import {
  buildManifestKeyFromOrderPrefix,
  buildManifestKeyHintOptionsFromOrderLike,
  resolveOrderPathContext,
} from '@/lib/order-paths';

export const dynamic = 'force-dynamic';

/**
 * PATCH /api/admin/orders/[orderId]/character-specs
 *
 * Updates character_specs and rebuilds 1-manifest. To redraw the art afterwards,
 * call regenerate-2a.
 *
 * Body: { specs: Partial<CharacterSpecs> }
 *   specs — fields to merge into existing character_specs (e.g. { skinTone: "brown-deep" })
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ orderId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.ok) return auth.response;

  const { orderId } = await params;
  if (!orderId) {
    return NextResponse.json({ error: 'Order ID is required' }, { status: 400 });
  }

  let body: { specs?: Record<string, unknown> };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { specs } = body;
  if (!specs || typeof specs !== 'object' || Object.keys(specs).length === 0) {
    return NextResponse.json({ error: 'specs object is required and must not be empty' }, { status: 400 });
  }

  try {
    // 1. Fetch current order
    const order = await getOrderFromSupabase(orderId).catch(() => null);
    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    const rowId = Number(order.id);
    if (!Number.isFinite(rowId)) {
      return NextResponse.json({ error: 'Order row missing numeric id' }, { status: 500 });
    }

    // 2. Merge new specs into existing character_specs
    let existing: Record<string, unknown> = {};
    if (order.character_specs) {
      existing = typeof order.character_specs === 'string'
        ? JSON.parse(order.character_specs)
        : order.character_specs;
    }
    const merged = { ...existing, ...specs };

    // A finished book keeps the details it was drawn from.
    const finished = finishedBookIssue(order as Record<string, unknown>);
    if (finished) {
      return NextResponse.json({ error: finished }, { status: 409 });
    }

    const manifestHints = buildManifestKeyHintOptionsFromOrderLike(order as Record<string, unknown>);
    const perBookId = String((order as any).orderId ?? (order as any).order_id ?? orderId).trim();
    const { bookId, orderPrefix } = resolveOrderPathContext(perBookId, manifestHints);
    const manifestKey = buildManifestKeyFromOrderPrefix(orderPrefix, '1');
    // A v3 intake file is what every later run starts from. The rebuild below would replace it
    // with one those runs cannot use, so leave such an order exactly as it is.
    if ((await downloadManifest(manifestKey))?.schema === 'lhb.run-manifest@v3') {
      return NextResponse.json({ error: 'This order\'s details are locked to the intake saved when it arrived, so they cannot be edited here. Nothing was changed.' }, { status: 409 });
    }

    // 3. Update Supabase. Redrawing the art is Regenerate 2A's job, with its own checks.
    const now = new Date().toISOString();
    const { error: updateError } = await supabase
      .from('orders')
      .update({ character_specs: merged, updated_at: now } as never)
      .eq('id', rowId);
    if (updateError) throw updateError;

    // 4. Rebuild 1-manifest in R2 with updated specs
    let manifestRebuilt = false;
    try {
      const manifest = {
        schema: 'lhb.run-manifest@v2.1',
        runStamp: now,
        amazonOrderId: (order as any).amazon_order_id ?? null,
        marketplaceId: (order as any).marketplace_id ?? null,
        order: {
          purchaseDate: (order as any).purchase_date ?? (order as any).created_at ?? null,
          buyer: {
            email: (order as any).customer_email ?? null,
            name: (order as any).customer_name ?? null,
          },
          dedication: (order as any).dedication_text
            ? { raw: (order as any).dedication_text, text: (order as any).dedication_text, htmlSafe: (order as any).dedication_text }
            : null,
          project: bookId,
          characterSpecs: merged,
          bookSpecs: (order as any).product_info?.bookSpecs ?? {
            title: 'Adventure Book',
            totalPages: 16,
            format: '8.5x8.5_softcover',
            bookType: 'adventure',
          },
          orderDetails: {
            quantity: (order as any).product_info?.quantity ?? 1,
            shippingAddress: (order as any).product_info?.shippingAddress ?? (order as any).shipping_address ?? {},
          },
        },
      };
      await putObject(R2_ORDERS_BUCKET, manifestKey, JSON.stringify(manifest, null, 2), 'application/json');
      manifestRebuilt = true;
    } catch (e: unknown) {
      console.error('[character-specs] Failed to rebuild 1-manifest:', e);
    }

    return NextResponse.json({
      success: true,
      orderId: perBookId,
      updatedSpecs: merged,
      manifestRebuilt,
      message: 'Character specs updated.',
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[character-specs] Error:', error);
    return NextResponse.json({ error: 'Failed to update character specs', details: msg }, { status: 500 });
  }
}
