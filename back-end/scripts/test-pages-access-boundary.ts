import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm, copyFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { dirname } from 'node:path';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions, Response as WorkerResponse } from 'miniflare';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { verifyGelatoStatusRouting } from './gelato-status-routing-cases';

async function main() {
  // Actual installed OpenNext worker, init, image and skew templates; only Next env/routing/business transports are fixtures.
  const templates = resolve('node_modules/@opennextjs/cloudflare/dist/cli/templates');
  const { emitPagesAccessBoundary, patchWorkerForAccessBoundary, pagesRoutes } = await import('./enforce-pages-access-boundary.mjs');
  assert.throws(() => patchWorkerForAccessBoundary('unsupported template'), /Unsupported/);
  const folder = await mkdtemp(join(tmpdir(), 'lhl-pages-access-'));
  let assets = 0, adapter = 0;
  const syntheticPng = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4//8/AwAI/AL+X9UkKQAAAABJRU5ErkJggg==', 'base64'));
  const cron = 'synthetic-pages-cron-'.padEnd(64, 'c'), webhook = 'synthetic-pages-webhook-'.padEnd(64, 'w');
  const issuer = 'https://pages-synthetic.cloudflareaccess.com', origin = 'https://admin.example.test', audience = 'a'.repeat(64);
  const pair = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...await exportJWK(pair.publicKey), kid: 'pages-key', alg: 'RS256' };
  const jwt = await new SignJWT({ email: 'john@example.test', type: 'app' }).setProtectedHeader({ alg: 'RS256', kid: 'pages-key' }).setIssuer(issuer).setAudience([audience]).setSubject('synthetic').setIssuedAt().setExpirationTime('10m').sign(pair.privateKey);
  const managedProvider='https://pages-managed-auth.example.test', managedEmail='john@example.test';
  const anon=await new SignJWT({role:'anon'}).setProtectedHeader({alg:'HS256'}).sign(new TextEncoder().encode('synthetic-pages-managed-key'));
  const managedToken=await new SignJWT({sub:'11111111-1111-4111-8111-111111111111',email:managedEmail,exp:Math.floor(Date.now()/1000)+3600}).setProtectedHeader({alg:'HS256'}).sign(new TextEncoder().encode('synthetic-pages-managed-key'));
  const managedUser={id:'11111111-1111-4111-8111-111111111111',email:managedEmail,email_confirmed_at:new Date().toISOString(),aud:'authenticated',role:'authenticated',app_metadata:{},user_metadata:{padding:'x'.repeat(9000)}};
  const managedSession={access_token:managedToken,refresh_token:'synthetic-pages-refresh',expires_at:Math.floor(Date.now()/1000)+3600,expires_in:3600,token_type:'bearer',user:managedUser};
  let managedRefreshes=0,managedUserReads=0,managedLogouts=0;
  const settings = await readFile('wrangler.toml', 'utf8');
  const date = settings.match(/^compatibility_date\s*=\s*"([^"]+)"/m)?.[1];
  const flags = [...(settings.match(/compatibility_flags\s*=\s*\[([^\]]+)\]/)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map(match => match[1]);
  assert.ok(date && flags.length);
  try {
    for (const path of ['cloudflare', 'middleware', 'server-functions/default', '.build/durable-objects']) await mkdir(join(folder, path), { recursive: true });
    await copyFile(join(templates, 'worker.js'), join(folder, '_worker.js'));
    await copyFile(join(templates, 'images.js'), join(folder, 'cloudflare/images.js'));
    await copyFile(join(templates, 'skew-protection.js'), join(folder, 'cloudflare/skew-protection.js'));
    await copyFile(join(templates, 'init.js'), join(folder, 'cloudflare/init.js'));
    await writeFile(join(folder, 'cloudflare/next-env.mjs'), 'export const production = {};');
    await writeFile(join(folder, 'middleware/handler.mjs'), 'export async function handler(r){await fetch("https://adapter.example.test/called");return r;}');
    await writeFile(join(folder, 'server-functions/default/handler.mjs'), `import {GET as managedSessionRoute} from ${JSON.stringify(resolve('src/app/api/admin/session/route.ts'))};import {POST as managedVerify} from ${JSON.stringify(resolve('src/app/api/auth/sign-in/route.ts'))};import {POST as managedLogout} from ${JSON.stringify(resolve('src/app/api/auth/sign-out/route.ts'))};import {verifyLuluWebhook} from ${JSON.stringify(resolve('src/lib/lulu-webhook-auth.ts'))};import {POST as gelatoPoll} from ${JSON.stringify(resolve('src/app/api/cron/gelato-status/route.ts'))};import {POST as gelatoHook} from ${JSON.stringify(resolve('src/app/api/webhooks/gelato/route.ts'))};export async function handler(r){if(new URL(r.url).pathname==='/api/admin/session')return managedSessionRoute(r);if(new URL(r.url).pathname==='/api/auth/sign-in')return managedVerify(r);if(new URL(r.url).pathname==='/api/auth/sign-out')return managedLogout(r);if(new URL(r.url).pathname==='/api/cron/gelato-status')return gelatoPoll(r);if(new URL(r.url).pathname==='/api/webhooks/gelato')return gelatoHook(r);if(new URL(r.url).pathname==='/api/webhooks/lulu/status'){const valid=await verifyLuluWebhook(new Uint8Array(await r.arrayBuffer()),r.headers.get('lulu-hmac-sha256'));return Response.json({valid},{status:valid?200:401});}return Response.json({requestId:r.headers.get('x-request-id'),internal:r.headers.get('x-middleware-subrequest'),body:r.method==='POST'?await r.text():null});}`);
    for (const [file, name] of [['queue.js', 'DOQueueHandler'], ['sharded-tag-cache.js', 'DOShardedTagCache'], ['bucket-cache-purge.js', 'BucketCachePurge']]) await writeFile(join(folder, '.build/durable-objects', file), `export class ${name} {}`);
    await emitPagesAccessBoundary(folder);
    assert.deepEqual(JSON.parse(await readFile(join(folder, '_routes.json'), 'utf8')), pagesRoutes);
    assert.deepEqual(pagesRoutes.exclude, ['/_next/static/*', '/favicon.ico']);
    const source = await readFile(join(folder, '_worker.js'), 'utf8'); assert.throws(() => patchWorkerForAccessBoundary(source), /Unsupported/);
    assert.ok(source.indexOf('withBackendAccess(request,') < source.indexOf('maybeGetSkewProtectionResponse(request)'));
    const bundle = await build({ entryPoints: [join(folder, '_worker.js')], nodePaths: [resolve('node_modules')], bundle: true, write: false, format: 'esm', platform: 'neutral', mainFields: ['browser', 'module', 'main'], external: ['node:*'], logLevel: 'silent',
      define: { __BUILD_TIMESTAMP_MS__: '0', __NEXT_BASE_PATH__: '""', __ASSETS_RUN_WORKER_FIRST__: 'false', __DEPLOYMENT_ID__: '""', __TRAILING_SLASH__: 'false', __SKEW_PROTECTION_ENABLED__: 'false', __IMAGES_LOCAL_PATTERNS__: JSON.stringify([{ pathname: '^/private-sentinel[.]png$', search: '' }]), __IMAGES_REMOTE_PATTERNS__: '[]', __IMAGES_ALLOW_SVG__: 'false', __IMAGES_FORMATS__: '["image/webp"]', __IMAGES_DEVICE_SIZES__: '[640]', __IMAGES_IMAGE_SIZES__: '[16,32]', __IMAGES_QUALITIES__: '[75]', __IMAGES_MAX_REDIRECTS__: '3', __IMAGES_CONTENT_DISPOSITION__: '"inline"', __IMAGES_CONTENT_SECURITY_POLICY__: '"default-src none"' } });
    const worker = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: date, compatibilityFlags: flags,
      bindings: { ADMIN_SUPABASE_AUTH_ENABLED:'true',SUPABASE_URL:managedProvider,SUPABASE_ANON_KEY:anon,CF_ACCESS_ISSUER: issuer, CF_ACCESS_AUDIENCE: audience, ADMIN_ALLOWED_EMAILS: 'john@example.test', ADMIN_SITE_ORIGIN: origin, BACKEND_API_TOKEN: 'synthetic-pages-machine-secret-value', LULU_CLIENT_SECRET: 'synthetic-worker-lulu-owner-secret', CRON_SECRET: cron, GELATO_WEBHOOK_SECRET: webhook,
        GELATO_DRAFT_SUBMISSION_ENABLED: 'false', GELATO_CANCEL_ENABLED: 'false', GELATO_STATUS_RELAY_ENABLED: 'false',
        GELATO_STATUS_POLLING_ENABLED: 'false', GELATO_SCHEDULED_STATUS_ENABLED: 'false', GELATO_NOTIFICATIONS_ENABLED: 'false' },
      serviceBindings: { ASSETS: async () => { assets++; return new WorkerResponse(syntheticPng, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' } }); } },
      outboundService: async request => {
        if(new URL(request.url).origin===managedProvider){
          const path=new URL(request.url).pathname;
          const reply=(value:unknown)=>new WorkerResponse(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
          if(path==='/auth/v1/user'){managedUserReads++;assert.equal(request.headers.get('authorization'),'Bearer '+managedToken);return reply(managedUser);}
          if(path==='/auth/v1/token'&&new URL(request.url).searchParams.get('grant_type')==='password')return reply(managedSession);
          if(path==='/auth/v1/token'){managedRefreshes++;assert.equal(new URL(request.url).search,'?grant_type=refresh_token');return reply(managedSession);}
          if(path==='/auth/v1/logout'){managedLogouts++;assert.equal(new URL(request.url).search,'?scope=local');return new WorkerResponse(null,{status:204});}
          throw Error('Unexpected managed fixture transport');
        }
        if (request.url === issuer + '/cdn-cgi/access/certs') return new WorkerResponse(JSON.stringify({ keys: [jwk] }), { headers: { 'Content-Type': 'application/json' } });
        assert.equal(request.url, 'https://adapter.example.test/called', 'no real provider transport'); adapter++; return new WorkerResponse('synthetic');
      },
    }));
    try {
      for (const path of ['/api/orders', '/_next/data/wrong-build/orders.json', '/_next/data/current-build/api/admin/send-amazon-message.json', '/_next/unknown', '/_next/image?url=/private-sentinel.png', '/cdn-cgi/image/width=100/private-sentinel.png']) {
        const beforeAssets = assets, beforeAdapter = adapter;
        const response = await worker.dispatchFetch('https://direct-deployment.pages.dev' + path, { headers: { 'x-request-id': 'attacker', 'x-middleware-subrequest': 'bypass', 'x-matched-path': '/api/checkout/create' } });
        assert.equal(response.status, 401, path); assert.equal(assets, beforeAssets); assert.equal(adapter, beforeAdapter); assert.notEqual(response.headers.get('x-request-id'), 'attacker'); assert.match(response.headers.get('cache-control')!, /private.*no-store/);
      }
      for (const method of ['GET', 'HEAD']) {
        const response = await worker.dispatchFetch(origin + '/_next/data/current-build/api/admin/send-amazon-message.json', { method, headers: { cookie: 'CF_Authorization=' + jwt, 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/' } }); assert.equal(response.status, 403);
      }
      const human = { cookie: 'CF_Authorization=' + jwt, 'sec-fetch-site': 'same-origin', referer: origin + '/orders' };
      const image = await worker.dispatchFetch(origin + '/_next/image?url=/private-sentinel.png&w=640&q=75', { headers: human }); assert.equal(image.status, 200); assert.deepEqual(new Uint8Array(await image.arrayBuffer()), syntheticPng); assert.equal(assets, 1); assert.match(image.headers.get('cache-control')!, /private.*no-store/); assert.ok(image.headers.get('x-request-id'));
      const deniedImage = await worker.dispatchFetch(origin + '/_next/image?url=/not-allowed.png&w=640&q=75', { headers: human });
      assert.equal(deniedImage.status, 400); assert.equal(assets, 1, 'unmatched image pattern must not read assets');
      const machine = await worker.dispatchFetch(origin + '/api/internal/synthetic', { method: 'POST', headers: { authorization: 'Bearer synthetic-pages-machine-secret-value', 'x-request-id': 'caller-id', 'x-middleware-subrequest': 'bypass' }, body: 'synthetic-request-body' });
      assert.equal(machine.status, 200); const body = await machine.json() as { requestId: string; internal: null; body: string };
      assert.equal(body.requestId, machine.headers.get('x-request-id')); assert.notEqual(body.requestId, 'caller-id'); assert.equal(body.internal, null); assert.equal(body.body, 'synthetic-request-body');
      // Boundary and actual Next route are separately bundled: refreshed cookies must cross the request boundary.
      const expired='base64-'+Buffer.from(JSON.stringify({...managedSession,expires_at:Math.floor(Date.now()/1000)-60})).toString('base64url');
      const refreshBefore=managedRefreshes,readsBefore=managedUserReads;
      const refreshed=await worker.dispatchFetch(origin+'/api/admin/session',{headers:{cookie:'__Host-lhl-admin='+expired+'; __Host-lhl-admin-remember=1',referer:origin+'/orders'}});
      assert.equal(refreshed.status,200,await refreshed.clone().text());assert.deepEqual(await refreshed.json(),{authenticated:true});
      assert.equal(managedRefreshes,refreshBefore+1,'Downstream actual handler must receive fresh session, not refresh again');
      assert.equal(managedUserReads,readsBefore+2,'Both boundary and separate actual route verify against Auth');
      const rotated=refreshed.headers.getSetCookie();assert(rotated.some(value=>value.startsWith('__Host-lhl-admin.2=')));assert(rotated.some(value=>value.startsWith('__Host-lhl-admin-remember=1')));
      for(const value of rotated.filter(value=>!value.includes('Max-Age=0'))){assert.match(value,/HttpOnly/i);assert.match(value,/Secure/);assert.match(value,/Max-Age=2592000/);}
      const verified=await worker.dispatchFetch(origin+'/api/auth/sign-in',{method:'POST',headers:{origin,'Content-Type':'application/json'},body:JSON.stringify({username:managedEmail,password:'synthetic-password',remember:false,returnTo:'/orders'})});
      assert.equal(verified.status,200,await verified.clone().text());assert.deepEqual(await verified.json(),{authenticated:true,redirectTo:'/orders'});
      const loginCookies=verified.headers.getSetCookie().filter(value=>!value.includes('Max-Age=0'));assert(loginCookies.length>=4);for(const value of loginCookies)assert(!/Max-Age=|Expires=/i.test(value));
      const logout=await worker.dispatchFetch(origin+'/api/auth/sign-out',{method:'POST',headers:{origin,'Content-Type':'application/json',cookie:loginCookies.map(value=>value.split(';')[0]).join('; ')},body:'{}'});
      assert.equal(logout.status,200);assert.equal(managedLogouts,1);assert(logout.headers.getSetCookie().some(value=>value.startsWith('__Host-lhl-admin.2=')&&value.includes('Max-Age=0')));
      assert.equal((await worker.dispatchFetch(origin+'/api/auth/sign-in',{method:'POST',headers:{origin:'https://evil.test','Content-Type':'application/json'},body:'{}'})).status,403);
      const beforeGelatoAssets = assets;
      await verifyGelatoStatusRouting((path, init) => worker.dispatchFetch(origin + path, init),
        { backend: 'synthetic-pages-machine-secret-value', cron, webhook });
      assert.equal(assets, beforeGelatoAssets, 'OFF Gelato routes must not read assets');
      const rawLulu = ' {"data":{"note":"Unicode ☃ whitespace"}} ';
      const luluDigest = createHmac('sha256', 'synthetic-worker-lulu-owner-secret').update(rawLulu).digest('base64');
      const signed = await worker.dispatchFetch(origin + '/api/webhooks/lulu/status', { method: 'POST', headers: { 'lulu-hmac-sha256': luluDigest }, body: rawLulu }); assert.equal(signed.status, 200); assert.deepEqual(await signed.json(), { valid: true });
      assert.equal((await worker.dispatchFetch(origin + '/api/webhooks/lulu/status', { method: 'POST', headers: { 'lulu-hmac-sha256': luluDigest }, body: rawLulu + ' ' })).status, 401);
    } finally { await worker.dispose(); }
    // Execute the actual postbuild script against a controlled synthetic filesystem.
    const fixture = join(folder, 'postbuild-fixture');
    for (const path of ['.open-next/cloudflare', '.open-next/cloudflare-templates', '.open-next/middleware', '.open-next/server-functions/default', '.open-next/assets', '.next/static', 'public']) await mkdir(join(fixture, path), { recursive: true });
    await mkdir(join(fixture, 'scripts'));
    for (const file of ['enforce-pages-access-boundary.mts', 'security-public-routes.mts']) await copyFile(resolve('scripts', file), join(fixture, 'scripts', file));
    await symlink(resolve('src'), join(fixture, 'src'));
    await symlink(resolve('node_modules'), join(fixture, 'node_modules'));
    await copyFile(join(templates, 'worker.js'), join(fixture, '.open-next/worker.js'));
    for (const helper of ['images.js', 'init.js', 'skew-protection.js', 'next-env.mjs']) {
      await writeFile(join(fixture, '.open-next/cloudflare', helper), `export const COMPILED_HELPER_MARKER=${JSON.stringify(helper)};`);
      await writeFile(join(fixture, '.open-next/cloudflare-templates', helper), 'throw new Error("RAW_TEMPLATE_MUST_NOT_BE_PACKAGED");');
    }
    await writeFile(join(fixture, '.open-next/middleware/handler.mjs'), 'export function handler(){}');
    await writeFile(join(fixture, '.open-next/server-functions/default/handler.mjs'), 'export function handler(){}');
    await writeFile(join(fixture, '.next/static/synthetic.js'), '// synthetic static bundle');
    await writeFile(join(fixture, 'public/pdf.worker.min.mjs'), '// synthetic public worker');
    execFileSync('bash', [resolve('scripts/postbuild.sh')], { cwd: fixture, env: { ...process.env, PATH: dirname(process.execPath) + ':' + process.env.PATH }, stdio: 'pipe' });
    for (const helper of ['images.js', 'init.js', 'skew-protection.js', 'next-env.mjs']) assert.match(await readFile(join(fixture, '.open-next/cloudflare/cloudflare', helper), 'utf8'), /COMPILED_HELPER_MARKER/);
    assert.deepEqual(JSON.parse(await readFile(join(fixture, '.open-next/cloudflare/_routes.json'), 'utf8')), pagesRoutes);
    assert.ok((await readFile(join(fixture, '.open-next/cloudflare/_worker.js'), 'utf8')).includes('withBackendAccess(request,'));
  } finally { await rm(folder, { recursive: true, force: true }); }
  console.log('Packaged actual OpenNext template + image helper: raw-entry denial before image/assets/adapter, runtime JWT bindings, data/unknown paths, CSRF, request IDs/cache policy, body preservation and fail-closed transform passed; zero live traffic');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
