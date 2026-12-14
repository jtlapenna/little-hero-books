import { NextRequest, NextResponse } from 'next/server';
import { buildValidatedW2ABootstrapManifest } from '@/app/api/internal/w2a/bootstrap-manifest/route';
import { requireAdminAuth } from '@/lib/admin-auth';
import { buildW2ABaseInput } from '@/lib/books/w2a-base-input';
import { candidateBaseKey, previousBaseKey } from '@/lib/books/kept-base';
import { buildManifestKeyHintOptionsFromOrderLike, resolveOrderPathContext } from '@/lib/order-paths';
import { getObject, putObject, R2_PUBLIC_BUCKET } from '@/lib/r2-client';
import { getOrderFromSupabase, updateOrderInSupabase } from '@/lib/supabase-client';
import { finishedBookIssue, runMayBeLive, sharedArtIssue } from '@/lib/w2a-fresh-run';

export const dynamic = 'force-dynamic';

type Row = Record<string, unknown>;

const MODEL_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image-preview:generateContent';
const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const imageType = (bytes: Uint8Array) => (bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : 'image/png');
const record = (value: unknown): Row => {
  if (typeof value === 'string') { try { return record(JSON.parse(value)); } catch { return {}; } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
};

async function readInline(key: string) {
  const response = await getObject(R2_PUBLIC_BUCKET, key);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error(`Reference image is empty: ${key}`);
  return { mimeType: imageType(bytes), data: bytes.toString('base64') };
}

/**
 * POST /api/admin/orders/[orderId]/base-character
 *   { action: 'generate' } makes a new base option beside the current base.
 *   { action: 'use' }      makes that option the base (the old one is kept as a copy).
 * Neither starts pose generation; that is Regenerate 2A with keepBase.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const auth = await requireAdminAuth(request);
  if (!auth.ok) return auth.response;

  const { orderId } = await params;
  const body = record(await request.json().catch(() => ({})));
  const action = text(body.action);
  if (action !== 'generate' && action !== 'use') return fail('Unknown action', 400);

  const order = await getOrderFromSupabase(orderId).catch(() => null) as Row | null;
  if (!order) return fail('Order not found', 404);
  // Poses waiting for review, and stuck runs, stay marked "processing" with nothing running,
  // so only a queued run or a recent claim blocks.
  if (runMayBeLive(order) || order.execution_status === 'ready_for_processing') {
    return fail('A workflow is queued or running for this order. Try again when it finishes.', 409);
  }
  const finished = finishedBookIssue(order);
  if (finished) return fail(finished, 409);

  const characterHash = text(order.character_hash);
  if (!characterHash) return fail('This order has no character yet', 409);

  try {
    const perBookId = text(order.orderId ?? order.order_id) || orderId;
    const hints = buildManifestKeyHintOptionsFromOrderLike(order);
    const { bookId, orderPrefix } = resolveOrderPathContext(perBookId, hints);
    const oneManifestUrl = text(order.one_manifest_url);
    // The order's frozen intake file supplies the child's details and the book format and version,
    // read the same way the workflow reads them. Without them the format is guessed.
    const intake = oneManifestUrl ? await buildValidatedW2ABootstrapManifest({ orderId: perBookId, oneManifestUrl }) : null;
    const input = await buildW2ABaseInput({
      orderId: perBookId, orderPrefix, characterHash,
      ...(intake
        ? { oneManifestUrl, bookId: intake.bookId, formatId: 'formatId' in intake ? intake.formatId : undefined,
            configVersion: 'configVersion' in intake ? intake.configVersion : undefined }
        : { bookId, characterSpecs: record(order.character_specs) }),
    }, { defaultBackendUrl: request.nextUrl.origin });
    const candidateKey = candidateBaseKey(input.baseCharacterKey);

    if (action === 'use') {
      const shared = await sharedArtIssue(order);
      if (shared) return fail(shared, 409);
      const candidate = await (await getObject(R2_PUBLIC_BUCKET, candidateKey)).arrayBuffer();
      const candidateType = imageType(new Uint8Array(candidate));
      const current = await getObject(R2_PUBLIC_BUCKET, input.baseCharacterKey, { allowNotFound: true });
      if (current.ok) {
        const previous = await current.arrayBuffer();
        await putObject(R2_PUBLIC_BUCKET, previousBaseKey(input.baseCharacterKey), previous, imageType(new Uint8Array(previous)));
      }
      await putObject(R2_PUBLIC_BUCKET, input.baseCharacterKey, candidate, candidateType);
      await updateOrderInSupabase(perBookId, { updated_at: new Date().toISOString() });
      return NextResponse.json({ success: true, baseCharacterKey: input.baseCharacterKey });
    }

    const apiKey = process.env.GOOGLE_GEMINI_API_KEY;
    if (!apiKey) return fail('The image model is not configured', 500);
    // Both references are required. A base made without them is what this tool exists to replace.
    if (!input.hairRefS3Key) return fail('This order has no hair reference', 409);
    const parts = [
      { text: input.userPromptText },
      { text: input.requestParts.baseLabel },
      { inlineData: await readInline(input.baseRefS3Key) },
      { text: input.requestParts.hairLabel },
      { inlineData: await readInline(input.hairRefS3Key) },
    ];
    const response = await fetch(MODEL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { role: 'system', parts: [{ text: input.systemInstructionText }] },
        contents: [{ role: 'user', parts }],
        generationConfig: input.generationConfig,
      }),
    });
    if (!response.ok) return fail(`The image model refused the request (${response.status}). Try again.`, 502);
    const result = record(await response.json());
    const output = (Array.isArray(result.candidates) ? result.candidates : [])
      .flatMap((entry) => (record(record(entry).content).parts as unknown[] | undefined) ?? [])
      .filter((part) => !record(part).thought)
      .map((part) => record(record(part).inlineData ?? record(part).inline_data))
      .filter((inline) => text(inline.data))
      .at(-1);
    if (!output) return fail('The image model returned no image. Try again.', 502);
    const image = Buffer.from(text(output.data), 'base64');
    await putObject(R2_PUBLIC_BUCKET, candidateKey, image, imageType(image));
    return NextResponse.json({ success: true, candidateUrl: `/api/assets/${candidateKey}?v=${Date.now()}` });
  } catch (error: unknown) {
    console.error('[Base Character] Error:', error instanceof Error ? error.message : String(error));
    return fail('The base character could not be prepared. Nothing was changed.', 500);
  }
}
