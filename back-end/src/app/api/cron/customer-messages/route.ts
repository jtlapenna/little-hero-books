import { matchesGelatoSecret } from '@/lib/books/gelato-webhook';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'private, no-store' };
  const url = new URL(request.url);
  const token = request.headers.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (url.origin !== 'https://admin.littleherolabs.com' || url.search ||
      !matchesGelatoSecret(token ?? null, process.env.LHL_CUSTOMER_MESSAGES_KEY) ||
      (request.body && !(await request.body.getReader().read()).done)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
  }
  const mode = request.headers.get('x-messages-mode');
  if (mode !== 'check' && mode !== 'sync') return Response.json({ error: 'Missing mode' }, { status: 400, headers });
  const checkOnly = mode === 'check';
  try {
    const [{ runWebsiteNotifications }, { processPreviewReminders }, { supabase }, { getAmazonSpApiConfig },
      { amazonPreviewMessagingEnabled }] = await Promise.all([
      import('@/lib/books/amazon-tracking'), import('@/lib/notifications/process-preview-reminders'),
      import('@/lib/supabase-client'), import('@/lib/amazon-sp-api'), import('@/lib/notifications/amazon-messaging-enabled'),
    ]);
    const amazonReady = amazonPreviewMessagingEnabled() && getAmazonSpApiConfig().ok &&
      process.env.AMAZON_SANDBOX_MODE?.trim().toLowerCase() !== 'true';
    // Separate failure domains. Neither job can dispatch workflows or authorize printing.
    const [web, preview] = await Promise.allSettled([
      runWebsiteNotifications(supabase, checkOnly),
      processPreviewReminders(supabase, { scheduled: true, checkOnly: checkOnly || !amazonReady }),
    ]);
    const website = web.status === 'fulfilled' ? web.value : { errors: 1, review: 0 };
    const reminders = preview.status === 'fulfilled' ? {
      pending: preview.value.processed, verified: preview.value.debug.verified, sent: preview.value.sent,
      skipped: preview.value.skipped, errors: preview.value.errors.length,
    } : { errors: 1 };
    const errors = website.errors + website.review + reminders.errors + Number(!amazonReady);
    return Response.json({ checkOnly, amazonReady, website, reminders, errors }, { headers, status: errors ? 503 : 200 });
  } catch {
    return Response.json({ error: 'Customer message check unavailable' }, { headers, status: 503 });
  }
}
