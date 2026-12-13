import { matchesGelatoSecret } from '@/lib/books/gelato-webhook';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'private, no-store' };
  const url = new URL(request.url);
  const token = request.headers.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (url.origin !== 'https://admin.littleherolabs.com' || url.search ||
      !matchesGelatoSecret(token ?? null, process.env.LHL_AMAZON_TRACKING_KEY) ||
      (request.body && !(await request.body.getReader().read()).done)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
  }
  const mode = request.headers.get('x-tracking-mode');
  if (mode !== 'check' && mode !== 'sync') return Response.json({ error: 'Missing mode' }, { status: 400, headers });
  try {
    const [{ runAmazonTracking }, { supabase }] = await Promise.all([
      import('@/lib/books/amazon-tracking'), import('@/lib/supabase-client'),
    ]);
    const summary = await runAmazonTracking(supabase, mode === 'check');
    return Response.json(summary, { headers, status: summary.errors || summary.review ? 503 : 200 });
  } catch {
    return Response.json({ error: 'Tracking check unavailable' }, { headers, status: 503 });
  }
}
