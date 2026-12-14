import { assertBookReviewOwnership, compareAndSetBookReview } from '@/lib/book-review-invalidation';
import { buildCustomerPreviewFiles, customerPreviewHasReviewFlags } from '@/lib/customer-preview-files';
import { downloadManifest } from '@/lib/r2-service';
import { extractManifestKey, resolveOrderPathContext, buildManifestKeyHintOptionsFromOrderLike } from '@/lib/order-paths';
import { customerRevisionsRemaining } from '@/lib/customer-corrections';
// Fix: Remove await before .catch() in notification logging
// Fix: Include actual error reason when Amazon messaging fails
// Force deployment: Apply AWS credentials configuration
import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-wrapper';
import { createNotFoundError, createValidationError } from '@/lib/error-handler';
import { getOrderFromSupabase, supabase } from '@/lib/supabase-client';
import { ensureActivePreviewToken } from '@/lib/preview-tokens';
import { ReviewStageStatus } from '@/constants/statuses';
import { mapSupabaseOrderToOrder } from '@/lib/order-mapper';
import { sendAmazonPreviewMessage, getAmazonOrderIdForMessaging } from '@/lib/notifications/amazon-message-center';
import { sendD2CPreviewEmail } from '@/lib/notifications/d2c-email';
import { isOvernightTestOrder, OVERNIGHT_TEST_SKIP_MESSAGE, OVERNIGHT_TEST_SKIP_REASON } from '@/lib/messaging/test-order-guard';
import { resolveAmazonSpApiEnv } from '@/lib/amazon-sp-api';

interface FinalApprovalPayload {
  reviewer?: string;
  comments?: string;
  notifyCustomer?: boolean;
}

type NotificationLogWriter = {
  from(table: 'notification_logs'): {
    insert(payload: Record<string, unknown>): PromiseLike<unknown>;
  };
};

type NotificationLogInsertResult = {
  error?: { message?: string } | null;
};

type NotificationLogAttemptResult = {
  recorded: boolean;
  error?: string;
};

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function getNotificationLogInsertError(result: unknown): string | null {
  const record = toRecord(result);
  const error = (record as NotificationLogInsertResult).error;
  if (!error) {
    return null;
  }

  return error.message || JSON.stringify(error);
}

function buildAmazonPreviewNotificationLogNote(params: {
  status: 'sent' | 'failed';
  errorMessage?: string | null;
  messageId?: string | null;
  documentId?: string | null;
}) {
  if (params.status !== 'sent') {
    return params.errorMessage || 'Unknown error';
  }

  const parts = [];
  if (params.messageId) {
    parts.push(`messageId=${params.messageId}`);
  }
  if (params.documentId) {
    parts.push(`documentId=${params.documentId}`);
  }

  return parts.length > 0 ? parts.join('; ') : null;
}

async function logAmazonPreviewNotificationAttempt(params: {
  bookId: string;
  previewTokenId?: string;
  amazonOrderId: string;
  status: 'sent' | 'failed';
  errorMessage?: string | null;
  messageId?: string | null;
  documentId?: string | null;
}): Promise<NotificationLogAttemptResult> {
  const now = new Date().toISOString();
  try {
    const result = await (supabase as unknown as NotificationLogWriter)
      .from('notification_logs')
      .insert({
        order_id: params.bookId,
        preview_token_id: params.previewTokenId,
        notification_type: 'amazon_message',
        status: params.status,
        recipient: `amazon:${params.amazonOrderId}`,
        error_message: buildAmazonPreviewNotificationLogNote(params),
        sent_at: params.status === 'sent' ? now : null,
        created_at: now
      });

    const insertError = getNotificationLogInsertError(result);
    if (insertError) {
      console.error(
        '[Final Approval] Failed to log Amazon notification:',
        insertError
      );
      return { recorded: false, error: insertError };
    }

    return { recorded: true };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      '[Final Approval] Failed to log Amazon notification:',
      error
    );
    return { recorded: false, error: message };
  }
}

