import { getActivePreviewToken } from '@/lib/preview-tokens';
import { customerRevisionsRemaining } from '@/lib/customer-corrections';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { getOrderFromSupabase, supabase } from '@/lib/supabase-client';
import { sendAmazonPreviewMessage, getAmazonOrderIdForMessaging } from '@/lib/notifications/amazon-message-center';
import { sendD2CPreviewEmail } from '@/lib/notifications/d2c-email';
import { isOvernightTestOrder, OVERNIGHT_TEST_SKIP_REASON } from '@/lib/messaging/test-order-guard';
import { isCancelledOrder } from '@/lib/order-cancellation';
import { isCancelledInAmazon, markOrderCancelled } from '@/lib/amazon-cancellations';
import { reserveReminderSlot, restartedReminderClock, type ReminderSlot } from '@/lib/notifications/reminder-limit';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
} as const;

const requestSchema = z.object({
  orderId: z.string().min(1, 'orderId is required'),
  token: z.string().min(1, 'token is required'),
  reminderType: z
    .enum(['initial', 'reminder-day-1', 'reminder-day-2'])
    .default('initial')
});

type RequestPayload = z.infer<typeof requestSchema>;

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 200,
    headers: corsHeaders
  });
}

export async function POST(request: NextRequest) {
  try {
    const json = await request.json();
    const parseResult = requestSchema.safeParse(json);

    if (!parseResult.success) {
      return NextResponse.json(
        {
          success: false,
          error: 'Invalid request payload',
          issues: parseResult.error.issues
        },
        { status: 400, headers: corsHeaders }
      );
    }

    const payload: RequestPayload = parseResult.data;

    const order = await getOrderFromSupabase(payload.orderId);

    if (!order) {
      return NextResponse.json(
        {
          success: false,
          error: `Order ${payload.orderId} not found`
        },
        { status: 404, headers: corsHeaders }
      );
    }

    if (order.customer_approval_status === 'admin_override') {
      return NextResponse.json({ error: 'This proof is closed for printing.' }, { status: 409 });
    }

    // Marked overnight test order: never message the customer/buyer (skip, not an error).
    if (isOvernightTestOrder(order)) {
      return NextResponse.json(
        { success: true, skipped: true, skipReason: OVERNIGHT_TEST_SKIP_REASON, reminderType: payload.reminderType },
        { status: 200, headers: corsHeaders }
      );
    }

    if (isCancelledOrder(order)) {
      return NextResponse.json(
        { success: false, error: 'This order was cancelled, so no message was sent.' },
        { status: 409, headers: corsHeaders }
      );
    }

    // Resolve delivery against the current book before either transport can run.
    const bookId = String(order.orderId ?? order.order_id ?? '');
    const exact = bookId === payload.orderId || String(order.id) === payload.orderId;
    const active = exact && bookId ? await getActivePreviewToken(bookId, { throwOnError: true }) : null;
    if (!active || active.token !== payload.token) {
      return NextResponse.json(
        { success: false, error: 'This preview is no longer current. Refresh the order.' },
        { status: 409, headers: corsHeaders }
      );
    }

    const platform = (order.platform ?? 'amazon') as string;
    const customerSiteUrl =
      (() => {
        const isProduction = process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
        return process.env.CUSTOMER_SITE_URL?.replace(/\/+$/, '') ||
          (isProduction ? 'https://littleherolabs.com' : 'http://localhost:4321');
      })();

    const childName =
      (order.character_specs && order.character_specs.childName) ||
      (order.character_specs && order.character_specs.child_name) ||
      undefined;

    const previewUrl = `${customerSiteUrl}/approve/${payload.token}`;
    const isReminder = payload.reminderType !== 'initial';
    const tooSoon = () => NextResponse.json(
      { success: false, error: 'This customer already got a message in the last 24 hours.' },
      { status: 429, headers: corsHeaders }
    );
    // A reminder is noted on the order. The preview sent again restarts the reminders instead.
    const recordSent = async () => {
      const now = new Date().toISOString();
      const { error } = isReminder
        ? await supabase.from('orders')
          .update({ preview_reminder_sent: payload.reminderType, updated_at: now })
          .eq('id', order.id)
        : await supabase.from('orders')
          .update({ ...restartedReminderClock(now), updated_at: now })
          .eq('id', order.id).eq('customer_approval_status', 'pending');
      if (error) console.error('[API] Message sent but the order was not updated');
    };

    // D2C: send preview by email (sendD2CPreviewEmail logs to notification_logs when orderId is provided)
    if (platform === 'd2c') {
      if (!order.customer_email?.trim()) {
        return NextResponse.json(
          {
            success: false,
            error: 'D2C order is missing customer_email'
          },
          { status: 400, headers: corsHeaders }
        );
      }
      let emailSlot: ReminderSlot | null = null;
      if (isReminder) {
        emailSlot = await reserveReminderSlot(supabase, {
          orderId: bookId, channel: 'email', recipient: order.customer_email.trim(), previewTokenId: active.id,
        });
        if (!emailSlot.allowed) return tooSoon();
      }
      const d2cResponse = await sendD2CPreviewEmail({
        to: order.customer_email.trim(),
        previewUrl,
        childName,
        reminderType: payload.reminderType,
        orderId: bookId,
        previewTokenId: active.id,
      });
      if (emailSlot?.allowed) {
        await emailSlot.finish(d2cResponse.success, d2cResponse.success ? payload.reminderType : d2cResponse.error);
      }
      if (d2cResponse.success) await recordSent();
      if (!d2cResponse.success) {
        return NextResponse.json(
          {
            success: false,
            error: d2cResponse.error || 'Failed to send D2C preview email'
          },
          { status: 502, headers: corsHeaders }
        );
      }
      return NextResponse.json(
        {
          success: true,
          messageId: d2cResponse.messageId,
          documentId: undefined,
          previewUrl,
          reminderType: payload.reminderType
        },
        { status: 200, headers: corsHeaders }
      );
    }

    // Amazon: send via Message Center (use parent order ID for sibling items)
    const amazonOrderId = getAmazonOrderIdForMessaging(order);
    if (!amazonOrderId) {
      return NextResponse.json(
        {
          success: false,
          error: 'Order is missing amazon_order_id (or parent for sibling)'
        },
        { status: 400, headers: corsHeaders }
      );
    }

    let cancelledInAmazon: boolean;
    try {
      cancelledInAmazon = await isCancelledInAmazon(amazonOrderId);
    } catch {
      return NextResponse.json(
        { success: false, error: 'Could not confirm with Amazon that this order is not cancelled. Nothing was sent.' },
        { status: 502, headers: corsHeaders }
      );
    }
    if (cancelledInAmazon) {
      // Holding the message matters more than the record, which the next router run retries.
      await markOrderCancelled(supabase, order).catch(() => console.error('[API] Cancellation was not recorded'));
      return NextResponse.json(
        { success: false, error: 'This order was cancelled in Amazon, so no message was sent.' },
        { status: 409, headers: corsHeaders }
      );
    }

    let slot: ReminderSlot | null = null;
    if (isReminder) {
      slot = await reserveReminderSlot(supabase, {
        orderId: bookId, channel: 'amazon_message', recipient: `amazon:${amazonOrderId}`, previewTokenId: active.id,
      });
      if (!slot.allowed) return tooSoon();
    }

    const response = await sendAmazonPreviewMessage({
      amazonOrderId,
      reminderType: payload.reminderType,
      previewUrl,
      childName,
      revisionsRemaining: customerRevisionsRemaining(order.revision_count ?? 0)
    });

    if (slot?.allowed) {
      // The reservation is this reminder's log entry.
      await slot.finish(response.success, response.success ? payload.reminderType : response.error);
    } else {
      await logNotificationAttempt({
        orderIdentifier: bookId,
        previewTokenId: active.id,
        status: response.success ? 'sent' : 'failed',
        recipient: `amazon:${amazonOrderId}`,
        errorMessage: response.error,
        messageId: response.messageId,
        documentId: response.documentId
      });
    }
    if (response.success) await recordSent();

    if (!response.success) {
      return NextResponse.json(
        {
          success: false,
          error: response.error || 'Failed to send Amazon Message Center notification',
          issues: response.issues
        },
        { status: 502, headers: corsHeaders }
      );
    }

    return NextResponse.json(
      {
        success: true,
        messageId: response.messageId,
        documentId: response.documentId,
        previewUrl,
        reminderType: payload.reminderType
      },
      { status: 200, headers: corsHeaders }
    );
  } catch (error: unknown) {
    console.error('[API] Amazon preview notification error', error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Unexpected server error'
      },
      { status: 500, headers: corsHeaders }
    );
  }
}

interface LogParams {
  orderIdentifier: string;
  previewTokenId?: string;
  status: 'sent' | 'failed';
  recipient: string;
  errorMessage?: string;
  messageId?: string;
  documentId?: string;
}

async function logNotificationAttempt(params: LogParams) {
  const now = new Date().toISOString();

  const { error } = await supabase.from('notification_logs').insert({
    order_id: params.orderIdentifier,
    preview_token_id: params.previewTokenId,
    notification_type: 'amazon_message',
    status: params.status,
    recipient: params.recipient,
    error_message: params.errorMessage || buildSuccessNote(params),
    sent_at: params.status === 'sent' ? now : null,
    created_at: now
  });

  if (error) {
    console.error('[Notification Logs] Failed to insert Amazon message log', error);
  }
}

function buildSuccessNote(params: LogParams) {
  if (params.status !== 'sent') {
    return params.errorMessage || null;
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

