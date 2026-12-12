import { requireAdminAuth } from '@/lib/admin-auth';
import { canonicalPreviewOrderId, findExactPreviewOrder } from '@/lib/customer-preview-access';
import { hasCompletedW3Assembly } from '@/lib/books/w3-assembly-state';
import { claimTime } from '@/lib/w2a-execution-failure';
import { hasActiveW3AssemblyJob, reconcileStoppedW3Claim } from '@/lib/w3-claim-recovery';
import { assertBookReviewOwnership, invalidateBookReview, BookReviewConflict } from '@/lib/book-review-invalidation';
import { NextRequest, NextResponse } from 'next/server';
import { downloadManifest } from '@/lib/r2-service';
import { putObject, R2_ORDERS_BUCKET } from '@/lib/r2-client';
import { supabase } from '@/lib/supabase-client';
import {
  buildManifestKeyCandidates,
  buildManifestKeyHintOptionsFromOrderLike,
} from '@/lib/order-paths';

export const dynamic = 'force-dynamic';

/**
 * POST /api/admin/orders/[orderId]/regenerate-3
 * 
 * Force regeneration of 3 workflow (Book Assembly) by clearing status fields and triggering workflow.
 * 
 * Clears from 3 manifest:
 * - finalBookUrl, finalCoverUrl
 * 
 * Rewinds DB state so W1.1 routes to 3 (not 4): workflow_step, manifest_3_url, final_*_url cleared.
 * 
 * Triggers workflow: Sets next_workflow: '3', execution_status: 'ready_for_processing'
 */
type Context = { params: Promise<{ orderId: string }> };

export function POST(request: NextRequest, context: Context) {
  return queueAssembly(request, context, false);
}

// A server from before guarded recovery only supports POST. A browser left
// open through a rollback must get a 405 instead of forcing a full rebuild.
export function PATCH(request: NextRequest, context: Context) {
  return queueAssembly(request, context, true);
}

function hasAssemblyOutput(row: Record<string, unknown>) {
  return hasCompletedW3Assembly(row) || Boolean(row.final_book_url || row.final_cover_url || row.cover_image_url);
}

