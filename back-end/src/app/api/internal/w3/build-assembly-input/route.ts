import { hasCompletedW3Assembly } from '@/lib/books/w3-assembly-state';
import { NextRequest, NextResponse } from 'next/server';
import { verifyBearerAuth } from '@/lib/auth';
import { fetchOrderRowByAnyId } from '@/lib/order-lookup';
import { downloadManifest } from '@/lib/r2-service';
import { claimTime } from '@/lib/w2a-execution-failure';
import { supabase } from '@/lib/supabase-client';
import {
  buildSkippedW3AssemblyWorkflowFields,
  claimAndStartW3AssemblyJob,
  type W3AssemblyWorkflowFields,
} from '@/lib/workflow-jobs';
import {
  buildW3AssemblyInput,
  type BuildW3AssemblyInputResult,
  type LoadManifestForW3,
} from '@/lib/books';
import { normalizePoseScaleAsset, type NormalizePoseScaleFn } from '@/lib/pose-scale-normalization';

export const dynamic = 'force-dynamic';

type JsonRecord = Record<string, unknown>;
type W3ReplayGuardOrderRow = {
  product_info?: unknown;
  character_specs?: unknown;
  character_hash?: string | null;
  id?: number | null;
  orderId?: string | null;
  workflow_step?: string | null;
  execution_status?: string | null;
  status?: string | null;
  manifest_3_url?: string | null;
  next_workflow?: string | number | null;
  current_workflow?: string | null;
  started_at?: string | null;
  updated_at?: string | null;
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unwrapPayloadObject(value: unknown): JsonRecord | null {
  if (!isRecord(value)) {
    return null;
  }

  return isRecord(value.payload) ? value.payload : value;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    return value !== 0;
  }

  if (typeof value !== 'string') {
    return false;
  }

  return ['1', 'true', 'yes', 'y', 'on'].includes(value.trim().toLowerCase());
}

function pickBodyValue(body: JsonRecord, key: string): unknown {
  if (key in body) {
    return body[key];
  }

  const nested = body.body;
  if (isRecord(nested) && key in nested) {
    return nested[key];
  }

  const orderContext = body.orderContext;
  if (isRecord(orderContext) && key in orderContext) {
    return orderContext[key];
  }

  return undefined;
}

function shouldSkipCompletedW3Replay(
  orderRow: W3ReplayGuardOrderRow | null,
  forceReplay: boolean,
): boolean {
  if (!orderRow || forceReplay) {
    return false;
  }

  return hasCompletedW3Assembly(orderRow);
}

async function lookupReplayGuardOrderRow(
  orderId: string,
  body: JsonRecord,
): Promise<W3ReplayGuardOrderRow | null> {
  const fields = 'id, orderId, product_info, character_specs, character_hash, workflow_step, execution_status, status, manifest_3_url, next_workflow, current_workflow, started_at, updated_at';
  const orderRowId = pickBodyValue(body, 'orderDbId');
  if (orderRowId != null) {
    const { data, error } = await supabase.from('orders').select(fields)
      .eq('id', orderRowId).eq('orderId', orderId).maybeSingle();
    if (error) throw new Error('Cannot verify W3 order ownership');
    return data;
  }
  const lookup = await fetchOrderRowByAnyId<W3ReplayGuardOrderRow>(
    supabase,
    orderId,
    fields,
  );
  return lookup.row ?? null;
}

// An operator may explicitly select an intake name's first word for this
// book. Never infer a correction from spaces or accept a webhook name.
// Keep all artwork inputs and the original W0 document intact.
function applyFirstNameCorrection(
  payload: BuildW3AssemblyInputResult,
  row: W3ReplayGuardOrderRow | null,
  orderDbId: unknown,
) {
  if (!row || !isRecord(row.product_info) || !('_book_first_name_only' in row.product_info)) return;
  const correction = row.product_info._book_first_name_only;
  const intake = toTrimmedString(payload.characterSpecs.childName);
  const first = intake?.split(/\s+/)[0];
  if (!isRecord(correction) || correction.orderId !== payload.orderId ||
      !row.id || row.id !== orderDbId || row.id !== correction.orderRowId || row.orderId !== payload.orderId ||
      !payload.characterHash || payload.characterHash !== row.character_hash || correction.characterHash !== row.character_hash ||
      payload.oneManifestSchema !== 'lhb.run-manifest@v3' || !first || first === intake ||
      !isRecord(row.character_specs) || row.character_specs.childName !== first) {
    throw new Error('W3 first-name correction does not match this book and intake');
  }
  payload.characterSpecs = { ...payload.characterSpecs, childName: first };
}

