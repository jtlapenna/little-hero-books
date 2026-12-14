import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

// Synthetic database, storage and image model. No request leaves this process.
async function main() {
  Object.assign(process.env, {
    SUPABASE_URL: 'https://kept-base.example.test',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-kept-base',
    CLOUDFLARE_ACCOUNT_ID: 'synthetic-kept',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'synthetic-access',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'synthetic-secret',
    BACKEND_API_TOKEN: 'synthetic-backend-token',
    GOOGLE_GEMINI_API_KEY: 'synthetic-model-key',
    BOOK_CONFIG_RUNTIME_SOURCE: 'bundled',
  });

  const bookId = 'book-finding-our-inner-voice';
  const orderId = 'TEST-KEPT-BASE-1';
  const characterHash = 'keptbasehash0001';
  const characterSpecs = {
    childName: 'Ada', hairStyle: 'curly medium', hairColor: 'strawberry-blonde', skinTone: 'light',
    pronouns: 'she/her', favoriteColor: 'pink', animalGuide: 'unicorn', clothingStyle: 'dress',
  };

  const { buildW0RunManifestFromConfig } = await import('../src/lib/books/build-run-manifest');
  // Shaped like a live marketplace order: its format and version differ from the defaults.
  const config = JSON.parse(readFileSync('src/lib/books/configs/book-finding-our-inner-voice/v15.json', 'utf8'));
  const intake = buildW0RunManifestFromConfig(config, {
    orderId, rootOrderId: orderId, amazonOrderId: orderId, platform: 'amazon', formatId: 'amazon', customerApprovalRequired: true, characterHash,
    input: { characterSpecs, bookSpecs: { testMode: true } },
  });

  const baseKey = `${bookId}/order-generated-assets/characters/${characterHash}/base-character.png`;
  const png = (label: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(label)]);
  const objects = new Map<string, Buffer>();
  const assetKey = (key: string) => `little-hero-assets/${key}`;
  const stored = (key: string) => objects.get(assetKey(key));
  const keptKey = baseKey.replace(/\.png$/, '.keep.json');
  objects.set(`little-hero-orders/${intake.artifacts.manifestKey}`, Buffer.from(JSON.stringify(intake)));

  const freshRow = (): Record<string, unknown> => ({
    id: 7, orderId, amazon_order_id: orderId, character_hash: characterHash, character_specs: characterSpecs,
    one_manifest_url: `https://admin.littleherolabs.com/api/manifests/${intake.artifacts.manifestKey}`,
    execution_status: 'done', started_at: null, current_workflow: null, customer_approval_status: null,
    review_stages: {}, flags: {}, updated_at: '2026-12-14T00:00:00.000Z',
  });
  let row = freshRow();
  let jobs: Array<Record<string, unknown>> = [];
  let modelRequest: any = null;
  let others: Array<Record<string, unknown>> = [];
  let failHistoryWrite = false;
  let writes = 0;
  let linksRetired = 0;

  const original = globalThis.fetch;
  const logs = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === 'https://kept-base.example.test') {
      if (url.pathname.endsWith('/workflow_jobs')) {
        const id = url.searchParams.get('id')?.slice(3);
        if (request.method === 'PATCH') {
          Object.assign(jobs.find((job) => String(job.id) === id)!, await request.json());
          return new Response(null, { status: 204 });
        }
        assert.match(url.searchParams.get('job_type')!, /w2a-single-pose.*w2b-single-pose/);
        return Response.json(jobs);
      }
      if (url.pathname.endsWith('/preview_tokens') && request.method === 'PATCH') linksRetired += 1;
      if (!url.pathname.endsWith('/orders')) return Response.json([]);
      const matched = [row, ...others].filter((item) => [...url.searchParams].every(([key, value]) =>
        ['select', 'order', 'limit', 'offset', 'or'].includes(key) ? true
          : value === 'is.null' ? item[key] == null
            : value.startsWith('eq.') ? String(item[key]) === value.slice(3) : true));
      if (request.method === 'PATCH') {
        const change = await request.json();
        // The database stamps its own revision, so a second write must use what came back.
        for (const item of matched) Object.assign(item, change, { updated_at: `revision-${++writes}` });
      }
      const single = request.headers.get('accept')?.includes('object');
      return Response.json(single ? matched[0] ?? null : matched);
    }
    if (url.hostname.endsWith('.r2.cloudflarestorage.com')) {
      const key = `${url.hostname.split('.')[0]}/${decodeURIComponent(url.pathname.slice(1))}`;
      if (url.searchParams.get('list-type') === '2') {
        const prefix = `${url.hostname.split('.')[0]}/${url.searchParams.get('prefix') ?? ''}`;
        const keys = [...objects.keys()].filter((name) => name.startsWith(prefix)).sort();
        return new Response(`<ListBucketResult>${keys.map((name) => `<Contents><Key>${name.slice(name.indexOf('/') + 1)}</Key></Contents>`).join('')}</ListBucketResult>`);
      }
      if (request.method === 'PUT' && failHistoryWrite && key.includes('/history/')) return new Response('denied', { status: 403 });
      if (request.method === 'PUT') {
        objects.set(key, Buffer.from(await request.arrayBuffer()));
        return new Response(null, { status: 200 });
      }
      if (request.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
      const found = objects.get(key)
        ?? (/\/characters\/(bases|hairstyles)\//.test(key) ? png(key) : undefined);
      if (!found) return new Response(request.method === 'HEAD' ? null : 'missing', { status: 404 });
      return new Response(request.method === 'HEAD' ? null : new Uint8Array(found), { status: 200 });
    }
    if (url.origin === 'https://generativelanguage.googleapis.com') {
      modelRequest = await request.json();
      return Response.json({ candidates: [{ content: { parts: [
        { thought: true, inlineData: { mimeType: 'image/png', data: png('draft').toString('base64') } },
        { inlineData: { mimeType: 'image/png', data: png('new-base').toString('base64') } },
      ] } }] });
    }
    throw new Error(`Unexpected host: ${url.hostname}`);
  };

  try {
    const { NextRequest } = await import('next/server');
    const { POST: finalize } = await import('../src/app/api/internal/w2a/finalize-base-result/route');
    const { POST: redo } = await import('../src/app/api/admin/orders/[orderId]/regenerate-2a/route');
    const { POST: base } = await import('../src/app/api/admin/orders/[orderId]/base-character/route');
    const context = { params: Promise.resolve({ orderId }) };
    const post = (body: unknown, token: string | null = 'synthetic-backend-token') =>
      new NextRequest('https://admin.littleherolabs.com/api/test', {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      });
    const uploadKey = async () => {
      const response = await finalize(post({
        orderId, characterHash, baseCharacterKey: baseKey,
        generatedFileName: 'base.png', generatedImage: { mimeType: 'image/png', size: 12 },
      }));
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.baseCharacterKey, baseKey, 'Poses always read the real base');
      return body.__meta.storageKey as string;
    };

    // Keeping the base: the workflow's new drawing is sent to a spare key.
    assert.equal(await uploadKey(), baseKey);
    assert.equal((await redo(post({ keepBase: true }), context)).status, 409, 'Nothing to keep yet');
    assert.equal(row.execution_status, 'done', 'A refused request queues nothing');
    objects.set(assetKey(baseKey), png('old-base'));
    assert.equal((await redo(post({ keepBase: true }), context)).status, 200);
    assert.equal(row.next_workflow, '2A');
    assert.equal(row.execution_status, 'ready_for_processing');
    assert.equal(await uploadKey(), baseKey.replace(/\.png$/, '.unused.png'));

    // A plain Regenerate 2A starts over, base included.
    row = freshRow();
    assert.equal((await redo(post({}), context)).status, 200);
    assert.equal(await uploadKey(), baseKey);

    row = { ...freshRow(), execution_status: 'ready_for_processing' };
    assert.equal((await base(post({ action: 'generate' }), context)).status, 409, 'A queued run would overwrite it');

    // An order that already finished 2A once must be able to run it again.
    const manifest2aKey = `little-hero-orders/${intake.artifacts.manifestKey.replace('1-manifest.json', '2a-manifest.json')}`;
    objects.set(manifest2aKey, Buffer.from('{"entries":[]}'));
    jobs = [{ id: 1, stage: '2a', status: 'succeeded', idempotency_key: 'wf:2a:pose-0' }, { id: 2, stage: '2b-superseded', status: 'succeeded', idempotency_key: 'wf:2b:pose-0:superseded:earlier' },
      { id: 3, stage: '2a', status: 'running', idempotency_key: 'wf:2a:pose-1' }];
    row = { ...freshRow(), product_info: { items: [1], _w2a_parent_claim: { executionId: '1' }, _w2a_failure: { resolvedAt: '2026-12-13T00:00:00Z' } } };
    assert.equal((await redo(post({ keepBase: true }), context)).status, 200);
    const { _w2a_fresh_run, ...info } = row.product_info as Record<string, unknown>;
    assert.deepEqual(info, { items: [1], _w2a_previous_failure: { resolvedAt: '2026-12-13T00:00:00Z' } });
    assert.ok(_w2a_fresh_run, 'Failed-run recovery is told this run was chosen');
    assert.equal(jobs[0].status, 'succeeded');
    assert.equal(jobs[2].status, 'canceled', 'An unfinished old job is closed');
    assert.equal(objects.has(manifest2aKey), false, 'The new run must find no 2A manifest');
    assert.equal([...objects.keys()].filter((key) => key.includes('/manifests/history/2a-manifest-')).length, 1, 'The previous one is kept');
    assert.match(String(jobs[0].idempotency_key), /^wf:2a:pose-0:superseded:/);
    assert.equal(jobs[0].stage, '2a-superseded', 'Recovery checks must not count the old job');
    assert.equal(jobs[1].idempotency_key, 'wf:2b:pose-0:superseded:earlier');
    assert.equal(jobs[1].stage, '2b-superseded');

    for (const finished of [{ customer_approval_status: 'approved' }, { gelato_order_id: 'synthetic-print' }, { lulu_job_id: 'synthetic-lulu' }]) {
      row = { ...freshRow(), ...finished };
      assert.equal((await redo(post({}), context)).status, 409, 'A finished book is left alone');
      assert.equal((await redo(post({ keepBase: true }), context)).status, 409);
      assert.equal((await base(post({ action: 'generate' }), context)).status, 409);
      assert.equal(row.execution_status, 'done');
    }
    row = { ...freshRow(), execution_status: 'processing', current_workflow: '2A', started_at: new Date().toISOString() };
    assert.equal((await redo(post({ keepBase: true }), context)).status, 409);
    assert.equal((await base(post({ action: 'generate' }), context)).status, 409);

    // A run that may still be writing is not restarted; one that has gone quiet is.
    row = { ...freshRow(), execution_status: 'processing', current_workflow: '2A', started_at: new Date().toISOString() };
    assert.equal((await redo(post({}), context)).status, 409);
    row.started_at = new Date(Date.now() - 31 * 60_000).toISOString();
    assert.equal((await redo(post({}), context)).status, 200);

    // Redrawn art is reviewed again, and a waiting customer is taken off the old book.
    const approved = { status: 'approved' };
    row = { ...freshRow(), customer_approval_status: 'pending', customer_approval_requested_at: '2026-12-13T00:00:00.000Z',
      preview_reminder_sent: 'reminder-day-1', human_approved: true, review_stages: { preBria: approved, postBria: approved, postPdf: approved } };
    const retiredBefore = linksRetired;
    assert.equal((await redo(post({ keepBase: true }), context)).status, 200);
    assert.deepEqual(row.review_stages, { preBria: { status: 'pending' }, postBria: { status: 'pending' }, postPdf: { status: 'pending' } });
    assert.equal(row.human_approved, false);
    assert.equal(row.customer_approval_status, 'not_requested');
    assert.equal(row.customer_approval_requested_at, null);
    assert.equal(row.preview_reminder_sent, null);
    assert.equal(linksRetired, retiredBefore + 1);
    row = { ...freshRow(), customer_approval_status: 'revision_requested' };
    assert.equal((await redo(post({}), context)).status, 200);
    assert.equal(row.customer_approval_status, 'revision_requested', 'The open correction stays visible');

    // Editing the details saves them only; a finished book is left as it was drawn.
    const { PATCH: editSpecs } = await import('../src/app/api/admin/orders/[orderId]/character-specs/route');
    row = { ...freshRow(), customer_approval_status: 'approved' };
    assert.equal((await editSpecs(post({ specs: { hairColor: 'brown' } }), context)).status, 409);
    assert.deepEqual(row.character_specs, characterSpecs);
    // A v3 intake is what later runs start from, so it is never rewritten.
    row = freshRow();
    const intakeKey = `little-hero-orders/${intake.artifacts.manifestKey}`;
    const frozenIntake = objects.get(intakeKey)!;
    assert.equal((await editSpecs(post({ specs: { hairColor: 'brown' } }), context)).status, 409);
    assert.deepEqual(row.character_specs, characterSpecs);
    assert.equal(objects.get(intakeKey), frozenIntake);
    objects.set(intakeKey, Buffer.from(JSON.stringify({ schema: 'lhb.run-manifest@v2.1' })));
    assert.equal((await editSpecs(post({ specs: { hairColor: 'brown' } }), context)).status, 200);
    assert.equal((row.character_specs as Record<string, unknown>).hairColor, 'brown');
    assert.equal(row.execution_status, 'done', 'Saving alone queues nothing');
    objects.set(intakeKey, frozenIntake);

    // Another book using the same images protects them.
    objects.delete(assetKey(keptKey));
    others = [{ id: 8, orderId: 'TEST-KEPT-BASE-2', character_hash: characterHash, customer_approval_status: 'approved' }];
    row = freshRow();
    for (const body of [{}, { keepBase: true }]) assert.equal((await redo(post(body), context)).status, 409);
    assert.equal((await base(post({ action: 'use' }), context)).status, 409);
    assert.equal(objects.has(assetKey(keptKey)), false, 'A refused request leaves no keep marker behind');
    others = [];

    // If the previous run cannot be set aside, nothing is left for the router to pick up.
    objects.set(manifest2aKey, Buffer.from('{"entries":[]}'));
    row = freshRow();
    failHistoryWrite = true;
    assert.equal((await redo(post({}), context)).status, 500);
    assert.equal(row.execution_status, 'done');
    assert.equal(row.next_workflow, null);
    failHistoryWrite = false;
    assert.equal((await redo(post({}), context)).status, 200);
    assert.equal(row.next_workflow, '2A');

    // Poses that need review leave the order "processing" with nothing running.
    row = { ...freshRow(), execution_status: 'processing' };
    assert.equal((await base(post({ action: 'generate' }, null), context)).status, 401);
    assert.equal(modelRequest, null, 'No image is bought for a refused request');

    const generated = await base(post({ action: 'generate' }), context);
    assert.equal(generated.status, 200, JSON.stringify(await generated.clone().json()));
    const candidateKey = baseKey.replace(/\.png$/, '.candidate.png');
    assert.deepEqual(stored(candidateKey), png('new-base'), 'The finished image is saved, not a draft');
    assert.deepEqual(stored(baseKey), png('old-base'), 'Generating does not change the base in use');
    const parts = (modelRequest as any).contents[0].parts;
    assert.equal(parts.filter((part: any) => part.inlineData).length, 2, 'Base and hair references are both sent');
    assert.match(parts[1].text, /IMAGE A/);
    assert.match(parts[3].text, /IMAGE B/);
    assert.match(parts[0].text, /exact stance, body angle/);

    assert.equal((await base(post({ action: 'use' }), context)).status, 200);
    assert.deepEqual(stored(baseKey), png('new-base'));
    assert.deepEqual(stored(baseKey.replace(/\.png$/, '.previous.png')), png('old-base'));

    // A stuck order (claimed long ago, nothing running) can have its base replaced and its poses redone.
    row = { ...freshRow(), execution_status: 'processing', current_workflow: '2A', started_at: new Date(Date.now() - 31 * 60_000).toISOString() };
    assert.equal((await base(post({ action: 'generate' }), context)).status, 200);
    assert.equal((await base(post({ action: 'use' }), context)).status, 200);
    assert.equal((await redo(post({ keepBase: true }), context)).status, 200);
    assert.equal(row.next_workflow, '2A');
    assert.equal(row.current_workflow, null);
    objects.set(assetKey(baseKey.replace(/\.png$/, '.previous.png')), png('old-base'));

    // The helper files beside the base never appear as review images.
    for (const suffix of ['.keep.json', '.unused.png']) objects.set(assetKey(baseKey.replace(/\.png$/, suffix)), png(suffix));
    const { getCharacterAssets } = await import('../src/lib/r2-service');
    assert.deepEqual((await getCharacterAssets(characterHash, bookId)).map((asset) => asset.url), [`/api/assets/${baseKey}`]);
  } finally {
    globalThis.fetch = original;
    Object.assign(console, logs);
  }
  console.log('PASS kept base: keep, start over, generate and use');
}

main().catch((error) => { console.error(error); process.exit(1); });
