import { scanStoppedW3Claims } from '@/lib/w3-claim-recovery';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { splitCronExcludedOrders } from '@/lib/cron-order-guards';
import { runRepoWorkflowWatchdog } from '@/lib/workflow-watchdog';

export const dynamic = 'force-dynamic';
// Note: Cron jobs require Node.js runtime, not Edge

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const cronSecret = process.env.CRON_SECRET;
const n8nWebhookUrl = process.env.N8N_HEALTH_MONITOR_WEBHOOK_URL;

type StuckOrderRow = {
  id: number;
  orderId?: string | null;
  amazon_order_id?: string | null;
  root_order_id?: string | null;
  current_workflow?: string | null;
  started_at?: string | null;
  retry_count?: number | null;
  customer_email?: string | null;
  customer_name?: string | null;
};

type RetryOrderRow = {
  id: number;
  orderId?: string | null;
  amazon_order_id?: string | null;
  root_order_id?: string | null;
  next_workflow?: string | null;
  retry_count?: number | null;
  error_type?: string | null;
  character_hash?: string | null;
  one_manifest_url?: string | null;
  customer_email?: string | null;
  customer_name?: string | null;
};

type OrphanedOrderRow = {
  id: number;
  orderId?: string | null;
  amazon_order_id?: string | null;
  root_order_id?: string | null;
  orphan_reason?: string | null;
  error_type?: string | null;
  execution_status?: string | null;
  next_workflow?: string | null;
  current_workflow?: string | null;
  customer_email?: string | null;
  customer_name?: string | null;
};

/**
 * GET /api/cron/health-monitor
 * 
 * Vercel Cron job that checks Supabase for stuck/retry/orphaned orders and only calls n8n if work exists.
 * Runs every 10 minutes to replace n8n polling from W1.2, W1.3, W1.4.
 * 
 * Returns early (0 n8n executions) if:
 * - No stuck orders found
 * - No retry-ready orders found
 * - No orphaned orders found
 * 
 * Calls n8n webhook (1 execution) if:
 * - Any of the above conditions have work
 */