async function queueAssembly(request: NextRequest, { params }: Context, recoverOnly: boolean) {
  const auth = await requireAdminAuth(request);
  if (!auth.ok) return auth.response;

  const { orderId } = await params;

  if (!orderId) {
    return NextResponse.json(
      { error: 'Order ID is required' },
      { status: 400 }
    );
  }

  let body: { regeneration_instructions?: string | null; recovery?: { updatedAt?: unknown; startedAt?: unknown } } = {};
  try {
    const text = await request.text();
    if (text.trim()) {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid request body');
      body = parsed;
    }
  } catch {
    return NextResponse.json({ error: 'Invalid assembly retry request' }, { status: 400 });
  }

  const hasRecoverySnapshot = body.recovery && typeof body.recovery === 'object' &&
    !Array.isArray(body.recovery) && Object.keys(body).length === 1;
  if (recoverOnly ? !hasRecoverySnapshot : body.recovery !== undefined) {
    return NextResponse.json({ error: 'Invalid assembly retry mode' }, { status: 400 });
  }

  try {
    // Get current order to preserve review_stages and get numeric id / amazon_order_id
    let currentOrder = await findExactPreviewOrder(orderId).catch(() => null);
    if (!currentOrder) {
      return NextResponse.json(
        { error: 'Order not found' },
        { status: 404 }
      );
    }

    const recovery = body.recovery;
    const processingW3 = currentOrder.current_workflow === '3' && currentOrder.execution_status === 'processing';
    const isSavedFailure = currentOrder.execution_status === 'error_requires_manual_review' && currentOrder.error_type === 'w3_assembly_failed';
    if (recovery !== undefined) {
      const sameDisplayedTime = (left: unknown, right: unknown) => {
        const expected = claimTime(left);
        return expected !== null && Date.parse(expected) === Date.parse(claimTime(right) ?? '');
      };
      if (hasAssemblyOutput(currentOrder) || canonicalPreviewOrderId(currentOrder) !== orderId || !sameDisplayedTime(recovery?.updatedAt, currentOrder.updated_at) ||
          !(processingW3 || isSavedFailure) || (processingW3 && !sameDisplayedTime(recovery?.startedAt, currentOrder.started_at))) {
        throw new BookReviewConflict('Assembly status changed. Refresh the order before retrying.');
      }
    }
    const recoveredRowId = currentOrder.id;
    if (processingW3) {
      if (!await reconcileStoppedW3Claim(currentOrder)) {
        throw new BookReviewConflict('W3 is still active or its stopped execution could not be verified. Inspect Workflow before retrying.');
      }
      currentOrder = await findExactPreviewOrder(orderId);
      if (!currentOrder) throw new BookReviewConflict('Book changed; refresh before regenerating');
    }
    assertBookReviewOwnership(currentOrder, 'postPdf');
    const canonicalOrderId = canonicalPreviewOrderId(currentOrder);
    if (!canonicalOrderId) throw new BookReviewConflict('Book identity is unavailable');
    if (await hasActiveW3AssemblyJob(canonicalOrderId)) {
      throw new BookReviewConflict('An assembly job still owns this book. Inspect Workflow before retrying.');
    }
    const recoveryVersion = currentOrder.updated_at;
    const holdVersion = await invalidateBookReview(orderId, 'postPdf', undefined, 'manual', recovery === undefined ? undefined : (row) => {
      if (row.id !== recoveredRowId || row.updated_at !== recoveryVersion ||
          row.execution_status !== 'error_requires_manual_review' || row.error_type !== 'w3_assembly_failed' ||
          hasAssemblyOutput(row)) {
        throw new BookReviewConflict('Assembly changed or already has output. Refresh the order before retrying.');
      }
    });
    currentOrder = await findExactPreviewOrder(orderId);
    if (!currentOrder) throw new BookReviewConflict('Book changed; refresh before regenerating');
    assertBookReviewOwnership(currentOrder, 'postPdf');
    if (recovery !== undefined && (hasAssemblyOutput(currentOrder) || currentOrder.id !== recoveredRowId || !holdVersion || claimTime(currentOrder.updated_at) !== claimTime(holdVersion))) {
      throw new BookReviewConflict('Assembly changed while placing its review hold. Refresh the order before retrying.');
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
    const updateOrderRowResilientById = async (id: number, updateData: Record<string, unknown>) => {
      let dataToUpdate: Record<string, unknown> = { ...updateData };
      let lastError: unknown = null;
      for (let i = 0; i < 8; i++) {
        const { data, error } = await supabase
          .from('orders')
          .update(dataToUpdate as never)
          .eq('id', id)
          .eq('updated_at', currentOrder!.updated_at)
          .is('current_workflow', null).is('started_at', null).is('print_submission_id', null).is('print_claim_token', null)
          .select('id');
        if (!error) {
          if (!data || data.length === 0) throw new BookReviewConflict('Book changed; refresh before regenerating');
          return;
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
    const manifest3Keys = recovery === undefined ? buildManifestKeyCandidates(perBookOrderId, '3', orderHints) : [];
    let manifest3Key = manifest3Keys[0] ?? '';
    let manifest3: any = null;
    let manifest3Modified = false;
    for (const candidateKey of manifest3Keys) {
      try {
        manifest3 = await downloadManifest(candidateKey);
        manifest3Key = candidateKey;

        // Clear final book/cover URLs from manifest
        if (manifest3) {
          if (manifest3.finalBookUrl || manifest3.finalCoverUrl ||
              manifest3.bookUrl || manifest3.coverUrl ||
              manifest3.order?.finalBookUrl || manifest3.order?.finalCoverUrl) {
            delete manifest3.finalBookUrl;
            delete manifest3.finalCoverUrl;
            delete manifest3.bookUrl;
            delete manifest3.coverUrl;
            if (manifest3.order) {
              delete manifest3.order.finalBookUrl;
              delete manifest3.order.finalCoverUrl;
            }
            manifest3Modified = true;
          }
        }
        break;
      } catch (error: any) {
        console.log(`[Regenerate 3] 3 manifest not found: ${candidateKey}`);
      }
    }

    // Upload modified manifest if changes were made
    if (manifest3Modified && manifest3) {
      const manifestJson = JSON.stringify(manifest3, null, 2);
      await putObject(
        R2_ORDERS_BUCKET,
        manifest3Key,
        manifestJson,
        'application/json'
      );
      console.log(`[Regenerate 3] Cleared final URLs in 3 manifest: ${manifest3Key}`);
    }

    // Preserve review_stages when updating
    // review_stages might be a JSON string from Supabase, parse it if needed
    let review_stages = currentOrder.review_stages || {};
    if (typeof review_stages === 'string') {
      try {
        review_stages = JSON.parse(review_stages);
      } catch (e) {
        console.warn(`[Regenerate 3] Failed to parse review_stages, using empty object:`, e);
        review_stages = {};
      }
    }

    /**
     * Clear Supabase fields and queue workflow 3.
     * NOTE: use empty strings for URL fields because some schemas store them as non-null text.
     */
    const queuedAt = new Date().toISOString();
    const updateData: Record<string, unknown> = {
      next_workflow: '3',
      execution_status: 'ready_for_processing',
      queued_at: queuedAt,
      started_at: null,
      current_workflow: null,
      // Clear outputs so downstream logic doesn’t treat assembly as already complete
      manifest_3_url: '',
      workflow_step: '2B-complete',
      final_book_url: '',
      // Some schemas use `cover_image_url` instead of `final_cover_url` (or may not have `final_cover_url`)
      final_cover_url: '',
      cover_image_url: '',
      status: 'queued_for_processing',
      review_stages,
      // Clear any error/retry state that might prevent routing
      error_message: null,
      error_type: null,
      retry_count: 0,
      last_error_at: null,
      next_retry_at: null,
      // Ensure updated_at changes even if DB has no trigger
      updated_at: queuedAt,
      ...(body.regeneration_instructions !== undefined ? { regeneration_instructions: body.regeneration_instructions ?? null } : {}),
    };

    await updateOrderRowResilientById(orderRowId, updateData);
    console.log(`[Regenerate 3] ✅ Queued ${perBookOrderId} (id=${orderRowId}) for router at ${queuedAt}`);
    console.log(`[Regenerate 3] Order ${perBookOrderId} queued for router. Waiting for the workflow router.`);

    return NextResponse.json({
      success: true,
      orderId,
      message: 'W3 assembly queued with the existing character images. Waiting for the workflow router.',
      manifestCleared: manifest3Modified
    });
  } catch (error: any) {
    if (error instanceof BookReviewConflict) return NextResponse.json({ error: error.message }, { status: 409 });
    console.error('[Regenerate 3] Error:', error);
    console.error('[Regenerate 3] Error stack:', error?.stack);
    console.error('[Regenerate 3] Error details:', {
      message: error?.message,
      code: error?.code,
      details: error?.details,
      hint: error?.hint,
    });
    return NextResponse.json(
      { 
        error: 'Failed to regenerate 3 workflow',
        details: error?.message || 'Unknown error',
        code: error?.code,
        hint: error?.hint
      },
      { status: 500 }
    );
  }
}