async function handleFinalApproval(
  request: NextRequest,
  { params }: { params: Promise<{ orderId: string }> }
) {
  const { orderId } = await params;

  if (!orderId || typeof orderId !== 'string') {
    throw createValidationError('Invalid order ID provided');
  }

  let payload: FinalApprovalPayload = {};

  if (request.body) {
    try {
      payload = await request.json();
    } catch {
      // Ignore JSON parse errors and fallback to defaults
      payload = {};
    }
  }

  const reviewer = payload.reviewer?.trim() || 'system';
  const comments = payload.comments?.trim();

  const orderRecord = await getOrderFromSupabase(orderId);

  if (!orderRecord) {
    throw createNotFoundError(`Order ${orderId} not found`);
  }

  if (String(orderRecord.orderId ?? orderRecord.order_id ?? '') !== orderId && String(orderRecord.id) !== orderId) return NextResponse.json({ error: 'An exact per-book order is required' }, { status: 404 });

  try { assertBookReviewOwnership(orderRecord, 'postPdf'); }
  catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'Book ownership could not be verified' }, { status: 409 }); }
  const stages = toRecord(orderRecord.review_stages);
  const flags = toRecord(orderRecord.flags);
  // After a correction the book is either exactly what the customer saw (the request itself reset the
  // review stages) or an operator changed a page and reviewed it again. Changed art clears manifest_3_url.
  const returning = orderRecord.workflow_step === 'customer_revision';
  const unchanged = returning && orderRecord.customer_approval_status === 'revision_requested';
  const reviewed = [stages.preBria ?? stages.pre_bria, stages.postBria ?? stages.post_bria, stages.postPdf ?? stages.post_pdf]
    .every(stage => toRecord(stage).status === 'approved');
  if (!orderRecord.manifest_3_url || orderRecord.execution_status !== 'done' ||
      !(['book_assembly_completed', 'customer_approval'].includes(String(orderRecord.workflow_step)) ||
        unchanged || (returning && orderRecord.customer_approval_status === 'not_requested')) ||
      !(unchanged || reviewed) ||
      orderRecord.has_flags === true || Object.values(flags).some(count => Number(count) > 0) || orderRecord.customer_approval_status === 'approved') {
    return NextResponse.json({ error: 'Complete and review the current unflagged book before creating customer approval.' }, { status: 409 });
  }
  try {
    const key = extractManifestKey(String(orderRecord.manifest_3_url));
    const { orderPrefix } = resolveOrderPathContext(String(orderRecord.orderId ?? orderRecord.order_id), buildManifestKeyHintOptionsFromOrderLike(orderRecord));
    if (key !== orderPrefix + '/manifests/3-manifest.json') throw new Error('Current manifest identity changed');
    const manifest = await downloadManifest(key);
    if (customerPreviewHasReviewFlags(manifest)) throw new Error('Resolve flagged preview pages before approval');
    const preview = await buildCustomerPreviewFiles(manifest, orderPrefix, new Date(Date.now() + 60000).toISOString());
    if (!preview.ready) throw new Error('Current preview is incomplete');
  } catch { return NextResponse.json({ error: 'The current complete book preview could not be verified.' }, { status: 409 }); }

  const nowIso = new Date().toISOString();
  const existingRequestedAt: string | undefined =
    orderRecord.customer_approval_requested_at || undefined;
  // Re-opening after a correction starts the reminder clock again. Keeping the first date would
  // let the next reminder run tell the customer the book was auto-approved.
  const reopening = returning || orderRecord.customer_approval_status === 'revision_requested';
  const requestedAt = (!reopening && existingRequestedAt) || nowIso;

  const existingStages = orderRecord.review_stages || {};

  // Re-opening an unchanged book signs off the stages the customer's request reset.
  const signedOff = (stage: any) => unchanged && stage?.status !== 'approved'
    ? { ...(stage || {}), status: ReviewStageStatus.APPROVED, reviewedAt: nowIso, reviewer }
    : stage || { status: ReviewStageStatus.PENDING };
  const updatedReviewStages = {
    preBria: signedOff(existingStages.preBria || existingStages.pre_bria),
    postBria: signedOff(existingStages.postBria || existingStages.post_bria),
    postPdf: {
      ...(existingStages.postPdf || existingStages.post_pdf || {}),
      status: ReviewStageStatus.APPROVED,
      reviewedAt: nowIso,
      reviewer,
      comments: comments ?? (existingStages.postPdf?.comments || existingStages.post_pdf?.comments)
    }
  };

  const committed = await compareAndSetBookReview(orderRecord, {
    updated_at: nowIso, status: 'pending_customer_approval',
    human_approved: true, human_reviewed_at: nowIso, human_reviewer: reviewer,
    review_stages: updatedReviewStages,
    workflow_step: 'customer_approval',
    customer_approval_required: true,
    customer_approval_status: 'pending',
    customer_approval_requested_at: requestedAt,
    ...(reopening ? { preview_reminder_sent: null } : {}),
    // Clear W3 processing state so health monitor doesn't flag as "stuck"
    execution_status: 'done',
    started_at: null,
    current_workflow: null,
  });

  if (!committed) return NextResponse.json({ error: 'Book changed during approval; refresh and review it again.' }, { status: 409 });

  const { record: previewToken, created: tokenCreated } =
    await ensureActivePreviewToken(String(orderRecord.orderId ?? orderRecord.order_id), orderRecord.id);
  
  // Determine customer site URL based on environment
  // In production, use littleherolabs.com; in development, use localhost
  const isProduction = process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
  const customerSiteUrl = process.env.CUSTOMER_SITE_URL?.replace(/\/+$/, '') || 
    (isProduction ? 'https://littleherolabs.com' : 'http://localhost:4321');
  const previewUrl = `${customerSiteUrl}/approve/${previewToken.token}`;

  const updatedOrderRecord = await getOrderFromSupabase(orderId);
  if (!updatedOrderRecord || updatedOrderRecord.id !== orderRecord.id) {
    return NextResponse.json({ error: 'Book changed before notification. Refresh the order.' }, { status: 409 });
  }
  const mappedOrder = await mapSupabaseOrderToOrder(updatedOrderRecord);

  if (mappedOrder) {
    mappedOrder.customerApprovalRequestedAt =
      mappedOrder.customerApprovalRequestedAt || requestedAt;
    mappedOrder.customerPreview = {
      token: previewToken.token,
      url: previewUrl,
      requestedAt,
      expiresAt: previewToken.expiresAt,
    };
  }

  // Check if notifications are enabled (handle whitespace and case variations)
  // Try multiple ways to read the env var (Next.js can cache env vars)
  // IMPORTANT: In Vercel, env vars must be set in Project Settings → Environment Variables
  // and the deployment must be rebuilt after adding them
  // 
  // WORKAROUND: If the env var isn't set, default to enabled in production (force redeploy)
  // This is a workaround for Vercel env var not being available despite being set in UI
  const rawEnvVar = process.env.AMAZON_PREVIEW_NOTIFICATIONS_ENABLED || 
                    process.env.NEXT_PUBLIC_AMAZON_PREVIEW_NOTIFICATIONS_ENABLED ||
                    null;
  const envValue = rawEnvVar?.trim().toLowerCase();
  
  // Default to enabled in production if not explicitly set (since user has it set in Vercel UI)
  // This is a workaround for Vercel env var not being available despite being set
  // Note: isProduction is already declared above (line 83), reusing it here
  const sandboxModeRaw = process.env.AMAZON_SANDBOX_MODE?.trim().toLowerCase();
  const sandboxMode = sandboxModeRaw === 'true';
  
  // Reuse isProduction from line 83 (no duplicate declaration)
  // Enable notifications if:
  // 1. Explicitly set to 'true', OR
  // 2. In production (default behavior when env var not available - workaround for Vercel env var issue)
  //    We enable by default in production since user confirmed both vars are set in Vercel UI
  // WORKAROUND: Enable in production regardless of env vars (they're not being read correctly from Vercel)
  // Always enable in production as workaround for Vercel env var injection issue
  const notificationsEnabled = envValue === 'true' || isProduction; // Force new deployment
  
  // Always log for debugging (helps diagnose env var issues)
  // This will appear in Vercel function logs
  console.log('[Final Approval] Amazon messaging config check:', {
    rawEnvVar: rawEnvVar || 'undefined',
    trimmed: envValue || 'undefined',
    enabled: notificationsEnabled,
    isProduction,
    sandboxModeRaw: sandboxModeRaw || 'undefined',
    sandboxMode,
    defaultingToEnabled: !rawEnvVar && isProduction,
    nodeEnv: process.env.NODE_ENV,
    vercelEnv: process.env.VERCEL_ENV,
    allAmazonKeys: Object.keys(process.env)
      .filter(k => k.toUpperCase().includes('AMAZON') || k.toUpperCase().includes('PREVIEW'))
      .map(k => `${k}=${process.env[k]?.substring(0, 10)}...`)
      .join(', ')
  });

  const platform = (orderRecord.platform ?? 'amazon') as string;
  // Use parent order ID for Amazon Messaging when this is a sibling (second+ item)
  const amazonOrderId = getAmazonOrderIdForMessaging(orderRecord);

  const notificationResult: {
    attempted: boolean;
    sent: boolean;
    reason?: string;
    response?: unknown;
    channel?: 'email' | 'amazon_message';
    skipped?: boolean;
    skipReason?: string;
    logRecorded?: boolean;
    logError?: string;
  } = {
    attempted: false,
    sent: false
  };

  // D2C: send preview link by email
  if (payload.notifyCustomer === false) {
    notificationResult.reason = 'Customer notification withheld by operator.';
  } else if (isOvernightTestOrder(orderRecord)) {
    // Marked overnight test order: skip (not an error, nothing sent or logged as sent).
    notificationResult.skipped = true;
    notificationResult.skipReason = OVERNIGHT_TEST_SKIP_REASON;
    console.warn('[Final Approval] ' + OVERNIGHT_TEST_SKIP_MESSAGE, { orderId });
  } else if (platform === 'd2c') {
    if (!orderRecord.customer_email?.trim()) {
      notificationResult.reason = 'D2C order missing customer_email.';
    } else {
      notificationResult.attempted = true;
      notificationResult.channel = 'email';
      const childName =
        (orderRecord.character_specs &&
          (orderRecord.character_specs.childName ||
            orderRecord.character_specs.child_name)) ||
        undefined;
      const response = await sendD2CPreviewEmail({
        previewTokenId: previewToken.id,
        to: orderRecord.customer_email.trim(),
        previewUrl,
        childName,
        reminderType: 'initial',
        orderId: String(orderRecord.orderId ?? orderRecord.order_id),
      });
      notificationResult.sent = response.success;
      notificationResult.response = response;
      if (!response.success) {
        notificationResult.reason = response.error ?? 'Failed to send D2C preview email.';
      }
    }
  } else if (!notificationsEnabled) {
    notificationResult.reason =
      `Amazon preview messaging disabled by configuration. (AMAZON_PREVIEW_NOTIFICATIONS_ENABLED=${rawEnvVar || 'not set'}, production=${isProduction}, sandbox=${sandboxMode}, sandboxRaw=${sandboxModeRaw || 'not set'})`;
  } else if (!amazonOrderId) {
    notificationResult.reason = 'Order is missing amazon_order_id (or parent for sibling).';
  } else if (!mappedOrder) {
    notificationResult.reason = 'Unable to map order for notification.';
  } else {
    // Amazon: send via Message Center (amazonOrderId is orderRecord.amazon_order_id)
    notificationResult.attempted = true;
    notificationResult.channel = 'amazon_message';

    try {
      // First, check configuration before attempting to send
      const { getAmazonMessagingConfig } = await import('@/lib/notifications/amazon-message-center');
      const configCheck = getAmazonMessagingConfig(true); // Force refresh
      
      if (!configCheck.ok) {
        // Configuration is invalid - provide detailed error
        const missingVars = configCheck.issues
          .map(issue => {
            const path = Array.isArray(issue.path) ? issue.path.join('.') : String(issue.path);
            return `${path}: ${issue.message}`;
          })
          .join('; ');
        
        notificationResult.sent = false;
        notificationResult.reason = `Configuration incomplete: ${missingVars}`;
        notificationResult.response = {
          success: false,
          error: configCheck.error,
          issues: configCheck.issues,
        };
        const logResult = await logAmazonPreviewNotificationAttempt({
          previewTokenId: previewToken.id,
          bookId: String(orderRecord.orderId ?? orderRecord.order_id),
          amazonOrderId,
          status: 'failed',
          errorMessage: notificationResult.reason,
        });
        notificationResult.logRecorded = logResult.recorded;
        notificationResult.logError = logResult.error;
        if (!logResult.recorded) {
          notificationResult.response = {
            ...toRecord(notificationResult.response),
            logError: logResult.error,
          };
        }
        
        // Log detailed diagnostic info
        const resolvedAmazonEnv = resolveAmazonSpApiEnv();
        console.error('[Final Approval] Amazon messaging config check failed:', {
          error: configCheck.error,
          issues: configCheck.issues,
          envVars: {
            lwaClientId: resolvedAmazonEnv.lwaClientId ? 'SET' : 'MISSING',
            lwaClientSecret: resolvedAmazonEnv.lwaClientSecret ? 'SET' : 'MISSING',
            lwaRefreshToken: resolvedAmazonEnv.lwaRefreshToken ? 'SET' : 'MISSING',
            sellerId: resolvedAmazonEnv.sellerId ? 'SET' : 'MISSING',
            marketplaceId: resolvedAmazonEnv.marketplaceId || 'NOT SET (using default)',
            spRegion: resolvedAmazonEnv.spRegion || 'NOT SET (using default)',
            AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ? 'SET' : 'MISSING',
            AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ? 'SET' : 'MISSING',
            AWS_REGION: process.env.AWS_REGION || 'NOT SET (using default)',
            CUSTOMER_SITE_URL: process.env.CUSTOMER_SITE_URL || 'NOT SET (using default)',
          }
        });
      } else {
        const revisionsRemaining = customerRevisionsRemaining(orderRecord.revision_count ?? 0);
        const childName =
          (orderRecord.character_specs &&
            (orderRecord.character_specs.childName ||
              orderRecord.character_specs.child_name)) ||
          undefined;

        const response = await sendAmazonPreviewMessage({
          amazonOrderId,
          reminderType: 'initial',
          previewUrl,
          childName,
          revisionsRemaining
        });

        notificationResult.response = response;
        notificationResult.sent = response.success;

        // If sending failed, include the error reason
        if (!response.success) {
          notificationResult.reason = response.error ||
            (response.issues && response.issues.length > 0
              ? `Configuration issues: ${response.issues.map(i => i.message || i.path.join('.')).join(', ')}`
              : 'Unknown error sending Amazon message');
        }

        const logResult = await logAmazonPreviewNotificationAttempt({
          previewTokenId: previewToken.id,
          bookId: String(orderRecord.orderId ?? orderRecord.order_id),
          amazonOrderId,
          status: response.success ? 'sent' : 'failed',
          errorMessage: response.success ? null : response.error || 'Unknown error',
          messageId: response.messageId ?? null,
          documentId: response.documentId ?? null,
        });
        notificationResult.logRecorded = logResult.recorded;
        notificationResult.logError = logResult.error;
        if (!logResult.recorded) {
          notificationResult.response = {
            ...toRecord(notificationResult.response),
            logError: logResult.error,
          };
        }
      }
    } catch (error: unknown) {
      notificationResult.sent = false;
      
      // Include COMPREHENSIVE error information for troubleshooting
      const errorRecord = toRecord(error);
      const errorDetails = toRecord(errorRecord.details || errorRecord.response);
      const firstError = Array.isArray(errorDetails.errors)
        ? toRecord(errorDetails.errors[0])
        : {};
      const errorCode =
        typeof errorRecord.code === 'string'
          ? errorRecord.code
          : typeof firstError.code === 'string'
            ? firstError.code
            : undefined;
      const errorStatus =
        typeof errorRecord.status === 'number' || typeof errorRecord.status === 'string'
          ? errorRecord.status
          : undefined;
      const errorMessage =
        error instanceof Error
          ? error.message
          : typeof errorRecord.message === 'string'
            ? errorRecord.message
            : 'Failed to send Amazon notification.';
      const errorPath = typeof errorRecord.path === 'string' ? errorRecord.path : 'unknown';
      const errorUrl = typeof errorRecord.url === 'string' ? errorRecord.url : 'unknown';
      
      // Build detailed error message with all available info
      let detailedReason = errorMessage;
      if (errorCode) {
        detailedReason += ` (Code: ${errorCode})`;
      }
      if (errorStatus) {
        detailedReason += ` (HTTP ${errorStatus})`;
      }
      if (errorPath && errorPath !== 'unknown') {
        detailedReason += ` (Endpoint: ${errorPath})`;
      }
      if (firstError.details) {
        detailedReason += ` | Details: ${JSON.stringify(firstError.details)}`;
      }
      
      notificationResult.reason = detailedReason;
      const logResult = await logAmazonPreviewNotificationAttempt({
        previewTokenId: previewToken.id,
        bookId: String(orderRecord.orderId ?? orderRecord.order_id),
        amazonOrderId,
        status: 'failed',
        errorMessage: detailedReason,
      });
      notificationResult.logRecorded = logResult.recorded;
      notificationResult.logError = logResult.error;
      
      // Log FULL error details for server-side diagnosis
      console.error('[Final Approval] Amazon preview notification error - COMPLETE DIAGNOSTICS:', {
        message: errorMessage,
        code: errorCode,
        status: errorStatus,
        path: errorPath,
        url: errorUrl,
        details: errorDetails,
        fullError: error,
        stack: error instanceof Error ? error.stack : undefined
      });
    }
  }

  if (mappedOrder?.customerPreview) {
    mappedOrder.customerPreview.notification = {
      status: notificationResult.skipped ? 'suppressed' : notificationResult.sent
        ? 'sent'
        : notificationResult.reason
          ? 'failed'
          : 'not_sent',
      channel: notificationResult.channel,
      sentAt: notificationResult.sent ? nowIso : undefined,
      createdAt: nowIso,
      errorMessage: notificationResult.sent ? undefined : notificationResult.reason,
    };
  }

  return NextResponse.json({
    success: true,
    message: tokenCreated
      ? 'Final approval recorded and preview token generated.'
      : 'Final approval already recorded; reusing existing preview token.',
    orderId,
    token: previewToken.token,
    previewUrl,
    requestedAt,
    tokenCreated,
    order: mappedOrder,
    notification: notificationResult
  });
}

export const POST = withErrorHandling(handleFinalApproval);
