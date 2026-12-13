import { customerRevisionsRemaining } from '@/lib/customer-corrections';
/**
 * Process preview reminders: send reminder-day-1, reminder-day-2, or auto-approval
 * message via Amazon Message Center for orders in "pending" approval.
 *
 * Designed to run from the router cron (no extra Vercel cron needed).
 * Uses PREVIEW_AUTO_APPROVAL_HOURS (default 72) for 24h / 48h / 72h buckets.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { getActivePreviewToken as realGetActivePreviewToken } from '@/lib/preview-tokens';
import { sendAmazonPreviewMessage as realSendAmazonPreviewMessage, getAmazonOrderIdForMessaging } from '@/lib/notifications/amazon-message-center';
import { sendD2CPreviewEmail as realSendD2CPreviewEmail } from '@/lib/notifications/d2c-email';
import { isOvernightTestOrder, OVERNIGHT_TEST_SKIP_REASON } from '@/lib/messaging/test-order-guard';

const REMINDER_HOURS_DAY_1 = 24;
const REMINDER_HOURS_DAY_2 = 48;

export interface ProcessPreviewRemindersResult {
  processed: number;
  sent: number;
  skipped: number;
  errors: string[];
  debug: {
    ordersFound: number;
    amazonNotificationsEnabled: boolean;
    skippedReasons: Record<string, number>;
  };
}

function getOrderId(row: any): string {
  return (
    row.order_id ??
    row.orderId ??
    (row.id != null ? String(row.id) : '')
  );
}

function getChildName(row: any): string | undefined {
  const cs = row.character_specs;
  if (!cs || typeof cs !== 'object') return undefined;
  return cs.childName ?? cs.child_name;
}

/** Injectable collaborators (defaults are the real ones); lets tests count send calls. */
export interface PreviewReminderDependencies {
  getActivePreviewToken: typeof realGetActivePreviewToken;
  sendAmazonPreviewMessage: typeof realSendAmazonPreviewMessage;
  sendD2CPreviewEmail: typeof realSendD2CPreviewEmail;
}

