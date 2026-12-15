import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

// Offline proof that an order carrying product_info._overnight_test === true never produces a
// customer/buyer message on any backend path, and that unmarked orders still reach the sender.
// Every transport is intercepted: Supabase is an in-memory PostgREST fake, Resend and Amazon hosts
// are counted (never contacted). Any other host fails the test.

Object.assign(process.env, {
  BACKEND_API_TOKEN:'synthetic-guard-signing-at-least-thirty-two',
  CLOUDFLARE_ACCOUNT_ID:'synthetic-guard',R2_ACCESS_KEY_ID:'synthetic-guard-access',R2_SECRET_ACCESS_KEY:'synthetic-guard-secret',
  SUPABASE_URL: 'https://guard-db.example.test', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-guard-service',
  RESEND_API_KEY: 'synthetic-guard-resend', D2C_EMAIL_ENABLED: 'true', AMAZON_PREVIEW_NOTIFICATIONS_ENABLED: 'true',
  AMAZON_PRINT_SUBMITTED_NOTIFICATIONS_ENABLED: 'true', CUSTOMER_SITE_URL: 'https://site.example.test',
  AMAZON_SP_API_CLIENT_ID: 'synthetic-client', AMAZON_SP_API_CLIENT_SECRET: 'synthetic-secret',
  AMAZON_SP_API_REFRESH_TOKEN: 'synthetic-refresh', AMAZON_SP_API_SELLER_ID: 'SYNTHETICSELLER',
  AWS_ACCESS_KEY_ID: 'synthetic-aws', AWS_SECRET_ACCESS_KEY: 'synthetic-aws-secret',
});
delete process.env.AMAZON_SANDBOX_MODE;

type Row = Record<string, any>;
const tables: Record<string, Row[]> = {};
let resendCalls = 0, amazonCalls = 0;
let tokenReadFailed = false;
let archiveDuringRead = false;
let replaceAfterIssuance = false;
let amazonFake: ((url: URL) => Response | null) | null = null;
const sentBodies: string[] = [];
const original = globalThis.fetch;
const logs: string[] = [];
const keep = { log: console.log, warn: console.warn, error: console.error, info: console.info };
const quiet = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };

function matches(row: Row, key: string, filter: string): boolean {
  if (['select', 'limit', 'order', 'offset'].includes(key)) return true;
  if (filter.startsWith('gte.')) return Date.parse(row[key]) >= Date.parse(filter.slice(4));
  if (filter.startsWith('eq.')) return String(row[key]) === filter.slice(3);
  if (filter.startsWith('is.null')) return row[key] == null;
  if (filter.startsWith('not.is.null')) return row[key] != null;
  if (filter.startsWith('in.')) return filter.slice(4, -1).split(',').includes(String(row[key]));
  if (filter.startsWith('ilike.')) return String(row[key] ?? '').toLowerCase().startsWith(filter.slice(6).replace(/%$/, '').toLowerCase());
  return true;
}

globalThis.fetch = async (input, init) => {
  const request = input instanceof Request ? input : new Request(input, init), url = new URL(request.url);
  if (url.host === 'api.resend.com') { resendCalls++; sentBodies.push(await request.text()); return Response.json({ id: 'synthetic-message' }); }
  if (url.host.endsWith('amazon.com')) {
    amazonCalls++;
    // Message text, and the attachment uploaded alongside it.
    if (request.method === 'PUT' || (request.method === 'POST' && url.pathname.startsWith('/messaging/'))) sentBodies.push(await request.text());
    return amazonFake?.(url) ?? Response.json({ error: 'synthetic_blocked' }, { status: 401 });
  }
  if (url.host === 'little-hero-orders.synthetic-guard.r2.cloudflarestorage.com') {
    assert.equal(request.method,'GET');
    const prefix='book-finding-our-inner-voice/orders/GUARD-FA';
    assert.equal(url.pathname,'/'+prefix+'/manifests/3-manifest.json');
    return Response.json({orderId:'GUARD-FA',pageLabels:['p00','p01'],pagePreviewImages:[0,1].map(n=>({pageLabel:'p0'+n,r2Key:prefix+'/preview-images/p0'+n+'.png'})),pngGeneration:{coverImageR2Key:prefix+'/preview-images/cover.png'},summary:{readyForBook:true}});
  }
  assert.equal(url.origin, 'https://guard-db.example.test', `Unexpected host ${url.host}`);
  const table = url.pathname.replace('/rest/v1/', '');
  if (table === 'preview_tokens' && tokenReadFailed) return Response.json({message:'lookup failed'},{status:400});
  const rows = (tables[table] ??= []);
  if (archiveDuringRead && table === 'orders') {
    archiveDuringRead = false;
    tables.preview_tokens[0].expires_at = '1970-01-01T00:00:00Z';
    rows.shift();
  }
  const selected = rows.filter(row => [...url.searchParams].every(([key, filter]) => matches(row, key, filter)));
  const single = request.headers.get('accept')?.includes('vnd.pgrst.object');
  const respond = (data: Row[], status = 200) => Response.json(single ? data[0] ?? null : data, { status });
  if (request.method === 'GET' || request.method === 'HEAD') return respond(selected);
  if (request.method === 'PATCH') { const patch = await request.json(); selected.forEach(row => Object.assign(row, patch)); return respond(selected); }
  if (request.method === 'POST') {
    const body = await request.json(), items = (Array.isArray(body) ? body : [body]).map((item: Row) => ({ id: rows.length + 1, ...item }));
    rows.push(...items);
    if (table === 'preview_tokens' && replaceAfterIssuance) {
      tables.orders = [{...tables.orders[0], id:123}];
    }
    return respond(items, 201);
  }
  return respond([]);
};