export async function GET(request: NextRequest) {
  // Verify cron secret (security)
  const authHeader = request.headers.get('authorization');
  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    console.error('[Cron Health Monitor] Unauthorized - missing or invalid CRON_SECRET');
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!supabaseUrl || !supabaseKey) {
    console.error('[Cron Health Monitor] Supabase credentials not configured');
    return NextResponse.json(
      { error: 'Supabase credentials not configured' },
      { status: 500 }
    );
  }

  const supabase = createClient(supabaseUrl, supabaseKey);
  const executionId = `health-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const startTime = Date.now();
  const metrics = {
    stuckQueryMs: 0,
    retryQueryMs: 0,
    orphanedQueryMs: 0,
    watchdogMs: 0,
    webhookCallMs: 0,
    totalMs: 0
  };

  const logExcludedTestOrders = (
    label: string,
    excluded: Array<{ summary: { reason: string; orderId: string | null; amazonOrderId: string | null; rootOrderId: string | null; customerEmail: string | null } }>,
  ): void => {
    if (excluded.length === 0) return;

    console.warn(`[Cron Health Monitor] [${executionId}] Skipping ${excluded.length} explicit test/smoke order(s) from ${label}:`, {
      label,
      count: excluded.length,
      orders: excluded.slice(0, 20).map((entry) => entry.summary),
    });
  };

  console.log(`[Cron Health Monitor] [${executionId}] Starting execution at ${new Date().toISOString()}`);

  try {
    // Gelato claims require provider recovery, including after lease expiry.
    const { data: owned, error: ownershipError } = await supabase.from('orders').select('id')
      .eq('print_provider', 'gelato').not('print_submission_id', 'is', null);
    if (ownershipError) throw new Error('Gelato recovery ownership lookup failed');
    const providerOwnedIds = new Set((owned ?? []).map((order) => order.id));
    const assemblyClaims = await scanStoppedW3Claims().catch(() => ({checked: 0, markedForReview: 0, unavailable: 1}));
    // 1. Check for stuck orders (processing > 30 minutes)
    const stuckQueryStart = Date.now();
    const stuckThreshold = new Date(Date.now() - 30 * 60 * 1000);
    const { data: stuckOrdersRaw, error: stuckError } = await supabase
      .from('orders')
      .select('execution_status,error_type,product_info,book_specs,print_provider,print_book_id,print_format_id,print_config_version,next_workflow,current_workflow,workflow_step,one_manifest_url,id,"orderId",amazon_order_id,root_order_id,current_workflow,started_at,retry_count,error_message,customer_email,customer_name')
      .eq('execution_status', 'processing')
      .lt('started_at', stuckThreshold.toISOString())
      .or('current_workflow.is.null,current_workflow.neq.3')
      .or('error_type.is.null,error_type.neq.w2b_stopped_pending')
      // Exclude orders that are legitimately idle (approval, done, post-fulfillment)
      .not('workflow_step', 'in', '("customer_approval","done","print_fulfillment")');
    metrics.stuckQueryMs = Date.now() - stuckQueryStart;
    const {
      included: stuckOrders,
      excluded: excludedStuckOrders,
    } = splitCronExcludedOrders(((stuckOrdersRaw as StuckOrderRow[] | null) || []).filter((order) => !providerOwnedIds.has(order.id)));
    logExcludedTestOrders('stuck_order_scan', excludedStuckOrders);

    if (stuckError) {
      console.error(`[Cron Health Monitor] [${executionId}] Failed to fetch stuck orders:`, {
        error: stuckError.message,
        code: stuckError.code,
        details: stuckError.details,
        duration: `${metrics.stuckQueryMs}ms`
      });
    } else {
      const stuckDetails = ((stuckOrders as StuckOrderRow[] | null) || []).map((o) => ({
        orderId: o.amazon_order_id,
        workflow: o.current_workflow,
        startedAt: o.started_at,
        minutesStuck: o.started_at ? Math.floor((Date.now() - new Date(o.started_at).getTime()) / 1000 / 60) : null,
        retryCount: o.retry_count
      }));
      console.log(`[Cron Health Monitor] [${executionId}] Stuck orders query:`, {
        count: stuckOrders.length || 0,
        details: stuckDetails,
        duration: `${metrics.stuckQueryMs}ms`
      });
    }

    // 2. Check for retry-ready orders (error status, next_retry_at <= now, retry_count < 3)
    const retryQueryStart = Date.now();
    const { data: retryOrdersRaw, error: retryError } = await supabase
      .from('orders')
      .select('execution_status,error_type,product_info,book_specs,print_provider,print_book_id,print_format_id,print_config_version,next_workflow,current_workflow,workflow_step,one_manifest_url,id,"orderId",amazon_order_id,root_order_id,next_workflow,retry_count,error_message,error_type,character_specs,character_hash,one_manifest_url,next_retry_at,customer_email,customer_name')
      .eq('execution_status', 'error')
      .lte('next_retry_at', new Date().toISOString())
      .lt('retry_count', 3)
      .order('next_retry_at', { ascending: true })
      .limit(10);
    metrics.retryQueryMs = Date.now() - retryQueryStart;
    const {
      included: retryOrders,
      excluded: excludedRetryOrders,
    } = splitCronExcludedOrders(((retryOrdersRaw as RetryOrderRow[] | null) || []).filter((order) => !providerOwnedIds.has(order.id)));
    logExcludedTestOrders('retry_order_scan', excludedRetryOrders);

    if (retryError) {
      console.error(`[Cron Health Monitor] [${executionId}] Failed to fetch retry orders:`, {
        error: retryError.message,
        code: retryError.code,
        details: retryError.details,
        duration: `${metrics.retryQueryMs}ms`
      });
    } else {
      const retryDetails = ((retryOrders as RetryOrderRow[] | null) || []).map((o) => ({
        orderId: o.amazon_order_id,
        workflow: o.next_workflow,
        retryCount: o.retry_count,
        errorType: o.error_type,
        hasManifest: !!o.one_manifest_url,
        hasCharacterHash: !!o.character_hash
      }));
      console.log(`[Cron Health Monitor] [${executionId}] Retry orders query:`, {
        count: retryOrders.length || 0,
        details: retryDetails,
        duration: `${metrics.retryQueryMs}ms`
      });
    }

    // 3. Check for orphaned orders (using RPC function)
    // Exclude orders that are already in the stuck query to avoid duplicate processing
    const orphanedQueryStart = Date.now();
    const { data: orphanedOrdersRpc, error: orphanedError } = await supabase.rpc('get_orphaned_orders');
    
    // Filter out orders that are already being processed as stuck
    // This prevents orders stuck 30-60 minutes from being processed by both paths
    const stuckOrderIds = new Set(stuckOrders.map((o) => o.id));
    const orphanedCandidates = (orphanedOrdersRpc as OrphanedOrderRow[] | null) || [];
    const orphanedIds = orphanedCandidates.map(row => row.id);
    const guardRows = orphanedIds.length ? await supabase.from('orders').select('*').in('id', orphanedIds) : { data: [], error: null };
    if (guardRows.error) throw new Error('Orphaned order admission lookup failed');
    const guardById = new Map((guardRows.data ?? []).map(row => [row.id, row]));
    const orphanedOrdersFiltered = orphanedCandidates.filter(row => guardById.has(row.id)).map(row => ({ ...row, ...guardById.get(row.id) })).filter((o) => {
      // Exclude processing orders that are already in stuck query
      // (orphaned query catches processing orders > 1 hour, but stuck query catches > 30 minutes)
      if (providerOwnedIds.has(o.id) || (o.execution_status === 'processing' && o.current_workflow === '3') || o.error_type === 'w3_assembly_failed' || o.error_type === 'w2b_stopped_pending' || (o.execution_status === 'processing' && stuckOrderIds.has(o.id))) {
        return false; // Already being processed as stuck
      }
      return true; // Include all other orphaned orders
    });
    const {
      included: orphanedOrders,
      excluded: excludedOrphanedOrders,
    } = splitCronExcludedOrders(orphanedOrdersFiltered);
    logExcludedTestOrders('orphaned_order_scan', excludedOrphanedOrders);
    metrics.orphanedQueryMs = Date.now() - orphanedQueryStart;

    if (orphanedError) {
      console.error(`[Cron Health Monitor] [${executionId}] Failed to fetch orphaned orders:`, {
        error: orphanedError.message,
        code: orphanedError.code,
        details: orphanedError.details,
        duration: `${metrics.orphanedQueryMs}ms`
      });
    } else {
      const orphanedDetails = (orphanedOrders || []).map((o) => ({
        orderId: o.amazon_order_id,
        orphanReason: o.orphan_reason,
        executionStatus: o.execution_status,
        workflow: o.next_workflow || o.current_workflow
      }));
      console.log(`[Cron Health Monitor] [${executionId}] Orphaned orders query:`, {
        count: orphanedOrders.length || 0,
        details: orphanedDetails,
        duration: `${metrics.orphanedQueryMs}ms`
      });
    }

    // 4. Count work items
    const stuckCount = stuckOrders.length || 0;
    const retryCount = retryOrders.length || 0;
    const orphanedCount = orphanedOrders.length || 0;
    const totalWork = stuckCount + retryCount + orphanedCount;

    let workflowWatchdog: Awaited<ReturnType<typeof runRepoWorkflowWatchdog>> | null = null;
    try {
      const watchdogStart = Date.now();
      workflowWatchdog = await runRepoWorkflowWatchdog();
      metrics.watchdogMs = Date.now() - watchdogStart;
      console.log(`[Cron Health Monitor] [${executionId}] Workflow watchdog summary:`, {
        ...workflowWatchdog,
        duration: `${metrics.watchdogMs}ms`,
      });
    } catch (watchdogError: unknown) {
      metrics.watchdogMs = 0;
      console.error(`[Cron Health Monitor] [${executionId}] Workflow watchdog failed:`, {
        error: watchdogError instanceof Error ? watchdogError.message : String(watchdogError),
      });
    }

    // 5. If no work, return early (0 n8n executions)
    if (totalWork === 0) {
      metrics.totalMs = Date.now() - startTime;
      console.log(`[Cron Health Monitor] [${executionId}] No work found - skipped n8n call:`, {
        stuck: stuckCount,
        retries: retryCount,
        orphaned: orphanedCount,
        total: totalWork,
        metrics,
        totalDuration: `${metrics.totalMs}ms`
      });
      return NextResponse.json({
        skipped: true,
        reason: 'no_work',
        executionId,
        stuckCount: 0,
        retryCount: 0,
        orphanedCount: 0,
        workflowWatchdog,
        assemblyClaims,
        metrics,
        timestamp: new Date().toISOString()
      });
    }

    if (!n8nWebhookUrl) {
      return NextResponse.json({ error: 'W1.5 webhook URL is not configured', executionId, assemblyClaims }, { status: 503 });
    }
    // 6. Work exists - call n8n webhook (1 execution)
    const payload = {
      stuck: stuckOrders,
      retries: retryOrders,
      orphaned: orphanedOrders
    };

    console.log(`[Cron Health Monitor] [${executionId}] Found work - calling n8n webhook:`, {
      stuck: stuckCount,
      retries: retryCount,
      orphaned: orphanedCount,
      total: totalWork,
      stuckOrderIds: stuckOrders.map((o) => o.amazon_order_id),
      retryOrderIds: retryOrders.map((o) => o.amazon_order_id),
      orphanedOrderIds: orphanedOrders.map((o) => o.amazon_order_id),
    });

    const webhookStart = Date.now();
    const webhookResponse = await fetch(n8nWebhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    metrics.webhookCallMs = Date.now() - webhookStart;

    if (!webhookResponse.ok) {
      const errorText = await webhookResponse.text();
      metrics.totalMs = Date.now() - startTime;
      console.error(`[Cron Health Monitor] [${executionId}] n8n webhook failed:`, {
        status: webhookResponse.status,
        statusText: webhookResponse.statusText,
        error: errorText.substring(0, 500),
        workFound: {
          stuck: stuckCount,
          retries: retryCount,
          orphaned: orphanedCount,
          total: totalWork
        },
        webhookDuration: `${metrics.webhookCallMs}ms`,
        totalDuration: `${metrics.totalMs}ms`
      });
      return NextResponse.json(
        {
          error: 'n8n webhook call failed',
          executionId,
          status: webhookResponse.status,
          details: errorText.substring(0, 500),
          workFound: {
            stuckCount,
            retryCount,
            orphanedCount,
            total: totalWork
          },
          workflowWatchdog,
          assemblyClaims,
          metrics
        },
        { status: 502 }
      );
    }

    const webhookData = await webhookResponse.json().catch(() => ({}));
    metrics.totalMs = Date.now() - startTime;

    console.log(`[Cron Health Monitor] [${executionId}] Successfully triggered n8n:`, {
      workProcessed: {
        stuck: stuckCount,
        retries: retryCount,
        orphaned: orphanedCount,
        total: totalWork
      },
      stuckOrderIds: stuckOrders.map((o) => o.amazon_order_id),
      retryOrderIds: retryOrders.map((o) => o.amazon_order_id),
      orphanedOrderIds: orphanedOrders.map((o) => o.amazon_order_id),
      webhookStatus: webhookResponse.status,
      webhookDuration: `${metrics.webhookCallMs}ms`,
      totalDuration: `${metrics.totalMs}ms`,
      n8nExecutions: 1
    });

    return NextResponse.json({
      success: true,
      message: 'Health monitor triggered',
      executionId,
      workProcessed: {
        stuckCount,
        retryCount,
        orphanedCount,
        total: totalWork
      },
      stuckOrderIds: stuckOrders.map((o) => o.amazon_order_id),
      retryOrderIds: retryOrders.map((o) => o.amazon_order_id),
      orphanedOrderIds: orphanedOrders.map((o) => o.amazon_order_id),
      workflowWatchdog,
      assemblyClaims,
      metrics,
      n8nExecutions: 1,
      timestamp: new Date().toISOString(),
      webhookResponse: webhookData
    });

  } catch (error: unknown) {
    metrics.totalMs = Date.now() - startTime;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[Cron Health Monitor] [${executionId}] Unexpected error:`, {
      error: message,
      stack: error instanceof Error ? error.stack : null,
      name: error instanceof Error ? error.name : 'UnknownError',
      metrics,
      totalDuration: `${metrics.totalMs}ms`
    });
    return NextResponse.json(
      {
        error: 'Internal server error',
        executionId,
        details: message,
        metrics,
        timestamp: new Date().toISOString()
      },
      { status: 500 }
    );
  }
}