export async function processPreviewReminders(
  supabase: SupabaseClient,
  options?: { autoApprovalHours?: number },
  dependencies: Partial<PreviewReminderDependencies> = {}
): Promise<ProcessPreviewRemindersResult> {
  const getActivePreviewToken = dependencies.getActivePreviewToken ?? realGetActivePreviewToken;
  const sendAmazonPreviewMessage = dependencies.sendAmazonPreviewMessage ?? realSendAmazonPreviewMessage;
  const sendD2CPreviewEmail = dependencies.sendD2CPreviewEmail ?? realSendD2CPreviewEmail;
  const hoursFromEnv = parseInt(String(process.env.PREVIEW_AUTO_APPROVAL_HOURS || '72'), 10);
  const effectiveHours = Number.isFinite(options?.autoApprovalHours)
    ? options!.autoApprovalHours!
    : Number.isFinite(hoursFromEnv)
      ? hoursFromEnv
      : 72;
  
  const amazonNotificationsEnabled =
    (process.env.AMAZON_PREVIEW_NOTIFICATIONS_ENABLED ?? '').trim().toLowerCase() === 'true' ||
    process.env.VERCEL_ENV === 'production';

  const skippedReasons: Record<string, number> = {};
  const addSkipReason = (reason: string) => {
    skippedReasons[reason] = (skippedReasons[reason] || 0) + 1;
  };

  const result: ProcessPreviewRemindersResult = {
    processed: 0,
    sent: 0,
    skipped: 0,
    errors: [],
    debug: {
      ordersFound: 0,
      amazonNotificationsEnabled,
      skippedReasons,
    },
  };

  console.log('[Preview Reminders] Config:', { amazonNotificationsEnabled, effectiveHours });

  const { data: orders, error: fetchError } = await supabase
    .from('orders')
    // Purpose: only consider pending approvals, but still double-check before sending to avoid races.
    .select('id, orderId, amazon_order_id, product_info, platform, customer_email, customer_approval_status, customer_approval_approved_at, customer_approval_requested_at, preview_reminder_sent, character_specs, revision_count')
    .eq('customer_approval_status', 'pending')
    .not('customer_approval_requested_at', 'is', null);

  if (fetchError) {
    result.errors.push(`Fetch pending orders: ${fetchError.message}`);
    return result;
  }

  result.debug.ordersFound = orders?.length ?? 0;
  console.log(`[Preview Reminders] Found ${result.debug.ordersFound} orders pending approval`);

  if (!orders?.length) return result;

  const isProduction =
    process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
  const customerSiteUrl =
    (process.env.CUSTOMER_SITE_URL ?? '').replace(/\/+$/, '') ||
    (isProduction ? 'https://littleherolabs.com' : 'http://localhost:4321');

  const platform = (row: Pick<(typeof orders)[number], 'platform'>) => (row.platform ?? 'amazon') as string;
  const isD2C = (r: (typeof orders)[number]) => platform(r) === 'd2c';

  for (const row of orders) {
    result.processed += 1;
    const requestedAt = row.customer_approval_requested_at;
    if (!requestedAt) continue;

    // Marked overnight test orders never get a 24h/48h/72h message. Skip BEFORE any
    // token/send/state write so preview_reminder_sent stays untouched and no retry is queued.
    if (isOvernightTestOrder(row)) {
      result.skipped += 1;
      addSkipReason(OVERNIGHT_TEST_SKIP_REASON);
      continue;
    }

    const requested = new Date(requestedAt).getTime();
    const now = Date.now();
    const hoursSince = (now - requested) / (1000 * 60 * 60);

    const orderId = getOrderId(row);
    const amazonOrderId = getAmazonOrderIdForMessaging(row);
    const childName = getChildName(row);
    const sent = row.preview_reminder_sent ?? null;
    const d2c = isD2C(row);

    const token = await getActivePreviewToken(orderId);
    if (!token) {
      result.errors.push(`Order ${orderId}: no active preview token`);
      continue;
    }

    // Resolve the link first. An archive and reimport can reuse the book ID
    // but cannot reuse the row we selected for this reminder.
    const latest = await supabase.from('orders')
      .select('id, orderId, amazon_order_id, product_info, platform, customer_email, customer_approval_status, customer_approval_approved_at, customer_approval_requested_at, preview_reminder_sent')
      .eq('id', row.id).single();
    const current = latest.data;
    if (latest.error) {
      result.errors.push(`Order ${orderId}: could not recheck reminder eligibility`);
      continue;
    }
    if (!current || current.id !== row.id || getOrderId(current) !== orderId ||
        token.orderId !== orderId || (token.orderRowId != null && token.orderRowId !== row.id) ||
        current.customer_approval_requested_at !== requestedAt ||
        (current.preview_reminder_sent ?? null) !== sent || isOvernightTestOrder(current) ||
        platform(current) !== platform(row) || current.customer_email !== row.customer_email ||
        getAmazonOrderIdForMessaging(current) !== amazonOrderId) {
      result.skipped += 1;
      addSkipReason('order_changed');
      continue;
    }
    if (current.customer_approval_status !== 'pending' || current.customer_approval_approved_at) {
      result.skipped += 1;
      addSkipReason('already_approved');
      continue;
    }
    const recordSent = async (kind: 'auto-approval' | 'reminder-day-1' | 'reminder-day-2') => {
      const { data, error } = await supabase.from('orders')
        .update({ preview_reminder_sent: kind, updated_at: new Date().toISOString() })
        .eq('id', row.id).eq('customer_approval_status', 'pending')
        .eq('customer_approval_requested_at', requestedAt).select('id').single();
      if (error || data?.id !== row.id) throw new Error('Reminder sent but order state could not be confirmed');
    };

    const previewUrl = `${customerSiteUrl}/approve/${token.token}`;
    const revisionsRemaining = customerRevisionsRemaining(row.revision_count ?? 0);

    try {
      if (hoursSince >= effectiveHours) {
        if (sent === 'auto-approval') continue;
        if (d2c) {
          if (!row.customer_email?.trim()) {
            result.errors.push(`Order ${orderId}: D2C order missing customer_email`);
            continue;
          }
          const response = await sendD2CPreviewEmail({
            previewTokenId: token.id,
            to: row.customer_email.trim(),
            previewUrl,
            childName,
            reminderType: 'auto-approval',
            orderId,
          });
          if (response.success) {
            result.sent += 1;
            await recordSent('auto-approval');
          } else {
            result.errors.push(`Order ${orderId} auto-approval email: ${response.error}`);
          }
        } else if (amazonOrderId && amazonNotificationsEnabled) {
          const response = await sendAmazonPreviewMessage({
            amazonOrderId,
            reminderType: 'auto-approval',
            previewUrl,
            childName,
            revisionsRemaining,
          });
          if (response.success) {
            result.sent += 1;
            await recordSent('auto-approval');
          } else {
            result.errors.push(`Order ${orderId} auto-approval message: ${response.error}`);
          }
        }
        continue;
      }

      if (hoursSince >= REMINDER_HOURS_DAY_2) {
        if (sent === 'reminder-day-2' || sent === 'auto-approval') continue;
        if (d2c) {
          if (!row.customer_email?.trim()) {
            result.errors.push(`Order ${orderId}: D2C order missing customer_email`);
            continue;
          }
          const response = await sendD2CPreviewEmail({
            previewTokenId: token.id,
            to: row.customer_email.trim(),
            previewUrl,
            childName,
            reminderType: 'reminder-day-2',
            orderId,
          });
          if (response.success) {
            result.sent += 1;
            await recordSent('reminder-day-2');
          } else {
            result.errors.push(`Order ${orderId} reminder-day-2 email: ${response.error}`);
          }
        } else if (amazonOrderId && amazonNotificationsEnabled) {
          const response = await sendAmazonPreviewMessage({
            amazonOrderId,
            reminderType: 'reminder-day-2',
            previewUrl,
            childName,
            revisionsRemaining,
          });
          if (response.success) {
            result.sent += 1;
            await recordSent('reminder-day-2');
          } else {
            result.errors.push(`Order ${orderId} reminder-day-2: ${response.error}`);
          }
        }
        continue;
      }

      if (hoursSince >= REMINDER_HOURS_DAY_1) {
        if (sent != null && sent !== '') continue;
        if (d2c) {
          if (!row.customer_email?.trim()) {
            result.errors.push(`Order ${orderId}: D2C order missing customer_email`);
            continue;
          }
          const response = await sendD2CPreviewEmail({
            previewTokenId: token.id,
            to: row.customer_email.trim(),
            previewUrl,
            childName,
            reminderType: 'reminder-day-1',
            orderId,
          });
          if (response.success) {
            result.sent += 1;
            await recordSent('reminder-day-1');
          } else {
            result.errors.push(`Order ${orderId} reminder-day-1 email: ${response.error}`);
          }
        } else if (amazonOrderId && amazonNotificationsEnabled) {
          const response = await sendAmazonPreviewMessage({
            amazonOrderId,
            reminderType: 'reminder-day-1',
            previewUrl,
            childName,
            revisionsRemaining,
          });
          if (response.success) {
            result.sent += 1;
            await recordSent('reminder-day-1');
          } else {
            result.errors.push(`Order ${orderId} reminder-day-1: ${response.error}`);
          }
        }
      }
    } catch (err: any) {
      result.errors.push(`Order ${orderId}: ${err?.message ?? err}`);
    }
  }

  return result;
}
