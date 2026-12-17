import type { SupabaseClient } from '@supabase/supabase-js';
import { isCancelledOrder } from '@/lib/order-cancellation';
import { z } from 'zod';
import { getAccessToken, getAmazonSpApiConfig } from '@/lib/amazon-sp-api';
import { anyOvernightTestOrder } from '@/lib/messaging/test-order-guard';
import { getGelatoOrder } from './gelato-api-client';
import { refreshGelatoSubmission, type GelatoLifecycleDependencies } from './gelato-lifecycle';
import { gelatoLifecycleRuntime } from './gelato-lifecycle-runtime';
import { deliverGelatoNotification, type GelatoNotificationDeliveryDependencies } from './gelato-notification-delivery';
import { gelatoNotificationRuntime } from './gelato-notification-runtime';
import { gelatoObject } from './gelato-notification-target';
import { GelatoSavedSnapshotSchema } from './gelato-submission';

// Include the first live Amazon draft. Never replay historic/test notifications.
export const trackingLaunch = '2026-12-13T00:00:00Z';
const amazonId = /^\d{3}-\d{7}-\d{7}$/;
const Candidate = z.object({ id: z.string().uuid(), root_order_id: z.string().regex(amazonId) });
// Website checkout uses a UUID root, including for multi-book purchases.
const WebsiteCandidate = Candidate.extend({ root_order_id: z.string().uuid() });
const websiteLaunch = '2026-12-15T18:40:00Z';
type Candidate = z.infer<typeof Candidate>;
type Notice = { id: string; notification_type: string; delivery_state: string };
export function trackingConfigured() {
  return /^[a-f0-9]{64}$/.test(process.env.LHL_AMAZON_TRACKING_KEY ?? '') &&
    process.env.AMAZON_SANDBOX_MODE?.trim().toLowerCase() !== 'true' && getAmazonSpApiConfig().ok;
}

type Dependencies = {
  lifecycle: GelatoLifecycleDependencies;
  delivery: GelatoNotificationDeliveryDependencies;
  notices: () => Promise<Notice[]>;
};

export async function syncAmazonBook(candidate: Candidate, checkOnly: boolean, signal: AbortSignal, deps: Dependencies) {
  return syncSubmission(Candidate.parse(candidate), 'amazon', checkOnly, signal, deps);
}

export async function syncWebsiteBook(candidate: Candidate, checkOnly: boolean, signal: AbortSignal, deps: Dependencies) {
  return syncSubmission(WebsiteCandidate.parse(candidate), 'd2c', checkOnly, signal, deps);
}

