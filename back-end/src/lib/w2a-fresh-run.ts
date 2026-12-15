// Rules for an operator's "start over". A finished character run leaves behind things that stop
// the next one, and some books must not be redrawn at all.
import { printStarted } from '@/lib/book-review-ownership';
import { deleteObject, getObject, putObject, R2_ORDERS_BUCKET } from '@/lib/r2-client';
import { supabase } from '@/lib/supabase-client';
import { claimTime } from '@/lib/w2a-execution-failure';
import { isWorkflowJobTerminalStatus } from '@/lib/workflow-jobs/claiming';
import type { WorkflowJobStatus } from '@/lib/workflow-jobs/types';

type Row = Record<string, unknown>;
const LIVE_RUN_MS = 30 * 60 * 1000;

/** True while a claimed run is recent enough that it may still be writing images. */
export function runMayBeLive(order: Row, now = Date.now()): boolean {
  const claimed = claimTime(order.started_at);
  return Boolean(order.current_workflow && claimed && now - Date.parse(claimed) < LIVE_RUN_MS);
}

/** Why this book's art is final, or null when it may be redrawn. */
export function finishedBookIssue(order: Row): string | null {
  if (order.customer_approval_status === 'admin_override') return 'An admin authorized printing for this book';
  if (order.customer_approval_status === 'approved') return 'The customer already approved this book';
  return printStarted(order) ? 'This book was already sent to print' : null;
}

/** Books with the same character share image files, so redrawing one redraws them all. */
export async function sharedArtIssue(order: Row): Promise<string | null> {
  const characterHash = String(order.character_hash ?? '').trim();
  if (!characterHash) return null;
  const { data, error } = await supabase.from('orders').select('*').eq('character_hash', characterHash);
  if (error) throw error;
  for (const other of (data ?? []) as Row[]) {
    if (String(other.id) === String(order.id)) continue;
    if (finishedBookIssue(other) || runMayBeLive(other)) {
      return `Order ${String(other.orderId ?? other.order_id ?? other.id)} uses these same character images and is approved, printing or being generated`;
    }
  }
  return null;
}

/**
 * The order metadata without the previous run's ownership. It records that an operator chose to
 * run again over the existing images, which failed-run recovery needs to know.
 */
export function productInfoForNewRun(value: unknown, queuedAt: string): Row | null {
  if (value != null && (typeof value !== 'object' || Array.isArray(value))) return null;
  const { _w2a_parent_claim, _w2a_native_retry, _w2a_failure, ...kept } = (value ?? {}) as Row;
  return { ...kept, ...(_w2a_failure ? { _w2a_previous_failure: _w2a_failure } : {}), _w2a_fresh_run: queuedAt };
}

/** Moves the previous 2A manifest into history/. A new run only starts when none is in place. */
export async function archiveManifests(keys: string[], stamp: string): Promise<boolean> {
  let moved = false;
  for (const key of keys) {
    const found = await getObject(R2_ORDERS_BUCKET, key, { allowNotFound: true });
    if (!found.ok) continue;
    const history = key.replace(/([^/]+)\.json$/, `history/$1-${stamp}.json`);
    await putObject(R2_ORDERS_BUCKET, history, await found.arrayBuffer(), 'application/json');
    await deleteObject(R2_ORDERS_BUCKET, key);
    moved = true;
  }
  return moved;
}

/**
 * A pose job has the same identity on every run of an order, and a finished one cannot run again.
 * The old jobs keep their history under a new name and stage, so the new run creates its own and
 * recovery checks, which expect one job per pose, only see the current ones.
 */
export async function supersedePoseJobs(orderId: string, stamp: string): Promise<void> {
  const { data, error } = await supabase.from('workflow_jobs').select('id,idempotency_key,stage,status')
    .eq('order_id', orderId).in('job_type', ['w2a-single-pose', 'w2b-single-pose']);
  if (error) throw error;
  for (const job of (data ?? []) as Array<{ id: number; idempotency_key: string | null; stage: string; status: WorkflowJobStatus }>) {
    const key = job.idempotency_key ?? '';
    if (!key || key.includes(':superseded:')) continue;
    const saved = await supabase.from('workflow_jobs').update({
      idempotency_key: `${key}:superseded:${stamp}`, stage: `${job.stage}-superseded`,
      // Nothing watches the new stage name, so an unfinished job is closed here.
      ...(isWorkflowJobTerminalStatus(job.status) ? {} : { status: 'canceled', canceled_at: new Date().toISOString() }),
    } as never).eq('id', job.id);
    if (saved.error) throw saved.error;
  }
}