const AMAZON_ID = '111-2222222-3333333';
const marked = { _overnight_test: true, bookId: 'book-finding-our-inner-voice' };
const unmarked = { bookId: 'book-finding-our-inner-voice' };
function order(over: Row): Row {
  return { id: 1, orderId: 'GUARD-1', platform: 'd2c', amazon_order_id: null, root_order_id: null, customer_email: 'parent@example.test',
    character_specs: { childName: 'Synthetic Child' }, product_info: unmarked, ...over };
}
const reset = () => { for (const key of Object.keys(tables)) delete tables[key]; resendCalls = 0; amazonCalls = 0; };

let checks = 0;
const ok = (label: string) => { checks++; keep.log(`  ok - ${label}`); };

async function main() {
  console.log = quiet; console.warn = quiet; console.error = quiet; console.info = quiet;
  const guard = await import('../src/lib/messaging/test-order-guard');

  // 1. Marker semantics: explicit boolean true only, object or JSON string, never another signal.
  assert.equal(guard.isOvernightTestOrder({ product_info: { _overnight_test: true } }), true);
  assert.equal(guard.isOvernightTestOrder({ product_info: JSON.stringify({ _overnight_test: true }) }), true);
  for (const bad of [{ _overnight_test: 'true' }, { _overnight_test: 1 }, { _overnight_test: false }, {}, [], null, 'garbage'])
    assert.equal(guard.isOvernightTestOrder({ product_info: bad }), false);
  assert.equal(guard.isOvernightTestOrder({ orderId: 'TEST-OVERNIGHT', customer_email: 'x@example.com', product_info: {} }), false);
  assert.equal(guard.isOvernightTestOrder(null), false);
  assert.deepEqual(guard.preserveOvernightTestMarker({ product_info: marked }, { a: 1 }), { a: 1, _overnight_test: true });
  const next = { a: 1 }; assert.equal(guard.preserveOvernightTestMarker({ product_info: unmarked }, next), next);
  ok('marker is explicit; preserve helper only re-adds an existing marker');

  // 2. Preview reminders (24h/48h/72h) -> real processPreviewReminders with an injected fake sender.
  const { processPreviewReminders } = await import('../src/lib/notifications/process-preview-reminders');
  for (const platform of ['d2c', 'amazon']) for (const hours of [25, 49, 73]) for (const isMarked of [true, false]) {
    const row = order({ platform, orderId: `GUARD-${platform}-${hours}`, amazon_order_id: platform === 'amazon' ? AMAZON_ID : null,
      customer_approval_status: 'pending', customer_approval_requested_at: new Date(Date.now() - hours * 3600_000).toISOString(),
      preview_reminder_sent: null, revision_count: 0, product_info: isMarked ? marked : unmarked });
    const sends: string[] = [], updates: Row[] = [];
    reset();
    const { supabase: logDb } = await import('../src/lib/supabase-client');
    const fakeDb: any = { from: (table: string) => {
      if (table === 'notification_logs') return logDb.from(table);
      let patch: Row | undefined;
      const filters = new Map<string, unknown>();
      const chain: any = { select: () => chain,
        eq: (key:string, value:unknown) => {filters.set(key,value);return chain;}, not: () => chain,
        update: (data:Row) => {patch=data;return chain;},
        single: async () => {
          assert.equal(filters.get('id'),row.id);
          if (patch) {
            assert.equal(filters.get('customer_approval_requested_at'),row.customer_approval_requested_at);
            updates.push(patch);
          }
          return {data:row,error:null};
        },
        then: (resolve: (value: unknown) => void) => resolve({ data: [row], error: null }) }; return chain; } };
    const result = await processPreviewReminders(fakeDb, undefined, {
      getActivePreviewToken: async (orderId: string) => ({ token: 'synthetic-token', orderId, expiresAt: '2999-01-01T00:00:00Z' }) as any,
      sendD2CPreviewEmail: async (params: any) => { sends.push(`d2c:${params.reminderType}`); return { success: true, messageId: 'm' }; },
      sendAmazonPreviewMessage: async (params: any) => { sends.push(`amazon:${params.reminderType}`); return { success: true, messageId: 'm' }; },
      isCancelledInAmazon: async () => false,
    });
    const expected = hours >= 48 ? 'reminder-day-2' : 'reminder-day-1';
    if (isMarked) {
      assert.deepEqual(sends, [], `${platform} ${hours}h marked must not send`); assert.deepEqual(updates, [], 'marked order must not record notified state');
      assert.equal(result.sent, 0); assert.equal(result.skipped, 1); assert.equal(result.debug.skippedReasons.overnight_test_order, 1);
    } else if (hours >= 72) {
      // Nothing approves an order automatically, so nothing may be sent saying it has.
      assert.deepEqual([sends, updates], [[], []]); assert.equal(result.debug.skippedReasons.review_window_ended, 1);
    } else {
      assert.deepEqual(sends, [`${platform}:${expected}`]); assert.equal(updates.length, 1); assert.equal(updates[0].preview_reminder_sent, expected); assert.equal(result.sent, 1);
    }
  }
  for (const scenario of ['archived','lookup-error','replacement-link','changed-recipient']) {
    const original = order({orderId:'GUARD-R',customer_approval_status:'pending',
      customer_approval_requested_at:new Date(Date.now()-26*3600_000).toISOString()});
    let tokenRead = false, sends = 0, writes = 0;
    const db: any = {from: () => {
      const chain: any = {select:()=>chain, eq:()=>chain, not:()=>chain, update:()=>{writes++;return chain;},
        then:(resolve:(v:unknown)=>void)=>resolve({data:[original],error:null}),
        single:async()=> {
          if (scenario==='lookup-error') return {data:null,error:{message:'read failed'}};
          if (scenario==='archived' && tokenRead) return {data:null,error:null};
          return {data:scenario==='changed-recipient' ? {...original,customer_email:'other@example.test'} : original,error:null};
        }};
      return chain;
    }};
    await processPreviewReminders(db,undefined,{
      getActivePreviewToken:async orderId=>{tokenRead=true;return {token:'synthetic',orderId,
        orderRowId:scenario==='replacement-link'?2:undefined,expiresAt:'2999-01-01T00:00:00Z'};},
      sendD2CPreviewEmail:async()=>{sends++;return {success:true};},
    });
    assert.deepEqual([sends,writes],[0,0],scenario);
  }
  ok('stale reminders cannot send or update a replacement book');
  // The live site sets NODE_ENV but no flag and no VERCEL_ENV: reminders must still be on.
  const { amazonPreviewMessagingEnabled } = await import('../src/lib/notifications/amazon-messaging-enabled');
  const saved = { ...process.env };
  const enabled = (flag: string | undefined, node: string) => {
    delete process.env.AMAZON_PREVIEW_NOTIFICATIONS_ENABLED; delete process.env.NEXT_PUBLIC_AMAZON_PREVIEW_NOTIFICATIONS_ENABLED;
    delete process.env.VERCEL_ENV; (process.env as Record<string, string>).NODE_ENV = node;
    if (flag !== undefined) process.env.AMAZON_PREVIEW_NOTIFICATIONS_ENABLED = flag;
    return amazonPreviewMessagingEnabled();
  };
  assert.deepEqual([enabled(undefined, 'production'), enabled('false', 'production'), enabled('true', 'test'), enabled(undefined, 'test')],
    [true, false, true, false]);
  process.env = saved;
  ok('Amazon messages are on in production without a flag, and an explicit flag wins');
  ok('reminders: 3 buckets x d2c/amazon x marked/unmarked (marked: 0 sends, 0 state writes; unmarked: exactly one send + state)');

  // 3. print-submitted -> real handler with injected fake senders.
  const { handlePrintSubmitted } = await import('../src/app/api/webhooks/print-submitted/route');
  for (const platform of ['d2c', 'amazon']) for (const isMarked of [true, false]) {
    const stored = order({ orderId: 'GUARD-PS', platform, amazon_order_id: platform === 'amazon' ? AMAZON_ID : null, print_provider: 'lulu', lulu_job_id: 'job-1',
      lulu_status: 'CREATED', product_info: isMarked ? marked : unmarked });
    const sends: string[] = [], completions: string[] = [];
    const deps: any = { getOrder: async () => stored, persistCompletion: async () => { completions.push('persist'); },
      getActivePreviewToken: async (orderId: string) => ({ token: 'synthetic-token', orderId, expiresAt: '2999-01-01T00:00:00Z' }), getPreviewTokenForOrderLink: async () => null,
      sendD2CPrintSubmittedEmail: async () => { sends.push('d2c'); return { success: true, messageId: 'm' }; },
      sendAmazonPrintSubmittedMessage: async () => { sends.push('amazon'); return { success: true, messageId: 'm' }; },
      recordWorkflowJobEvent: async () => ({ success: true, jobId: 1, attemptId: null, currentStatus: 'succeeded' }),
      completeW4PrintJobForOrder: async () => ({ job: null, attempt: null }), completeW4SiblingJobForGroup: async () => ({ job: null, attempt: null }) };
    const response = await handlePrintSubmitted({ orderId: 'GUARD-PS' }, deps);
    assert.equal(response.status, 200); assert.deepEqual(completions, ['persist'], 'completion state is still recorded');
    if (isMarked) { assert.deepEqual(sends, []); assert.equal((response.body as Row).skipped, true); assert.equal((response.body as Row).skipReason, 'overnight_test_order'); }
    else assert.deepEqual(sends, platform === 'amazon' ? [] : [platform]);
  }
  ok('print-submitted: marked -> completion recorded, 0 sends, skipped reason; unmarked -> website only');

  // 4. Lowest-level senders (Resend and Amazon transports counted at fetch).
  const d2c = await import('../src/lib/notifications/d2c-email');
  const amazon = await import('../src/lib/notifications/amazon-message-center');
  const shipment = await import('../src/lib/notifications/amazon-shipment');
  const d2cCalls: Array<[string, (id: string) => Promise<{ success: boolean; skipped?: boolean }>]> = [
    ['preview', id => d2c.sendD2CPreviewEmail({ to: 'p@example.test', previewUrl: 'https://x.example.test/a', reminderType: 'initial', orderId: id })],
    ['confirmation', id => d2c.sendD2COrderConfirmationEmail({ to: 'p@example.test', displayOrderId: 'D-1', orderId: id })],
    ['sibling-confirmation', id => d2c.sendD2CSiblingOrderConfirmationEmail({ to: 'p@example.test', items: [{ childName: 'C' }], displayOrderId: 'D-1', orderId: id })],
    ['print-submitted', id => d2c.sendD2CPrintSubmittedEmail({ to: 'p@example.test', previewUrl: 'https://x.example.test/a', orderId: id })],
    ['shipped', id => d2c.sendD2CShippedEmail({ to: 'p@example.test', orderId: id })],
  ];
  for (const [name, call] of d2cCalls) {
    reset(); tables.orders = [order({ orderId: 'GUARD-LOW', product_info: marked })];
    const skipped = await call('GUARD-LOW');
    assert.equal(resendCalls, 0, `${name} marked must not reach Resend`); assert.equal(skipped.skipped, true); assert.equal(skipped.success, false);
    assert.equal((tables.notification_logs ?? []).length, 0, `${name} marked must not log`);
    reset(); tables.orders = [order({ orderId: 'GUARD-LOW', product_info: unmarked })];
    assert.equal((await call('GUARD-LOW')).success, true); assert.equal(resendCalls, 1, `${name} unmarked must reach Resend`);
  }
  const amazonCalls$: Array<[string, () => Promise<{ success: boolean; skipped?: boolean }>]> = [
    ['preview', () => amazon.sendAmazonPreviewMessage({ amazonOrderId: AMAZON_ID, reminderType: 'initial', previewUrl: 'https://x.example.test/a', revisionsRemaining: 2 })],
    ['print-submitted', () => amazon.sendAmazonPrintSubmittedMessage({ amazonOrderId: AMAZON_ID, previewUrl: 'https://x.example.test/a' })],
    ['shipped', () => amazon.sendAmazonShippedMessage({ amazonOrderId: AMAZON_ID })],
    ['confirm-shipment', () => shipment.confirmAmazonShipment({ amazonOrderId: AMAZON_ID, order: { amazon_order_id: AMAZON_ID }, trackingNumber: '1Z' })],
  ];
  for (const [name, call] of amazonCalls$) {
    // marker on a sibling row that shares the Amazon root also protects the shared buyer
    reset(); tables.orders = [order({ orderId: 'GUARD-A1', platform: 'amazon', amazon_order_id: AMAZON_ID, root_order_id: AMAZON_ID, product_info: marked }),
      order({ id: 2, orderId: 'GUARD-A2', platform: 'amazon', amazon_order_id: AMAZON_ID, root_order_id: AMAZON_ID, product_info: unmarked })];
    const skipped = await call();
    assert.equal(amazonCalls, 0, `${name} marked must not reach any Amazon host`); assert.equal(skipped.skipped, true); assert.equal(skipped.success, false);
    reset(); tables.orders = [order({ orderId: 'GUARD-A1', platform: 'amazon', amazon_order_id: AMAZON_ID, root_order_id: AMAZON_ID, product_info: unmarked })];
    await call().catch(() => undefined); // unmarked sends reach the (blocked) token endpoint and may throw
    assert.ok(amazonCalls >= 1, `${name} unmarked must still reach Amazon`);
  }
  ok('lowest-level D2C (5) and Amazon (4) senders: marked -> no transport call, skipped; unmarked -> transport reached');

  // 5. Route producers (real handlers, fake PostgREST + counted transports).
  const previewRoute = await import('../src/app/api/notifications/preview/amazon/route');
  for (const platform of ['d2c', 'amazon']) for (const isMarked of [true, false]) {
    reset(); tables.orders = [order({ orderId: 'GUARD-PR', platform, amazon_order_id: platform === 'amazon' ? AMAZON_ID : null, product_info: isMarked ? marked : unmarked })];
    tables.preview_tokens = [{order_id:'GUARD-PR', token:'synthetic-token', expires_at:new Date(Date.now()+60_000).toISOString()}];
    if (!isMarked) {
      const stale = await previewRoute.POST(new NextRequest('https://api.example.test/api/notifications/preview/amazon', {
        method:'POST', body:JSON.stringify({orderId:'GUARD-PR',token:'obsolete'}),
      }));
      assert.equal(stale.status,409);
      assert.equal(resendCalls + amazonCalls,0);
      assert.equal((tables.notification_logs ?? []).length,0);
    }
    const response = await previewRoute.POST(new NextRequest('https://api.example.test/api/notifications/preview/amazon', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderId: 'GUARD-PR', token: 'synthetic-token', reminderType: 'reminder-day-1' }) }));
    const body = await response.json();
    if (isMarked) { assert.equal(response.status, 200); assert.equal(body.skipped, true); assert.equal(resendCalls + amazonCalls, 0); }
    else assert.ok(resendCalls + amazonCalls >= 1, `${platform} unmarked preview must reach a transport`);
  }
  ok('preview notification route: marked -> 200 skipped, no transport; unmarked -> transport reached');

  const finalRoute = await import('../src/app/api/orders/[orderId]/final-approval/route');
  for (const platform of ['d2c', 'amazon']) for (const isMarked of [true, false]) {
    reset(); tables.orders = [order({ orderId: 'GUARD-FA',execution_status:'done',workflow_step:'book_assembly_completed',current_workflow:null,started_at:null,manifest_3_url:'book-finding-our-inner-voice/orders/GUARD-FA/manifests/3-manifest.json',review_stages:{preBria:{status:'approved'},postBria:{status:'approved'},postPdf:{status:'approved'}}, platform, amazon_order_id: platform === 'amazon' ? AMAZON_ID : null, updated_at: '2026-01-01T00:00:00Z', product_info: isMarked ? marked : unmarked })];
    const response = await finalRoute.POST(new NextRequest('https://api.example.test/api/orders/GUARD-FA/final-approval', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewer: 'synthetic' }) }), { params: Promise.resolve({ orderId: 'GUARD-FA' }) } as any);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body).slice(0, 300));
    if (isMarked) { assert.equal(body.notification.attempted, false); assert.equal(body.notification.skipped, true); assert.equal(resendCalls + amazonCalls, 0); }
    else { assert.equal(body.notification.attempted, true); assert.ok(resendCalls + amazonCalls >= 1); }
  }
  // A failed per-book send must stay failed after a sibling succeeds and the
  // admin reloads. Exercise the actual Amazon writer and order detail reader.
  const log = tables.notification_logs?.[0];
  assert.equal(log?.recipient, 'amazon:' + AMAZON_ID);
  assert.equal(log?.order_id, 'GUARD-FA');
  assert.equal(log.status, 'failed');
  assert.equal(log.preview_token_id, tables.preview_tokens[0].id);
  const created = new Date(Date.now() - 30_000).toISOString();
  assert.equal(tables.preview_tokens[0].order_row_id, 1);
  tables.preview_tokens[0].created_at = created;
  tables.notification_logs.unshift(
    {...log, status:'sent', order_id:AMAZON_ID},
    {...log, status:'sent', order_id:'GUARD-B'},
    {...log, status:'sent', preview_token_id:99, created_at:new Date().toISOString()},
    {...log, status:'sent', preview_token_id:null, created_at:'2020-01-01T00:00:00Z'},
  );
  const detail = await import('../src/app/api/orders/[orderId]/route');
  const reload = async () => {
    const response = await detail.GET(new NextRequest('https://api.example.test/api/orders/GUARD-FA'),
      { params: Promise.resolve({orderId:'GUARD-FA'}) } as any);
    assert.equal(response.status, 200);
    const result = await response.json();
    return result.previewLookupFailed ? 'lookup_failed' : result.customerPreview.notification.status;
  };
  assert.equal(await reload(), 'failed');
  tables.orders[0].preview_reminder_sent = 'reminder-day-1';
  assert.equal(await reload(), 'unverified');
  tables.orders[0].preview_reminder_sent = null;
  tables.notification_logs.pop();
  assert.equal(await reload(), 'unverified');
  tables.orders[0].platform = 'd2c';
  tables.notification_logs = [];
  const email = {to:'p@example.test', orderId:'GUARD-FA', previewUrl:'https://x.example.test/a'};
  await d2c.sendD2COrderConfirmationEmail({...email, displayOrderId:'D-1'});
  assert.equal(await reload(), 'unverified', 'a confirmation cannot prove preview delivery');
  await d2c.sendD2CPreviewEmail({...email, reminderType:'initial', previewTokenId:tables.preview_tokens[0].id});
  tables.notification_logs.unshift({...log,notification_type:'email',error_message:'emailType=d2c_preview_reminder; failed'});
  assert.equal(await reload(), 'sent', 'a failed reminder cannot undo initial delivery');
  tokenReadFailed = true;
  assert.equal(await reload(), 'lookup_failed');
  const { ensureActivePreviewToken } = await import('../src/lib/preview-tokens');
  await assert.rejects(ensureActivePreviewToken('GUARD-FA',1), /lookup failed/);
  tokenReadFailed = false;
  assert.equal(tables.preview_tokens.length,1);
  const originalOrder = {...tables.orders[0], platform:'d2c', customer_approval_status:null, workflow_step:'book_assembly_completed'};
  reset();
  tables.orders = [originalOrder];
  replaceAfterIssuance = true;
  const changed = await finalRoute.POST(new NextRequest('https://api.example.test/api/orders/GUARD-FA/final-approval', {
    method:'POST', body:JSON.stringify({reviewer:'synthetic'}),
  }), {params:Promise.resolve({orderId:'GUARD-FA'})} as any);
  assert.equal(tables.orders[0].id, 123);
  assert.equal(changed.status, 409);
  assert.equal(resendCalls + amazonCalls, 0);
  replaceAfterIssuance = false;
  const { authorizePreviewOrder } = await import('../src/lib/customer-preview-access');
  const token = 'preview-example';
  const expires_at = new Date(Date.now()+60000).toISOString();
  tables.preview_tokens = [{order_id:'GUARD-FA',token,expires_at,order_row_id:1}];
  assert.equal((await authorizePreviewOrder(token)).ok,false,'bound link cannot open the replacement');
  tables.orders = [order({orderId:'BOOK-A',root_order_id:'SHARED'}),order({id:2,orderId:'BOOK-B',root_order_id:'SHARED'})];
  tables.preview_tokens = [{order_id:'SHARED',token,expires_at}];
  archiveDuringRead = true;
  assert.equal((await authorizePreviewOrder(token)).ok,false,'expired root cannot open remaining sibling');
  assert.equal(archiveDuringRead,false);
  ok('replacement between token issuance and delivery stops notification');
  ok('D2C preview delivery, reminder failure and unavailable token storage');
  ok('per-book preview status excludes sibling and prior-preview notifications');
  ok('final-approval route: marked -> not attempted, skipped, no transport; unmarked -> attempted and transport reached');

  // 6. One reminder per customer per day, and none for a cancelled order.
  const { supabase } = await import('../src/lib/supabase-client');
  const { syncAmazonCancellations, isCancelledInAmazon, listCancelledAmazonOrderIds } = await import('../src/lib/amazon-cancellations');
  const { calculateOrderStatusFromOrder } = await import('../src/lib/status-service');
  const { isCancelledOrder } = await import('../src/lib/order-cancellation');
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
  const pending = (over: Row = {}) => order({ platform: 'amazon', amazon_order_id: AMAZON_ID, customer_approval_status: 'pending',
    customer_approval_requested_at: hoursAgo(25), preview_reminder_sent: null, revision_count: 0, shipped_at: null, ...over });
  const message = (hours: number, status = 'sent') => ({ id: `old-${hours}`, order_id: 'GUARD-1', notification_type: 'amazon_message',
    recipient: 'amazon:' + AMAZON_ID, status, created_at: hoursAgo(hours) });
  let sends: string[] = [], delivered = true;
  const run = (amazonSays: 'open' | 'cancelled' | 'unknown' = 'open') => processPreviewReminders(supabase, undefined, {
    getActivePreviewToken: async (orderId: string) => ({ token: 'synthetic-token', orderId, expiresAt: '2999-01-01T00:00:00Z' }) as any,
    sendAmazonPreviewMessage: async (params: any) => { sends.push(params.reminderType); return delivered ? { success: true, messageId: 'm' } : { success: false, error: 'refused' }; },
    isCancelledInAmazon: async () => { if (amazonSays === 'unknown') throw new Error('synthetic outage'); return amazonSays === 'cancelled'; },
  });
  const start = (rows: Row[], log: Row[] = []) => { reset(); sends = []; delivered = true; tables.orders = rows; tables.notification_logs = log; };

  // The independent schedule only contacts a buyer about the exact review they received.
  for (const channel of ['amazon','d2c']) {
    const web = channel === 'd2c';
    const eligible = pending({ platform: channel, purchase_date: hoursAgo(50), amazon_order_id: web ? null : AMAZON_ID,
      workflow_step: 'customer_approval', execution_status: 'done', review_stages: {postPdf:{status:'approved'}}, manifest_3_url:'manifest' });
    const receipt = { ...message(25), preview_token_id: 'current', notification_type: web ? 'email' : 'amazon_message',
      recipient: web ? eligible.customer_email : 'amazon:' + AMAZON_ID };
    const check = (checkOnly: boolean, cancelled = false) => processPreviewReminders(supabase, { scheduled: true, checkOnly }, {
      getActivePreviewToken: async orderId => ({ id: 'current', orderId, orderRowId: 1, token: 'synthetic-token', expiresAt: '2999-01-01T00:00:00Z' }),
      sendAmazonPreviewMessage: async () => { sends.push('amazon'); return { success: true, messageId: 'm' }; },
      sendD2CPreviewEmail: async () => { sends.push('d2c'); return { success: true, messageId: 'm' }; },
      isCancelledInAmazon: async () => cancelled,
    });
    start([eligible], [{...receipt, preview_token_id: 'old'}]);
    assert.equal((await check(false)).errors.length, 1);
    assert.deepEqual(sends, []);
    start([{...eligible, customer_approval_requested_at:hoursAgo(74)}], [receipt]);
    await check(false);
    assert.deepEqual(sends, []);
    start([eligible], [receipt, {...receipt, id:'refused', created_at:hoursAgo(1), status:'failed'}]);
    assert.equal((await check(false)).errors.length, 1);
    assert.deepEqual(sends, []);
    start([eligible], [receipt]);
    const before = JSON.stringify(tables);
    assert.equal((await check(true)).debug.verified, 1);
    await check(true, true);
    assert.equal(JSON.stringify(tables), before);
    assert.deepEqual(sends, []);
    assert.equal((await check(false)).sent, 1);
    await check(false);
    assert.deepEqual(sends, [channel]);
  }
  ok('schedule checks without writes and sends exactly once for a matching live approval request');

  start([pending()], [message(2)]);
  assert.equal((await run()).debug.skippedReasons.messaged_in_last_day, 1);
  assert.deepEqual(sends, []);
  start([pending()], [message(25)]);
  await run(); await run();
  assert.deepEqual(sends, ['reminder-day-1']);
  assert.deepEqual(tables.notification_logs.map(row => row.status), ['sent', 'sent']);
  // The day-2 reminder is due, but day-1 went out less than a day ago.
  tables.orders[0].customer_approval_requested_at = hoursAgo(49);
  await run();
  assert.deepEqual(sends, ['reminder-day-1']);
  start([pending(), pending({ id: 2, orderId: 'GUARD-2' })]);
  await run();
  assert.equal(sends.length, 1, 'two books for one buyer get one reminder');
  start([pending()]);
  await Promise.all([run(), run()]);
  assert.ok(sends.length <= 1, 'two runs at once never send twice');
  start([pending()]);
  delivered = false; await run();
  delivered = true; await run();
  assert.equal(sends.length, 2, 'a refused send does not use up the day');
  ok('one reminder per customer in 24 hours, across repeat runs, sibling books and concurrent runs');

  start([pending()]);
  await run('unknown');
  assert.deepEqual([sends, tables.notification_logs], [[], []]);
  await run('cancelled');
  assert.deepEqual([sends, tables.notification_logs], [[], []]);
  assert.equal(tables.orders[0].status, 'cancelled');
  assert.ok(isCancelledOrder(tables.orders[0]));
  await run('open');
  assert.deepEqual(sends, [], 'a recorded cancellation stays blocked');
  // A workflow finishing later rewrites execution_status; the order stays cancelled.
  tables.orders[0].execution_status = 'done';
  assert.ok(isCancelledOrder(tables.orders[0]));
  assert.equal(calculateOrderStatusFromOrder({ ...tables.orders[0], lulu_status: 'SHIPPED' }), 'cancelled');
  assert.equal(tables.orders[0].product_info.bookId, unmarked.bookId);
  ok('no reminder for a cancelled order, or when Amazon cannot confirm; the cancellation sticks');

  start([pending(), pending({ id: 2, orderId: 'GUARD-2', amazon_order_id: '999-0000000-0000000' }),
    pending({ id: 3, orderId: 'GUARD-3', gelato_status: 'passed' }), pending({ id: 4, orderId: 'GUARD-4', platform: 'd2c' }),
    pending({ id: 5, orderId: 'GUARD-5', shipped_at: hoursAgo(1) })]);
  const synced = await syncAmazonCancellations(supabase, { listCancelled: async () => new Set([AMAZON_ID]) });
  assert.deepEqual(synced, { cancelled: ['GUARD-1', 'GUARD-3'], atPrinter: ['GUARD-3'], errors: [] });
  assert.deepEqual(tables.orders.map(isCancelledOrder), [true, false, true, false, false]);
  const asked: URL[] = [];
  amazonFake = url => {
    if (url.host === 'api.amazon.com') return Response.json({ access_token: 'synthetic-access', expires_in: 3600 });
    asked.push(url);
    if (url.pathname === `/orders/v0/orders/${AMAZON_ID}`) return Response.json({ payload: { OrderStatus: 'Canceled' } });
    if (url.pathname !== '/orders/v0/orders') return null;
    return url.searchParams.get('NextToken')
      ? Response.json({ payload: { Orders: [{ AmazonOrderId: 'B', OrderStatus: 'Canceled' }] } })
      : Response.json({ payload: { Orders: [{ AmazonOrderId: 'A', OrderStatus: 'Canceled' }], NextToken: 'next' } });
  };
  assert.deepEqual([...(await listCancelledAmazonOrderIds())], ['A', 'B']);
  assert.equal(asked[0].searchParams.get('OrderStatuses'), 'Canceled');
  assert.ok(asked[0].searchParams.get('LastUpdatedAfter'));
  assert.equal(await isCancelledInAmazon(AMAZON_ID), true);
  ok('sync marks only open Amazon orders that Amazon reports cancelled, and flags ones at the printer');

  // The database refuses to change an order mid-handoff to the printer; the warning still has to reach us.
  start([pending({ print_submission_id: 'synthetic-submission', updated_at: 'stale' })]);
  const refusing: any = { from: (table: string) => {
    const real: any = supabase.from(table);
    return { select: (...args: unknown[]) => real.select(...args), update: () => {
      const chain: any = { eq: () => chain, select: async () => ({ data: null, error: { message: 'frozen while owned' } }) };
      return chain;
    } };
  } };
  const held = await syncAmazonCancellations(refusing, { listCancelled: async () => new Set([AMAZON_ID]) });
  assert.deepEqual([held.cancelled, held.atPrinter, held.errors.length], [[], ['GUARD-1'], 1]);

  const { mapSupabaseOrderToOrder } = await import('../src/lib/order-mapper');
  const { getDisplayStatusForOrder } = await import('../src/lib/status-display');
  const { getStatusLabel } = await import('../src/constants/statuses');
  const shown = async (over: Row) => getDisplayStatusForOrder(await mapSupabaseOrderToOrder(pending(over) as any, { includeStatus: false }) as any);
  assert.equal((await shown({ status: 'pending_customer_approval' })).workflowStatus, 'awaiting_customer');
  const gone = await shown({ status: 'cancelled', execution_status: 'processing', product_info: { ...unmarked, _amazon_cancelled_at: hoursAgo(1) } });
  assert.deepEqual([gone.workflowStatus, gone.technicalStatus, getStatusLabel(gone.workflowStatus)], ['cancelled', undefined, 'Cancelled']);
  ok('the admin shows a cancelled order as Cancelled, and a refused write still warns about the printer');

  const byHand = async () => {
    const response = await previewRoute.POST(new NextRequest('https://api.example.test/api/notifications/preview/amazon', {
      method: 'POST', body: JSON.stringify({ orderId: 'GUARD-1', token: 'synthetic-token', reminderType: 'reminder-day-1' }) }));
    return response.status;
  };
  const liveToken = { order_id: 'GUARD-1', token: 'synthetic-token', expires_at: new Date(Date.now() + 60_000).toISOString() };
  start([pending()]); tables.preview_tokens = [liveToken];
  assert.equal(await byHand(), 409);
  assert.equal(tables.orders[0].status, 'cancelled');
  assert.equal(tables.notification_logs.length, 0);
  amazonFake = url => url.host === 'api.amazon.com'
    ? Response.json({ access_token: 'synthetic-access', expires_in: 3600 })
    : url.pathname.startsWith('/orders/') ? Response.json({ payload: { OrderStatus: 'Unshipped' } }) : null;
  start([pending()], [message(2)]); tables.preview_tokens = [liveToken];
  assert.equal(await byHand(), 429);
  assert.equal(tables.notification_logs.length, 1);
  amazonFake = null;
  ok('hand-sent reminders follow the same daily limit and cancellation block');

  // 7. No preview message may say a book is approved or printing, because sending one changes neither.
  const claim = /we(['’](ve|re|ll)| have| are| will)? (approve|approving|go ahead)|automatically|approved your|starting print|has started|going to print|sent to the printer/i;
  const link = 'https://x.example.test/a';
  let textOnly = true;
  amazonFake = url => {
    if (url.host === 'api.amazon.com') return Response.json({ access_token: 'synthetic-access', expires_in: 3600 });
    if (url.pathname.startsWith('/uploads/')) return Response.json({ payload: { uploadDestinationId: 'synthetic-upload', url: 'https://upload.amazon.com/synthetic' } });
    if (url.host === 'upload.amazon.com') return new Response(null);
    if (url.pathname.endsWith(AMAZON_ID)) {
      const action = textOnly ? 'confirmOrderDetails' : 'confirmCustomizationDetails';
      return Response.json({ _links: { actions: [{ name: action, href: '/messaging/v1/orders/' + AMAZON_ID + '/messages/' + action }] } });
    }
    return Response.json({ payload: { messageId: 'synthetic' } });
  };
  for (const reminderType of ['initial', 'reminder-day-1', 'reminder-day-2'] as const) {
    reset(); sentBodies.length = 0; tables.orders = [];
    assert.equal((await d2c.sendD2CPreviewEmail({ to: 'p@example.test', previewUrl: link, reminderType })).success, true);
    for (textOnly of [true, false]) {
      process.env.AMAZON_FORCE_TEXT_ONLY = String(textOnly);
      const sent = await amazon.sendAmazonPreviewMessage({ amazonOrderId: AMAZON_ID, reminderType, previewUrl: link, revisionsRemaining: 2 });
      assert.equal(sent.success, true, JSON.stringify(sent).slice(0, 300));
    }
    assert.equal(sentBodies.length, 4, reminderType + ': email, Amazon text, Amazon attachment and its message');
    for (const body of sentBodies) { assert.ok(body.includes(link)); assert.doesNotMatch(body, claim); }
  }
  delete process.env.AMAZON_FORCE_TEXT_ONLY;
  amazonFake = null;
  ok('no preview email or Amazon message claims approval or printing');

  // 8. Sending the preview again restarts the reminders; sending a reminder does not.
  const resend = async (platform: string, reminderType: string) => {
    const response = await previewRoute.POST(new NextRequest('https://api.example.test/api/notifications/preview/amazon', {
      method: 'POST', body: JSON.stringify({ orderId: 'GUARD-1', token: 'synthetic-token', reminderType }) }));
    assert.equal(response.status, 200, platform + ' ' + reminderType);
  };
  const old = hoursAgo(80);
  start([pending({ platform: 'd2c', customer_approval_requested_at: old, preview_reminder_sent: 'reminder-day-2' })]);
  tables.preview_tokens = [liveToken];
  await resend('d2c', 'reminder-day-1');
  assert.equal(tables.orders[0].customer_approval_requested_at, old);
  assert.equal(tables.orders[0].preview_reminder_sent, 'reminder-day-1');
  await resend('d2c', 'initial');
  assert.ok(Date.now() - Date.parse(tables.orders[0].customer_approval_requested_at) < 60_000);
  assert.equal(tables.orders[0].preview_reminder_sent, null);
  // An order that is no longer waiting keeps its dates.
  start([pending({ platform: 'd2c', customer_approval_requested_at: old, customer_approval_status: 'approved' })]);
  tables.preview_tokens = [liveToken];
  await resend('d2c', 'initial');
  assert.equal(tables.orders[0].customer_approval_requested_at, old);
  ok('a preview sent by hand restarts the reminder clock');

  // 9. The link sent with a preview has to outlast the restarted reminders.
  const tokenFor = (hours: number) => ({ id: 'synthetic-' + hours, order_id: 'GUARD-1', order_row_id: 1, token: 'token-' + hours,
    created_at: hoursAgo(72 - hours), expires_at: new Date(Date.now() + hours * 3600_000).toISOString(), used_at: null });
  reset(); tables.preview_tokens = [tokenFor(71.5)];
  assert.equal((await ensureActivePreviewToken('GUARD-1', 1)).created, false, 'a link just issued is reused');
  for (const hoursLeft of [70, 20]) {
    reset(); tables.preview_tokens = [tokenFor(hoursLeft)];
    const link = await ensureActivePreviewToken('GUARD-1', 1);
    assert.equal(link.created, true);
    assert.ok(Date.parse(link.record.expiresAt) - Date.now() > 71 * 3600_000);
    assert.equal(tables.preview_tokens.length, 2, 'the earlier link is not revoked');
  }
  ok('an older preview link is replaced when the preview is sent again');
}

main().then(() => keep.log(`PASS test-message-safety-guard: ${checks} groups; zero live requests`), error => {
  console.log = keep.log; console.warn = keep.warn; console.error = keep.error;
  console.error(error); keep.error(logs.slice(-15).join('\n')); process.exitCode = 1;
}).finally(() => { globalThis.fetch = original; Object.assign(console, keep); });