async function syncSubmission(candidate: Candidate, channel: 'amazon' | 'd2c', checkOnly: boolean, signal: AbortSignal, deps: Dependencies) {
  const { id, root_order_id: root } = candidate;
  const { lifecycle, delivery } = deps;
  const context = await lifecycle.store.load(id);
  const saved = GelatoSavedSnapshotSchema.parse(context.submission.request_snapshot);
  if (context.submission.id !== id || context.submission.root_order_id !== root ||
      context.submission.request_state !== 'submitted' || !context.providerOrders.length ||
      !context.members.length || !lifecycle.loadOrder) throw Error('Unverified submission');
  const rows = await Promise.all(context.members.map(m => lifecycle.loadOrder!(m.child_order_key)));
  if (anyOvernightTestOrder(rows) || rows.some(row => gelatoObject(row?.book_specs).testMode === true)) {
    return { skipped: true, delivered: 0, review: false };
  }
  const orders = new Map<string, Record<string, unknown>>();
  for (const [index, member] of context.members.entries()) {
    const row = rows[index];
    const target = saved.notificationTargets?.find(t => t.childOrderId === member.child_order_id);
    if (!row || row.id !== member.child_order_id || row.orderId !== member.child_order_key ||
        row.print_submission_id !== id || row.print_provider !== 'gelato' ||
        target?.platform !== channel || target.childOrderKey !== member.child_order_key) throw Error('Unverified book');
    if (channel === 'amazon') {
      if ((row.amazon_order_id ?? row.root_order_id) !== root || target.amazonOrderId !== root) throw Error('Unverified Amazon order');
    } else if (row.platform !== 'd2c' || row.root_order_id !== root || row.amazon_order_id != null ||
        target.amazonOrderId != null || !target.customerEmail || target.customerEmail !== row.customer_email ||
        /@(?:[^@.]+\.)*amazon\./i.test(target.customerEmail) || !row.purchase_date || isCancelledOrder(row) ||
        (!row.customer_approval_approved_at && !(row.customer_approval_status === 'admin_override' && row.customer_approval_required === false)) ||
        ['cancelled','canceled','refunded'].includes(String(row.status))) {
      throw Error('Unverified website order');
    }
    orders.set(member.child_order_key, row);
  }
  const ids = new Set(context.providerOrders.map(o => o.provider_order_id));
  let notificationHold = false;
  const refreshed = await refreshGelatoSubmission(id, {
    loadOrder: async key => orders.get(key) ?? null,
    notificationFrom: lifecycle.notificationFrom,
    verifyStoredFile: lifecycle.verifyStoredFile,
    get: async key => {
      if (!ids.has(key) || !lifecycle.get) throw Error('Unexpected Gelato order');
      return lifecycle.get(key);
    },
    store: {
      load: async () => context,
      transition: async (name, args) => {
        if (args.p_submission_id !== id || !['apply_gelato_provider_snapshots','hold_gelato_provider_refresh'].includes(name)) {
          throw Error('Unexpected tracking operation');
        }
        if (Array.isArray(args.p_notification_holds) && args.p_notification_holds.length) notificationHold = true;
        if (!checkOnly) return lifecycle.store.transition(name, args);
      },
    },
  });
  let delivered = 0;
  let review = refreshed.needsAttention || notificationHold;
  if (checkOnly || review) return { skipped: false, delivered, review };
  for (const notice of await deps.notices()) {
    if (notice.delivery_state === 'held' || notice.delivery_state === 'ambiguous') review = true;
    const type = notice.notification_type;
    const matches = channel === 'amazon' ? type.startsWith('amazon-shipped:') :
      type === 'd2c-printing' || type.startsWith('d2c-shipped:');
    if (!matches || !['pending', 'failed', 'delivering'].includes(notice.delivery_state)) continue;
    const result = await deliverGelatoNotification(notice.id, {
      ...delivery,
      ready: payload => {
        if (!(delivery.ready?.(payload) ?? true)) return false;
        if (payload.kind === 'amazon-shipped') {
          return channel === 'amazon' && payload.amazonOrderId === root && ids.has(payload.providerOrderId) &&
            payload.childOrderKeys.every(key => orders.has(key)) && Boolean(payload.packageReferenceId) &&
            type === 'amazon-shipped:' + payload.providerOrderId + ':' + payload.packageId;
        }
        const row = orders.get(payload.childOrderKeys[0]);
        if (channel !== 'd2c' || !row || payload.childOrderKeys.length !== 1 || payload.childOrderIds.length !== 1 ||
            row.id !== payload.childOrderIds[0] || row.customer_email !== payload.email.to) return false;
        return payload.kind === 'd2c-printing' ? type === payload.kind :
          ids.has(payload.providerOrderId) && type === 'd2c-shipped:' + payload.providerOrderId + ':' + payload.packageId;
      },
    }, signal);
    if (result.delivered) delivered++;
    else review = true;
  }
  return { skipped: false, delivered, review };
}

export async function runAmazonTracking(db: SupabaseClient, checkOnly: boolean) {
  return runQueue(db, checkOnly, 'amazon');
}

export function websiteEmailConfigured() {
  return /^[a-f0-9]{64}$/.test(process.env.LHL_CUSTOMER_MESSAGES_KEY ?? '') &&
    Boolean(process.env.RESEND_API_KEY?.trim()) &&
    (process.env.D2C_EMAIL_ENABLED === 'true' || (process.env.D2C_EMAIL_ENABLED !== 'false' && process.env.NODE_ENV === 'production'));
}

