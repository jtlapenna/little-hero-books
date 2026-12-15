import { requireAdminAuth } from '@/lib/admin-auth';
import { isHumanAdminIdentity } from '@/lib/admin-auth-policy';
import { readBoundedRequestText } from '@/lib/request-body';
import { findExactPreviewOrder } from '@/lib/customer-preview-access';
import { claimTime } from '@/lib/w2a-execution-failure';
import { observeWorkflowFailure } from '@/lib/workflow-failure-observer';
import { BookReviewConflict } from '@/lib/book-review-invalidation';
import { requiresW3ClaimRecovery } from '@/lib/w3-claim-recovery';
import { heldW2AFailure } from '@/lib/w2a-execution-failure';
import { NextRequest, NextResponse } from 'next/server';
import { downloadManifest } from '@/lib/r2-service';
import { putObject, R2_ORDERS_BUCKET } from '@/lib/r2-client';
import { getOrderFromSupabase, supabase } from '@/lib/supabase-client';
import {
  buildManifestKeyCandidates,
  buildManifestKeyHintOptionsFromOrderLike,
} from '@/lib/order-paths';

export const dynamic = 'force-dynamic';

/**
 * POST /api/admin/orders/[orderId]/regenerate-2b
 * 
 * Force regeneration of 2B workflow by clearing status fields and triggering workflow.
 * 
 * Clears from 2A manifest entries (source):
 * - briaStatusUrl, briaRequestId
 * 
 * Clears from 2B manifest entries (if exists):
 * - bgRemovedKey, bgRemovedImageUrl
 * - briaStatus, briaRequestId, briaStatusUrl
 * - sourceApprovedKey, sourceReplacedAt, sourceReplacementCount
 * - needsReview, reviewReason, isFlagged (cleared to false/null to start fresh)
 * 
 * Queues order for router (w1.1) to pick up and route to 2B workflow
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ orderId: string }> }
) {
  // PSEUDOCODE
  // - Load the existing order (by any identifier) so we can update by primary key (id)
  // - Clear 2A/2B manifest per-entry Bria fields (best-effort)
  // - Rewind downstream pointers so routing targets 2B (not 3/4) even if order previously completed later steps
  // - Queue the order back to router for 2B by updating the same DB row (never insert)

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

  try {
    // Purpose: tolerate schema drift (missing columns) by dropping unknown fields and retrying.
    const parseMissingColumn = (err: any): string | null => {
      const details = String(err?.details || err?.message || '');
      const m =
        details.match(/Could not find the '([^']+)' column/i) ||
        details.match(/'([^']+)'\s+column/i);
      return m?.[1] ? String(m[1]) : null;
    };

    const updateOrderRowResilientById = async (orderRowId: number, updateData: Record<string, unknown>) => {
      const dataToUpdate: Record<string, unknown> = { ...updateData };
      let lastError: any = null;

      for (let i = 0; i < 8; i++) {
        const { data, error } = await supabase
          .from('orders')
          .update(dataToUpdate as never)
          .eq('id', orderRowId)
          .eq('updated_at', String((currentOrder as Record<string, unknown>).updated_at ?? ''))
          .select('id');

        if (!error) {
          if (!data || data.length === 0) throw new BookReviewConflict('Order revision changed; refresh before regeneration');
          return;
        }

        lastError = error;
        const code = String(error?.code || '');
        const missingCol = (code === 'PGRST204' || code === '42703') ? parseMissingColumn(error) : null;
        if (!missingCol || !(missingCol in dataToUpdate)) throw error;
        delete dataToUpdate[missingCol];
      }

      throw lastError || new Error('Failed to update order (unknown error)');
    };

    // Get current order to preserve review_stages and get amazon_order_id for R2 keys
    const currentOrder = await getOrderFromSupabase(orderId).catch(() => null);
    if (!currentOrder) {
      return NextResponse.json(
        { error: 'Order not found' },
        { status: 404 }
      );
    }

    if (currentOrder.error_type === 'w2b_stopped_pending' || currentOrder.current_workflow === '2B' ||
        (currentOrder.execution_status === 'ready_for_processing' && currentOrder.next_workflow === '2B')) {
      return NextResponse.json({error:'Background removal is held or in progress. Use Check and resume backgrounds.'},{status:409});
    }
    if (requiresW3ClaimRecovery(currentOrder)) return NextResponse.json({ error: 'Use Inspect Workflow or Regenerate 3 to recover W3 assembly' }, { status: 409 });
    if (heldW2AFailure(currentOrder)) return NextResponse.json({ error: 'Resolve the W2A failure in W2A Recovery before regeneration' }, { status: 409 });

    const perBookOrderId =
      String((currentOrder as { orderId?: string; order_id?: string }).orderId ?? (currentOrder as { order_id?: string }).order_id ?? orderId).trim();
    const orderHints = buildManifestKeyHintOptionsFromOrderLike(currentOrder as Record<string, unknown>);
    const manifest2aKeys = buildManifestKeyCandidates(perBookOrderId, '2a', orderHints);
    let manifest2aKey = manifest2aKeys[0] ?? '';
    let manifest2a: any = null;
    let manifest2aModified = false;
    for (const candidateKey of manifest2aKeys) {
      try {
        manifest2a = await downloadManifest(candidateKey);
        manifest2aKey = candidateKey;

        // Clear Bria status fields from 2A manifest entries
        if (manifest2a && Array.isArray(manifest2a.entries)) {
          manifest2a.entries.forEach((entry: any) => {
            if (entry.briaStatusUrl || entry.briaRequestId) {
              delete entry.briaStatusUrl;
              delete entry.briaRequestId;
              manifest2aModified = true;
            }
          });
        }
        break;
      } catch (error: any) {
        console.log(`[Regenerate 2B] 2A manifest not found: ${candidateKey}`);
      }
    }

    // Download 2B manifest if it exists
    const manifest2bKeys = buildManifestKeyCandidates(perBookOrderId, '2b', orderHints);
    let manifest2bKey = manifest2bKeys[0] ?? '';
    let manifest2b: any = null;
    let manifest2bModified = false;
    for (const candidateKey of manifest2bKeys) {
      try {
        manifest2b = await downloadManifest(candidateKey);
        manifest2bKey = candidateKey;

        // Clear status fields from 2B manifest entries
        if (manifest2b && Array.isArray(manifest2b.entries)) {
          manifest2b.entries.forEach((entry: any) => {
            let entryModified = false;
            if (entry.bgRemovedKey || entry.bgRemovedImageUrl) {
              delete entry.bgRemovedKey;
              delete entry.bgRemovedImageUrl;
              entryModified = true;
            }
            if (entry.briaStatus || entry.briaRequestId || entry.briaStatusUrl) {
              delete entry.briaStatus;
              delete entry.briaRequestId;
              delete entry.briaStatusUrl;
              entryModified = true;
            }
            if (entry.sourceApprovedKey || entry.sourceReplacedAt || entry.sourceReplacementCount) {
              delete entry.sourceApprovedKey;
              delete entry.sourceReplacedAt;
              delete entry.sourceReplacementCount;
              entryModified = true;
            }
            // Clear review flags when regenerating (start fresh)
            if (entry.needsReview !== undefined || entry.reviewReason || entry.isFlagged !== undefined) {
              entry.needsReview = false;
              entry.reviewReason = null;
              entry.isFlagged = false;
              entryModified = true;
            }
            if (entryModified) {
              manifest2bModified = true;
            }
          });
        }
        break;
      } catch (error: any) {
        console.log(`[Regenerate 2B] 2B manifest not found: ${candidateKey}`);
      }
    }

    // Upload modified manifests if changes were made
    if (manifest2aModified && manifest2a) {
      const manifestJson = JSON.stringify(manifest2a, null, 2);
      await putObject(
        R2_ORDERS_BUCKET,
        manifest2aKey,
        manifestJson,
        'application/json'
      );
      console.log(`[Regenerate 2B] Cleared Bria status fields in 2A manifest: ${manifest2aKey}`);
    }

    if (manifest2bModified && manifest2b) {
      const manifestJson = JSON.stringify(manifest2b, null, 2);
      await putObject(
        R2_ORDERS_BUCKET,
        manifest2bKey,
        manifestJson,
        'application/json'
      );
      console.log(`[Regenerate 2B] Cleared status fields in 2B manifest: ${manifest2bKey}`);
    }

    // Preserve review_stages exactly as-is. Regenerate should only queue routing fields.
    // (Do not auto-approve/reset stages here; that can be process-breaking.)
    let review_stages: unknown = (currentOrder as { review_stages?: unknown }).review_stages || {};
    if (typeof review_stages === 'string') {
      try {
        review_stages = JSON.parse(review_stages);
      } catch {
        review_stages = {};
      }
    }

    // Queue order for router (w1.1) to pick up and route to 2B.
    // IMPORTANT:
    // - Update by primary key `id` to avoid trailing-space / identifier mismatches.
    // - Do NOT use updateOrderStatus helper here; it can recalculate status and/or trigger fragile update paths.
    const queuedAt = new Date().toISOString();
    const orderRowId = Number(currentOrder.id);
    if (!Number.isFinite(orderRowId)) {
      return NextResponse.json(
        { error: 'Order row is missing numeric id (cannot queue regenerate safely)' },
        { status: 500 }
      );
    }

    // IMPORTANT: If the order previously completed W3/W4, Supabase may still have manifest_3_url / workflow_step
    // set. That can cause routing/UX to "stick" at later steps. Rewind these pointers so W1.1 will route to 2B.
    const updateData: Record<string, unknown> = {
      next_workflow: '2B', // Uppercase '2B' (router expects uppercase)
      execution_status: 'ready_for_processing', // Router only picks up 'ready_for_processing'
      queued_at: queuedAt,
      started_at: null,
      current_workflow: null,
      review_stages, // Preserve as-is (JSONB)
      // Rewind downstream outputs (best-effort; some schemas store as non-null text)
      workflow_step: '2A-complete',
      manifest_2b_url: '',
      manifest_3_url: '',
      final_book_url: '',
      final_cover_url: '',
      cover_image_url: '',
      // Make queued state visible (some tools/UI still look at `status`)
      status: 'queued_for_processing',
      // Clear any error/retry state that might prevent routing
      error_message: null,
      error_type: null,
      retry_count: 0,
      last_error_at: null,
      next_retry_at: null,
      updated_at: queuedAt,
    };

    await updateOrderRowResilientById(orderRowId, updateData);

    // Fetch updated row fields for verification/debugging in UI
    const { data: verifyRow, error: verifyError } = await supabase
      .from('orders')
      .select('id, status, execution_status, workflow_step, next_workflow, queued_at, started_at, current_workflow, manifest_2b_url, manifest_3_url')
      .eq('id', orderRowId)
      .single();

    if (verifyError) {
      return NextResponse.json(
        { error: 'Queued for 2B but failed to verify update', details: verifyError.message, code: verifyError.code, hint: verifyError.hint },
        { status: 500 }
      );
    }

    console.log(`[Regenerate 2B] Order ${perBookOrderId} queued for router. Router will pick it up on next cron run.`);

    return NextResponse.json({
      success: true,
      orderId,
      message: '2B workflow regeneration queued. Manifests cleared. Router will pick up this order on next cron run.',
      manifest2aCleared: manifest2aModified,
      manifest2bCleared: manifest2bModified,
      queued: verifyRow,
    });
  } catch (error: any) {
    if (error instanceof BookReviewConflict) return NextResponse.json({error:error.message},{status:409});
    console.error('[Regenerate 2B] Error:', error);
    return NextResponse.json(
      { 
        error: 'Failed to regenerate 2B workflow',
        details: error?.message 
      },
      { status: 500 }
    );
  }
}

// Separate verb so a downgraded server cannot turn a safe resume into regeneration.
export async function PATCH(request: NextRequest, {params}: {params: Promise<{orderId:string}>}) {
  const auth = await requireAdminAuth(request);
  if (!auth.ok) return auth.response;
  if (!isHumanAdminIdentity(auth)) return NextResponse.json({error:'Administrator sign-in required.'},{status:403});
  const {orderId} = await params;
  const snapshot = await readBoundedRequestText(request,1024).then(text=>JSON.parse(text)).catch(()=>null);
  const conflict = (error:string) => NextResponse.json({error},{status:409});
  try {
    const row = await findExactPreviewOrder(orderId);
    const matches = (a:unknown,b:unknown) => Date.parse(claimTime(a) ?? '') === Date.parse(claimTime(b) ?? '');
    const executionId = String(row?.error_message).match(/\(execution (\d{1,30})\)/)?.[1];
    if (!row || row.orderId !== orderId || !executionId || row.error_type !== 'w2b_stopped_pending' ||
        !matches(snapshot?.updatedAt,row.updated_at) || !matches(snapshot?.startedAt,row.started_at)) {
      return conflict('The order changed. Refresh and check its current status.');
    }
    const decision = await observeWorkflowFailure(executionId,'recover',undefined,{id:row.id,updatedAt:row.updated_at});
    if (decision.action !== 'reconciled') return conflict('reason' in decision && decision.reason ||
      'The stopped run could not be verified. Inspect Workflow details before retrying.');
    return NextResponse.json({success:true});
  } catch {
    return conflict('Unable to confirm recovery. Refresh the order and check Workflow details.');
  }
}
