import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

async function main() {
  Object.assign(process.env, {
    SUPABASE_URL: 'https://db.example.test',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic',
    BACKEND_API_TOKEN: 'synthetic-admin',
  });
  const originalFetch = globalThis.fetch;
  const original = { id: 71, orderId: 'BOOK-A', amazon_order_id: 'ROOT', root_order_id: 'ROOT',
    updated_at: '2025-12-12T01:00:00', customer_name: 'Example Reader', customer_email: 'example@example.test',
    print_provider: 'lulu', lulu_status: 'DELIVERED', lifecycle_status: 'active' };
  let current = original;
  let fault = '';
  let cron = false;
  let gelato = false;
  const savedVersion = '2025-12-13T00:00:00';
  let archivedVersion = '';
  const attempts: number[] = [];
  const updates: URL[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://db.example.test');
    if (url.pathname.endsWith('/rpc/archive_order_version')) {
      const args = JSON.parse(String(init?.body));
      attempts.push(args.p_row_id);
      archivedVersion = args.p_updated_at;
      if (args.p_row_id !== current.id || args.p_order_id !== current.orderId) return json({status:'changed'});
      return json({status:'archived', archivedAt:'2026-12-12T12:00:00Z'});
    }
    if (url.pathname.endsWith('/archived_orders')) return json({message:'archive unavailable'}, 400);
    if (!url.pathname.endsWith('/orders')) throw Error('Unexpected request');
    if (fault) return json({message:'read failure'}, 400);
    if (init?.method === 'PATCH') {
      updates.push(url);
      // The book was reimported between the lifecycle scan and its update.
      if (url.searchParams.get('id') !== 'eq.' + current.id) return json([]);
      return json([{id:current.id,updated_at:savedVersion}]);
    }
    if (gelato) return json(url.searchParams.get('print_provider') === 'eq.gelato' ? [{
      ...current, print_provider:'gelato', gelato_status:'delivered', gelato_order_type:'order',
      gelato_updated_at: original.updated_at,
    }] : []);
    if (cron) {
      const status = url.searchParams.get('lulu_status');
      if (status === 'eq.DELIVERED') return json([original]);
      if (status?.includes('SHIPPED')) return json([
        {...original, updated_at:null},
        {...original, lulu_status:'SHIPPED', shipped_at:original.updated_at},
      ]);
      return json([]);
    }
    if (url.searchParams.get('order')?.includes('created_at')) return json([current, {...original,id:72,orderId:null}]);
    return json(current);
  };
  try {
    const { GET } = await import('../src/app/api/orders/route');
    const { POST } = await import('../src/app/api/admin/orders/archive-bulk/route');
    const { buildOrderListItem } = await import('../src/lib/status-display');
    const root = 'https://admin.example.test/api/';
    const list = (query = '') => GET(new NextRequest(root + 'orders' + query));
    const bulk = (body: unknown) => POST(new NextRequest(root + 'admin/orders/archive-bulk', {
      method: 'POST', headers: { authorization:'Bearer synthetic-admin' }, body: JSON.stringify(body),
    }));
    const rows = await (await list()).json();
    const item = buildOrderListItem(rows[0]);
    assert.equal(item.archiveRowId, original.id);
    assert.equal(rows[1].archiveRowId, undefined, 'Amazon-only fallback is not an archive target');
    const selection = {orderId:item.orderId, rowId:item.archiveRowId};
    const batch = {orders:[selection]};
    assert.equal((await bulk(batch)).status, 200);
    current = {...original,id:73};
    assert.equal((await bulk(batch)).status, 409);
    assert.equal((await bulk({orderIds:[original.orderId]})).status, 400);
    assert.equal((await bulk({orders:[selection,{orderId:'partial'}]})).status, 400);
    assert.equal((await bulk({orders:[selection,{orderId:'overflow', rowId:2147483648}]})).status, 400);
    assert.deepEqual(attempts,[71,71]);
    assert.equal((await list('?include_archived=true')).status,503);
    fault = 'orders';
    assert.equal((await list()).status,503);
    fault = '';
    cron = true;
    const { processOrderLifecycle } = await import('../src/lib/order-lifecycle');
    const { supabase } = await import('../src/lib/supabase-client');
    const result = await processOrderLifecycle(supabase);
    assert.equal(result.markedDelivered, 0);
    assert.equal(updates.length, 3);
    for (const [i, url] of updates.entries()) {
      assert.equal(url.searchParams.get('id'), 'eq.71');
      assert.equal(url.searchParams.get('updated_at'), i === 1 ? 'is.null' : 'eq.' + original.updated_at);
    }
    gelato = true;
    const due = await processOrderLifecycle(supabase);
    assert.deepEqual(due, { markedDelivered:1, archived:1, errors:[] });
    assert.equal(archivedVersion, savedVersion);
    console.log('Archive queue identity, replay, failed reads and scheduled delivery races passed');
  } finally {
    globalThis.fetch = originalFetch;
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
