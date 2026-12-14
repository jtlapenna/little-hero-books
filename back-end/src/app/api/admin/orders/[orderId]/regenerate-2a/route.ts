import { BookReviewConflict, revokeBookLinks } from '@/lib/book-review-invalidation';
import { requiresW3ClaimRecovery } from '@/lib/w3-claim-recovery';
import { heldW2AFailure } from '@/lib/w2a-execution-failure';
import { NextRequest, NextResponse } from 'next/server';
import { deleteObject, headObject, putObject, R2_PUBLIC_BUCKET } from '@/lib/r2-client';
import { keptBaseMarkerKey } from '@/lib/books/kept-base';
import { archiveManifests, finishedBookIssue, productInfoForNewRun, runMayBeLive, sharedArtIssue, supersedePoseJobs } from '@/lib/w2a-fresh-run';
import { getOrderFromSupabase, supabase } from '@/lib/supabase-client';
import {
  buildBaseCharacterAssetKey,
  buildManifestKeyCandidates,
  buildManifestKeyHintOptionsFromOrderLike,
  resolveOrderPathContext,
} from '@/lib/order-paths';

export const dynamic = 'force-dynamic';

/**
 * POST /api/admin/orders/[orderId]/regenerate-2a
 * 
 * Force regeneration of 2A workflow by clearing status fields and triggering workflow.
 *
 * Sets aside what the previous run left behind, which would otherwise stop the new one:
 * - its ownership claim on the order (product_info)
 * - its 2A manifest (moved to manifests/history/)
 * - its finished pose and background-removal jobs (renamed, history kept)
 *
 * Rewinds DB state (mirror regenerate-2b) so W1.1 and any other reader route to 2A, not 3:
 * - workflow_step, manifest_2a_url, manifest_2b_url, manifest_3_url (and related URLs) cleared
 * 
 * Triggers workflow via router: Sets next_workflow: '2A', execution_status: 'ready_for_processing'
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ orderId: string }> }
) {
  // Allow same-origin requests (internal admin page) without auth
  const origin = request.headers.get('origin');
  const referer = request.headers.get('referer');
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || '';
  const isSameOrigin = !origin || 
                       origin?.includes(siteUrl) || 
                       referer?.includes(siteUrl) ||
                       origin?.includes('littleherolabs.com') ||
                       referer?.includes('littleherolabs.com');
  
  if (!isSameOrigin) {
    return NextResponse.json({ 
      error: 'Unauthorized',
      details: 'Request must be from same origin'
    }, { status: 401 });
  }

  const { orderId } = await params;

  if (!orderId) {
    return NextResponse.json(
      { error: 'Order ID is required' },
      { status: 400 }
    );
  }

  let body: { regeneration_instructions?: string | null; keepBase?: boolean } = {};
  try {
    body = await request.json();
  } catch {
    // Empty or invalid JSON body is fine
  }

  try {
    // Get current order (by id or amazon_order_id) and its numeric id
    const currentOrder = await getOrderFromSupabase(orderId).catch(() => null);
    if (!currentOrder) {
      return NextResponse.json(
        { error: 'Order not found' },
        { status: 404 }
      );
    }

    if (requiresW3ClaimRecovery(currentOrder)) return NextResponse.json({ error: 'Use Inspect Workflow or Regenerate 3 to recover W3 assembly' }, { status: 409 });
    if (heldW2AFailure(currentOrder)) return NextResponse.json({ error: 'Resolve the W2A failure in W2A Recovery before regeneration' }, { status: 409 });
    const stored = currentOrder as Record<string, unknown>;
    const finished = finishedBookIssue(stored);
    if (finished) return NextResponse.json({ error: finished }, { status: 409 });
    if (runMayBeLive(stored)) {
      return NextResponse.json({ error: 'A run for this order started less than 30 minutes ago and may still be going. Try again later.' }, { status: 409 });
    }

    const orderRowId = Number(currentOrder.id);
    if (!Number.isFinite(orderRowId)) {
      return NextResponse.json(
        { error: 'Order row is missing numeric id (cannot queue regenerate safely)' },
        { status: 500 }
      );
    }

    const parseMissingColumn = (err: unknown): string | null => {
      const details = String((err as { details?: string; message?: string })?.details || (err as { message?: string })?.message || '');
      const m = details.match(/Could not find the '([^']+)' column/i) || details.match(/'([^']+)'\s+column/i);
      return m?.[1] ? String(m[1]) : null;
    };
    const updateOrderRowResilientById = async (id: number, updateData: Record<string, unknown>, revision: unknown): Promise<string> => {
      let dataToUpdate: Record<string, unknown> = { ...updateData };
      let lastError: unknown = null;
      for (let i = 0; i < 8; i++) {
        const { data, error } = await supabase
          .from('orders')
                    .update(dataToUpdate as never) // Supabase generated types expect 'never'; payload is schema-drift tolerant
          .eq('id', id)
          .eq('updated_at', String(revision ?? ''))
          .select('id,updated_at');
        if (!error) {
          if (!data || data.length === 0) throw new BookReviewConflict('Order revision changed; refresh before regeneration');
          // A database trigger may assign updated_at, so the next write uses what was stored.
          return String((data[0] as { updated_at?: unknown }).updated_at ?? dataToUpdate.updated_at);
        }
        lastError = error;
        const code = String((error as { code?: string })?.code || '');
        const missingCol = (code === 'PGRST204' || code === '42703') ? parseMissingColumn(error) : null;
        if (!missingCol || !(missingCol in dataToUpdate)) throw error;
        dataToUpdate = { ...dataToUpdate };
        delete dataToUpdate[missingCol];
      }
      throw lastError ?? new Error('Failed to update order');
    };

    const perBookOrderId =
      String((currentOrder as { orderId?: string; order_id?: string }).orderId ?? (currentOrder as { order_id?: string }).order_id ?? orderId).trim();
    const orderHints = buildManifestKeyHintOptionsFromOrderLike(currentOrder as Record<string, unknown>);
    const characterHash = String((currentOrder as { character_hash?: unknown }).character_hash ?? '').trim();
    if (body.keepBase === true && !characterHash) {
      return NextResponse.json({ error: 'This order has no base character to keep' }, { status: 409 });
    }
    const shared = await sharedArtIssue(stored);
    if (shared) return NextResponse.json({ error: shared }, { status: 409 });
    const keptMarker = () => keptBaseMarkerKey(buildBaseCharacterAssetKey(characterHash, resolveOrderPathContext(perBookOrderId, orderHints).bookId));
    if (body.keepBase === true) {
      const baseKey = buildBaseCharacterAssetKey(characterHash, resolveOrderPathContext(perBookOrderId, orderHints).bookId);
      if (!(await headObject(R2_PUBLIC_BUCKET, baseKey)).ok) {
        return NextResponse.json({ error: 'This order has no base character to keep' }, { status: 409 });
      }
    }

    const manifest2aKeys = buildManifestKeyCandidates(perBookOrderId, '2a', orderHints);
    // Rewind DB state so W1.1 and any reader route to 2A, not 3 (mirror regenerate-2b).
    // Held first: nothing may start until the previous run has been set aside.
    const queuedAt = new Date().toISOString();
    const productInfo = productInfoForNewRun(stored.product_info, queuedAt);
    const held = await updateOrderRowResilientById(orderRowId, {
      next_workflow: null,
      execution_status: 'done',
      started_at: null,
      current_workflow: null,
      // New art has to be reviewed again, and nothing is waiting on the customer until it has been.
      review_stages: { preBria: { status: 'pending' }, postBria: { status: 'pending' }, postPdf: { status: 'pending' } },
      human_approved: false,
      human_reviewed_at: null,
      human_reviewer: null,
      preview_reminder_sent: null,
      ...(stored.customer_approval_status === 'pending'
        ? { customer_approval_status: 'not_requested', customer_approval_requested_at: null } : {}),
      workflow_step: 'order_intake',
      manifest_2a_url: '',
      manifest_2b_url: '',
      manifest_3_url: '',
      final_book_url: '',
      final_cover_url: '',
      cover_image_url: '',
      error_message: null,
      error_type: null,
      retry_count: 0,
      last_error_at: null,
      next_retry_at: null,
      updated_at: queuedAt,
      ...(productInfo ? { product_info: productInfo } : {}),
      ...(body.regeneration_instructions !== undefined ? { regeneration_instructions: body.regeneration_instructions ?? null } : {}),
    }, stored.updated_at);

    let manifestCleared = false;
    try {
      const stamp = queuedAt.replace(/[:.]/g, '-');
      await revokeBookLinks(stored);
      manifestCleared = await archiveManifests(manifest2aKeys, stamp);
      await supersedePoseJobs(perBookOrderId, stamp);
      // A plain regeneration starts over, base included.
      if (body.keepBase === true) {
        await putObject(R2_PUBLIC_BUCKET, keptMarker(), JSON.stringify({ keptAt: queuedAt }), 'application/json');
      } else if (characterHash) {
        await deleteObject(R2_PUBLIC_BUCKET, keptMarker());
      }
    } catch (error: unknown) {
      console.error('[Regenerate 2A] Could not clear the previous run:', error instanceof Error ? error.message : String(error));
      return NextResponse.json({ error: 'The previous run could not be cleared, so nothing was queued. Press Regenerate 2A again.' }, { status: 500 });
    }

    await updateOrderRowResilientById(orderRowId, {
      next_workflow: '2A',
      execution_status: 'ready_for_processing',
      queued_at: queuedAt,
      status: 'queued_for_processing',
      updated_at: new Date().toISOString(),
    }, held);
    console.log(`[Regenerate 2A] Successfully updated order ${perBookOrderId} (id=${orderRowId}) - next_workflow=2A, manifests rewound`);

    console.log(`[Regenerate 2A] Order ${perBookOrderId} queued for router. Router will pick it up on next cron run.`);

    return NextResponse.json({
      success: true,
      orderId,
      message: '2A workflow regeneration queued. The previous run was set aside. Router will pick up this order on next cron run.',
      manifestCleared
    });
  } catch (error: any) {
    if (error instanceof BookReviewConflict) return NextResponse.json({error:error.message},{status:409});
    console.error('[Regenerate 2A] Error:', error);
    return NextResponse.json(
      { 
        error: 'Failed to regenerate 2A workflow',
        details: error?.message 
      },
      { status: 500 }
    );
  }
}
