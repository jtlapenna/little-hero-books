/**
 * The one on/off rule for Amazon preview messages (first message and reminders).
 * An explicit AMAZON_PREVIEW_NOTIFICATIONS_ENABLED wins; otherwise they are on in production.
 * Do not test VERCEL_ENV alone: Cloudflare never sets it, which silently turned reminders off.
 */
export function amazonPreviewMessagingEnabled(): boolean {
  const flag = (process.env.AMAZON_PREVIEW_NOTIFICATIONS_ENABLED
    || process.env.NEXT_PUBLIC_AMAZON_PREVIEW_NOTIFICATIONS_ENABLED || '').trim().toLowerCase();
  if (flag) return flag === 'true';
  return process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
}
