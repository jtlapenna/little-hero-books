/**
 * At most one reminder per customer in any 24 hours, counting every preview message to them.
 *
 * notification_logs is the record every send path shares. A 'pending' row reserves the slot before
 * sending; a second sender sees it and backs off, so two runs cannot both send. If the log cannot
 * be read or written, this throws and nothing is sent.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

const WINDOW_MS = 24 * 60 * 60 * 1000;

/** A preview sent again gives the customer a fresh review window, so reminders count from now. */
export function restartedReminderClock(sentAt: string) {
  return { customer_approval_requested_at: sentAt, preview_reminder_sent: null };
}

export type ReminderSlot =
  | { allowed: false }
  | { allowed: true; finish: (success: boolean, note?: string) => Promise<void> };

export async function reserveReminderSlot(
  supabase: SupabaseClient,
  input: { orderId: string; channel: 'amazon_message' | 'email'; recipient: string; previewTokenId?: string },
): Promise<ReminderSlot> {
  const recentMessages = async (): Promise<string[]> => {
    const { data, error } = await supabase.from('notification_logs').select('id')
      .eq('recipient', input.recipient)
      .in('notification_type', ['amazon_message', 'email'])
      .in('status', ['sent', 'pending'])
      .gte('created_at', new Date(Date.now() - WINDOW_MS).toISOString());
    if (error) throw new Error(`Could not check recent messages: ${error.message}`);
    return (data ?? []).map((row: { id: string }) => String(row.id));
  };
  if ((await recentMessages()).length) return { allowed: false };

  const { data, error } = await supabase.from('notification_logs').insert({
    order_id: input.orderId,
    preview_token_id: input.previewTokenId,
    notification_type: input.channel,
    status: 'pending',
    recipient: input.recipient,
    created_at: new Date().toISOString(),
  }).select('id').single();
  if (error || !data?.id) throw new Error(`Could not reserve the reminder: ${error?.message ?? 'no record'}`);
  const id = String(data.id);

  const finish = async (success: boolean, note?: string) => {
    const { error: saveError } = await supabase.from('notification_logs').update({
      status: success ? 'sent' : 'failed',
      sent_at: success ? new Date().toISOString() : null,
      error_message: note ?? null,
    }).eq('id', id);
    // A row left 'pending' still blocks another reminder for a day, which is the safe side.
    if (saveError) console.error('[Reminder limit] Could not save the send result');
  };

  if ((await recentMessages()).some(other => other !== id)) {
    await finish(false, 'Not sent: another message reached this customer in the last 24 hours');
    return { allowed: false };
  }
  return { allowed: true, finish };
}