export function runWebsiteNotifications(db: SupabaseClient, checkOnly: boolean) {
  return runQueue(db, checkOnly, 'd2c');
}

async function runQueue(db: SupabaseClient, checkOnly: boolean, channel: 'amazon' | 'd2c') {
  const website = channel === 'd2c';
  // PDF validation can take 10–15s. Leave time to persist the current order and
  // hand off the rest to the next oldest-first run before the hard timeout.
  const startBy = Date.now() + 25_000;
  const signal = AbortSignal.timeout(45_000);
  const summary = { checkOnly, checked: 0, delivered: 0, review: 0, errors: 0, skipped: 0 };
  const config = getAmazonSpApiConfig();
  const enabled = website ? websiteEmailConfigured() : trackingConfigured();
  if (!enabled || !process.env.GELATO_API_KEY?.trim()) return { ...summary, errors: 1, issue: 'configuration' };
  if (checkOnly && !website) {
    if (!config.ok) return { ...summary, errors: 1, issue: 'configuration' };
    try { await getAccessToken(config.config, { signal, safeLogging: true }); }
    catch { return { ...summary, errors: 1, issue: 'amazon_auth' }; }
  }
  // Oldest check first. Retain recently delivered orders for late package updates.
  const cutoff = new Date(Date.now() - 48 * 3600_000).toISOString();
  const { data, error } = await db.from('print_provider_submission_orders')
    .select('submission_id,print_provider_submissions!inner(id,root_order_id)')
    .eq('provider','gelato').eq('print_provider_submissions.provider','gelato')
    .eq('print_provider_submissions.request_state','submitted')
    .gte('print_provider_submissions.created_at', website ? websiteLaunch : trackingLaunch)
    .like('print_provider_submissions.root_order_id', website ? '________-____-____-____-____________' : '___-_______-_______')
    .not('status','in','(failed,canceled,returned)')
    .or('status.neq.delivered,last_event_at.gte.' + cutoff)
    .order('last_checked_at', { nullsFirst: true }).order('submission_id').limit(100).abortSignal(signal);
  if (error || !data) return { ...summary, errors: 1, issue: 'queue' };
  const queue = new Map<string, Candidate>();
  for (const row of data) {
    const parsed = (website ? WebsiteCandidate : Candidate).safeParse(row.print_provider_submissions);
    if (parsed.success && parsed.data.id === row.submission_id) queue.set(row.submission_id, parsed.data);
  }
  const delivery = gelatoNotificationRuntime(signal, db);
  for (const candidate of queue.values()) {
    if (signal.aborted || Date.now() >= startBy || summary.checked + summary.errors >= 6) break;
    try {
      const sync = website ? syncWebsiteBook : syncAmazonBook;
      const result = await sync(candidate, checkOnly, signal, {
        lifecycle: { ...gelatoLifecycleRuntime(signal, db), get: key => getGelatoOrder(key, { signal }) },
        // Independent per-channel opt-in. Do not activate the legacy global email sender.
        delivery: { ...delivery, enabled: !checkOnly && enabled,
          send: (payload, key, abort) => {
            if (website ? payload.kind === 'amazon-shipped' :
                payload.kind !== 'amazon-shipped' || payload.amazonOrderId !== candidate.root_order_id) throw Error('Invalid target');
            return delivery.send(payload, key, abort);
          } },
        notices: async () => {
          const result = await db.from('print_provider_submission_notifications')
            .select('id,notification_type,delivery_state').eq('submission_id', candidate.id).abortSignal(signal);
          if (result.error || !result.data) throw Error('Tracking receipts unavailable');
          return result.data;
        },
      });
      if (result.skipped) summary.skipped++;
      else summary.checked++;
      if (result.review) summary.review++;
      summary.delivered += result.delivered;
    } catch { summary.errors++; }
  }
  if (signal.aborted) summary.errors++;
  return summary;
}
