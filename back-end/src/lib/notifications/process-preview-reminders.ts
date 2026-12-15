import { previewMutationReady } from '@/lib/customer-preview-access';
import { customerRevisionsRemaining } from '@/lib/customer-corrections';
/**
 * Process preview reminders: send reminder-day-1 or reminder-day-2 for orders in
 * "pending" approval (Amazon Message Center, or email for D2C).
 *
 * Also runs independently of the order router on the customer messages schedule.
 * 24h and 48h send; from PREVIEW_AUTO_APPROVAL_HOURS (default 72) nothing is sent. Nothing approves
 * an order automatically, so no message may say that it has.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { getActivePreviewToken as realGetActivePreviewToken } from '@/lib/preview-tokens';
import { sendAmazonPreviewMessage as realSendAmazonPreviewMessage, getAmazonOrderIdForMessaging } from '@/lib/notifications/amazon-message-center';
import { sendD2CPreviewEmail as realSendD2CPreviewEmail } from '@/lib/notifications/d2c-email';
import { amazonPreviewMessagingEnabled } from '@/lib/notifications/amazon-messaging-enabled';
import { isOvernightTestOrder, OVERNIGHT_TEST_SKIP_REASON } from '@/lib/messaging/test-order-guard';
import { isCancelledOrder } from '@/lib/order-cancellation';
import { isCancelledInAmazon as realIsCancelledInAmazon, markOrderCancelled } from '@/lib/amazon-cancellations';
import { reserveReminderSlot } from '@/lib/notifications/reminder-limit';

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
    verified: number;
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
  isCancelledInAmazon: typeof realIsCancelledInAmazon;
}

export async function processPreviewReminders(
  supabase: SupabaseClient,
  options?: { autoApprovalHours?: number; scheduled?: boolean; checkOnly?: boolean },
  dependencies: Partial<PreviewReminderDependencies> = {}
): Promise<ProcessPreviewRemindersResult> {
  const getActivePreviewToken = dependencies.getActivePreviewToken ?? realGetActivePreviewToken;
  const sendAmazonPreviewMessage = dependencies.sendAmazonPreviewMessage ?? realSendAmazonPreviewMessage;
  const sendD2CPreviewEmail = dependencies.sendD2CPreviewEmail ?? realSendD2CPreviewEmail;
  const isCancelledInAmazon = dependencies.isCancelledInAmazon ?? realIsCancelledInAmazon;
  const hoursFromEnv = parseInt(String(process.env.PREVIEW_AUTO_APPROVAL_HOURS || '72'), 10);
  const effectiveHours = Number.isFinite(options?.autoApprovalHours)
    ? options!.autoApprovalHours!
    : Number.isFinite(hoursFromEnv)
      ? hoursFromEnv
      : 72;
  
  const amazonNotificationsEnabled = amazonPreviewMessagingEnabled();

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
      ordersFound: 0, verified: 0,
      amazonNotificationsEnabled,
      skippedReasons,
    },
  };

  console.log('[Preview Reminders] Config:', { amazonNotificationsEnabled, effectiveHours });

  let pending = supabase
    .from('orders')
    // Purpose: only consider pending approvals, but still double-check before sending to avoid races.
    .select('id, orderId, amazon_order_id, product_info, platform, customer_email, customer_approval_status, customer_approval_approved_at, customer_approval_requested_at, preview_reminder_sent, character_specs, revision_count, execution_status')
    .eq('customer_approval_status', 'pending')
    .not('customer_approval_requested_at', 'is', null);

  if (options?.scheduled) {
    pending = pending.gte('customer_approval_requested_at', new Date(Date.now() - 72 * 3600_000).toISOString());
  }
  const { data: orders, error: fetchError } = await pending;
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

    if (isCancelledOrder(row)) {
      result.skipped += 1;
      addSkipReason('cancelled');
      continue;
    }

    const orderId = getOrderId(row);
    const amazonOrderId = getAmazonOrderIdForMessaging(row);
    const childName = getChildName(row);
    const sent = row.preview_reminder_sent ?? null;
    const d2c = isD2C(row);

    if (!Number.isFinite(hoursSince) || hoursSince < 0 || hoursSince >= effectiveHours) {
      result.skipped += 1;
      addSkipReason('review_window_ended');
      continue;
    }
    const token = await getActivePreviewToken(orderId);
    if (!token) {
      result.errors.push(`Order ${orderId}: no active preview token`);
      continue;
    }

    // Resolve the link first. An archive and reimport can reuse the book ID
    // but cannot reuse the row we selected for this reminder.
    const latest = await supabase.from('orders')
      .select('*')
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
    if (isCancelledOrder(current)) {
      result.skipped += 1;
      addSkipReason('cancelled');
      continue;
    }
    const recordSent = async (kind: 'reminder-day-1' | 'reminder-day-2') => {
      const { data, error } = await supabase.from('orders')
        .update({ preview_reminder_sent: kind, updated_at: new Date().toISOString() })
        .eq('id', row.id).eq('customer_approval_status', 'pending')
        .eq('customer_approval_requested_at', requestedAt).select('id').single();
      if (error || data?.id !== row.id) throw new Error('Reminder sent but order state could not be confirmed');
    };

    const previewUrl = `${customerSiteUrl}/approve/${token.token}`;
    const revisionsRemaining = customerRevisionsRemaining(row.revision_count ?? 0);

    try {
      if (options?.scheduled) {
        // A successful send must match this exact review link, order row, channel and recipient.
        // Never revive an old preview, use a marketplace relay address or send to a test order.
        const address = row.customer_email?.trim();
        const validTarget = d2c
          ? address && !/@(?:[^@.]+\.)*amazon\./i.test(address) && !amazonOrderId && current.purchase_date
          : row.platform === 'amazon' && amazonOrderId && /^\d{3}-\d{7}-\d{7}$/.test(amazonOrderId);
        if (!validTarget || !token.id || token.orderRowId !== row.id || current.book_specs?.testMode === true ||
            !previewMutationReady(current) || current.customer_approval_required === false || current.shipped_at ||
            ['cancelled','canceled','refunded'].includes(current.status) ||
            !(Date.parse(token.expiresAt) > Date.now() + 30 * 60_000)) {
          result.skipped++;
          addSkipReason('ineligible_or_expiring');
          continue;
        }
        const evidence = await supabase.from('notification_logs').select('id')
          .eq('order_id', orderId).eq('preview_token_id', token.id)
          .eq('notification_type', d2c ? 'email' : 'amazon_message')
          .eq('recipient', d2c ? address! : 'amazon:' + amazonOrderId)
          .eq('status', 'sent').limit(1);
        if (evidence.error || !evidence.data?.length) {
          result.errors.push('Review link has no matching successful send');
          continue;
        }
        result.debug.verified++;
      }

      let kind: 'reminder-day-1' | 'reminder-day-2';
      if (hoursSince >= REMINDER_HOURS_DAY_2) {
        if (sent === 'reminder-day-2' || sent === 'auto-approval') continue;
        kind = 'reminder-day-2';
      } else if (hoursSince >= REMINDER_HOURS_DAY_1) {
        if (sent != null && sent !== '') continue;
        kind = 'reminder-day-1';
      } else {
        continue;
      }

      const email = row.customer_email?.trim();
      if (d2c && !email) {
        result.errors.push(`Order ${orderId}: D2C order missing customer_email`);
        continue;
      }
      if (!d2c && !(amazonOrderId && amazonNotificationsEnabled)) continue;

      // Ask Amazon now: a cancelled order must not be reminded, and if Amazon cannot say, wait.
      if (!d2c) {
        let cancelled: boolean;
        try {
          cancelled = await isCancelledInAmazon(amazonOrderId!);
        } catch {
          result.errors.push(`Order ${orderId}: could not confirm with Amazon that it is not cancelled`);
          continue;
        }
        if (cancelled) {
          result.skipped += 1;
          addSkipReason('cancelled');
          if (!options?.checkOnly) await markOrderCancelled(supabase, current);
          continue;
        }
      }

      if (options?.checkOnly) {
        addSkipReason('check_only');
        continue;
      }
      if (options?.scheduled) {
        // Some provider failures are ambiguous. Never retry a failed attempt every 15 minutes.
        const failures = await supabase.from('notification_logs').select('id')
          .eq('order_id', orderId).eq('preview_token_id', token.id).eq('status', 'failed')
          .gte('created_at', new Date(Date.now() - 24 * 3600_000).toISOString()).limit(1);
        if (failures.error || failures.data?.length) {
          result.errors.push('Recent failed delivery requires review');
          continue;
        }
      }
      const slot = await reserveReminderSlot(supabase, {
        orderId,
        channel: d2c ? 'email' : 'amazon_message',
        recipient: d2c ? email! : `amazon:${amazonOrderId}`,
        previewTokenId: token.id,
      });
      if (!slot.allowed) {
        result.skipped += 1;
        addSkipReason('messaged_in_last_day');
        continue;
      }

      // A send that throws may still have gone out, so its reservation is left in place.
      const response = d2c
        ? await sendD2CPreviewEmail({
          previewTokenId: token.id,
          to: email!,
          previewUrl,
          childName,
          reminderType: kind,
          orderId,
        })
        : await sendAmazonPreviewMessage({
          amazonOrderId: amazonOrderId!,
          reminderType: kind,
          previewUrl,
          childName,
          revisionsRemaining,
        });
      await slot.finish(response.success, response.success ? kind : response.error);
      if (response.success) {
        result.sent += 1;
        await recordSent(kind);
      } else {
        result.errors.push(`Order ${orderId} ${kind}: ${response.error}`);
      }
    } catch (err: any) {
      result.errors.push(`Order ${orderId}: ${err?.message ?? err}`);
    }
  }

  return result;
}