export async function buildW3AssemblyInputResponse(
  body: JsonRecord,
  options: {
    loadManifest?: LoadManifestForW3;
    defaultBackendUrl?: string;
    normalizePoseScale?: NormalizePoseScaleFn;
    deferPoseScale?: boolean;
    signal?: AbortSignal;
    lookupOrderRow?: (orderId: string, rawBody: JsonRecord) => Promise<W3ReplayGuardOrderRow | null>;
    instrumentAssemblyJob?: (
      payload: BuildW3AssemblyInputResult,
      rawBody: JsonRecord,
    ) => Promise<W3AssemblyWorkflowFields>;
  } = {},
): Promise<BuildW3AssemblyInputResult & W3AssemblyWorkflowFields & { success: true }> {
  let workflowFields = buildSkippedW3AssemblyWorkflowFields('w3-order-already-complete');
  const forceReplay = toBoolean(pickBodyValue(body, 'force'));
  const rawClaim = pickBodyValue(body, 'claimedAt');
  const claimedAt = typeof rawClaim === 'string' ? rawClaim : null;
  const normalizePoseScale = options.normalizePoseScale ?? normalizePoseScaleAsset;
  const result = await buildW3AssemblyInput(body, {
    loadManifest: options.loadManifest ?? downloadManifest,
    defaultBackendUrl: options.defaultBackendUrl,
    deferPoseScale: options.deferPoseScale,
    normalizePoseScale: input => {
      options.signal?.throwIfAborted();
      return normalizePoseScale(input);
    },
    beforeNormalize: async payload => {
      options.signal?.throwIfAborted();
      const lookup = options.lookupOrderRow ?? lookupReplayGuardOrderRow;
      const orderRow = await lookup(payload.orderId, body);
      if (shouldSkipCompletedW3Replay(orderRow, forceReplay)) return false;

      applyFirstNameCorrection(payload, orderRow, pickBodyValue(body, 'orderDbId'));

      // Router dispatches carry a physical order ID and the timestamp of its lease.
      if (rawClaim != null || pickBodyValue(body, 'orderDbId') != null) {
        const start = claimTime(claimedAt);
        if (!start || orderRow?.execution_status !== 'processing' ||
            orderRow.current_workflow !== '3' || claimTime(orderRow.started_at) !== start) {
          throw new Error('W3 order claim is no longer active');
        }
        if (!options.lookupOrderRow) {
          // Fence the transition to the durable job against a simultaneous recovery.
          const { data, error } = await supabase.from('orders')
            .update({ updated_at: new Date().toISOString() })
            .eq('id', orderRow.id).eq('orderId', payload.orderId)
            .eq('execution_status', 'processing').eq('current_workflow', '3')
            .eq('started_at', orderRow.started_at).eq('updated_at', orderRow.updated_at)
            .select('id');
          if (error || !data?.length) throw new Error('W3 order claim changed before assembly started');
        }
      }
      options.signal?.throwIfAborted();
      workflowFields = options.instrumentAssemblyJob
        ? await options.instrumentAssemblyJob(payload, body)
        : await claimAndStartW3AssemblyJob({ ...payload, claimedAt, orderDbId: orderRow?.id });
      return !workflowFields.workflowSkipped;
    },
  });

  return {
    success: true,
    ...result,
    ...workflowFields,
  };
}

/**
 * POST /api/internal/w3/build-assembly-input
 *
 * Internal endpoint for the repo-centric W3 orchestrator. It resolves the
 * canonical per-order assembly context, loads the companion 1/2B manifests,
 * and returns a normalized payload for the remaining n8n render/upload steps.
 *
 * Auth: Authorization: Bearer <BACKEND_API_TOKEN>
 */
export async function POST(request: NextRequest) {
  const auth = verifyBearerAuth(request);
  if (!auth.ok) {
    return NextResponse.json(
      { error: `Unauthorized - ${auth.error}` },
      { status: 401 },
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON body' },
      { status: 400 },
    );
  }

  const body = unwrapPayloadObject(parsedBody);
  if (!body) {
    return NextResponse.json(
      { error: 'Request body must be a JSON object' },
      { status: 400 },
    );
  }

  try {
    const response = await buildW3AssemblyInputResponse(body, {
      defaultBackendUrl: request.nextUrl.origin,
      signal: request.signal,
      deferPoseScale: request.nextUrl.searchParams.get('poseScale') === 'per-pose',
    });
    return NextResponse.json(response);
  } catch (error: unknown) {
    console.error('[Internal W3 Build Assembly Input] Error:', error);
    return NextResponse.json(
      {
        error: 'Failed to build W3 assembly input',
        details: getErrorMessage(error),
      },
      { status: 500 },
    );
  }
}
