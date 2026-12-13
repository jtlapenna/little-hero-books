import { getCronExcludedOrderReason } from './cron-order-guards';
import { hasCompletedW3Assembly } from './books/w3-assembly-state';
import { listN8NExecutionPage, readN8NExecution } from './n8n-recovery-client';
import { compareAndSetBookReview } from './book-review-invalidation';
import { claimTime, failureRecord } from './w2a-execution-failure';
import { supabase } from './supabase-client';
import { appendWorkflowJobEvent, getLatestWorkflowJobAttemptForJob } from './workflow-jobs';

const W3_WORKFLOW_ID = 'D4rQ0zJG8JlKhZqq';
type Row = Record<string, unknown>;
const terminalErrors = new Set(['error', 'crashed', 'canceled']);
// Leave the backend time to wind down after an HTTP caller stops waiting.
const W3_CLAIM_GRACE_MS = 5 * 60_000;
const W3_DISPATCH_WINDOW_MS = 120_000;

export function requiresW3ClaimRecovery(row: Row): boolean {
  return (row.execution_status === 'processing' && row.current_workflow === '3') ||
    row.error_type === 'w3_assembly_failed';
}

async function listDispatches(start: string) {
  const candidates = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const { entries, nextCursor } = await listN8NExecutionPage(100, W3_WORKFLOW_ID, cursor);
    for (const entry of entries) {
      const runStart = claimTime(entry.startedAt);
      if (runStart && runStart >= start && Date.parse(runStart) - Date.parse(start) < W3_DISPATCH_WINDOW_MS) {
        candidates.push(entry);
      }
    }
    if (entries.some(entry => {
      const time = claimTime(entry.startedAt);
      return time && time < start;
    }) || !nextCursor) return candidates;
    cursor = nextCursor;
  }
  throw Error('W3 claim history exceeds the inspection limit');
}

export function matchesW3Claim(row: Row, execution: unknown): boolean {
  const run = failureRecord(execution);
  const start = claimTime(row.started_at);
  if (row.execution_status !== 'processing' || row.current_workflow !== '3' || !start ||
      !run || run.workflowId !== W3_WORKFLOW_ID) return false;
  const runStart = claimTime(run.startedAt);
  if (!runStart || runStart < start) return false;
  const result = failureRecord(failureRecord(run.data)?.resultData);
  const nodes = failureRecord(result?.runData);
  const webhook = nodes?.['Webhook Trigger (Book Assembly)1'];
  if (!Array.isArray(webhook) || webhook.length !== 1) return false;
  const output = failureRecord(failureRecord(webhook[0])?.data)?.main;
  if (!Array.isArray(output) || !Array.isArray(output[0]) || output[0].length !== 1) return false;
  const json = failureRecord(failureRecord(output[0][0])?.json);
  const payload = failureRecord(json?.body) ?? json;
  return !!payload && !!row.orderId && payload.orderId === row.orderId &&
    String(payload.orderDbId ?? '') === String(row.id) && claimTime(payload.claimedAt) === start;
}

export function matchesStoppedW3Claim(row: Row, execution: unknown): boolean {
  const run = failureRecord(execution);
  const startedAt = claimTime(run?.startedAt), stoppedAt = claimTime(run?.stoppedAt);
  return !!startedAt && !!stoppedAt && stoppedAt >= startedAt &&
    terminalErrors.has(String(run?.status)) && matchesW3Claim(row, execution);
}

async function blockingAssemblyJobs(orderId: string, claimStartedAt: string) {
  const { data, error } = await supabase.from('workflow_jobs')
    .select('id, job_type, status, input_snapshot, attempt_count, lease_expires_at, updated_at')
    .eq('order_id', orderId).eq('stage', '3').gte('created_at', claimStartedAt)
    .not('status', 'in', '(failed,dead_lettered,canceled)').limit(2);
  if (error) throw Error('Could not check assembly job ownership');
  return data ?? [];
}

type AssemblyFailure = { executionId: string; stoppedAt: string; message: string };
const recoverableJobStatuses = new Set(['queued','claimed','running','polling']);
const recoverableAttemptStatuses = new Set(['claimed','running','polling']);

export async function hasActiveW3AssemblyJob(orderId: string): Promise<boolean> {
  const { data, error } = await supabase.from('workflow_jobs').select('id').eq('order_id', orderId)
    .eq('stage', '3').in('status', ['queued','claimed','running','polling','retry_waiting']).limit(1);
  if (error) throw Error('Could not check current W3 job ownership');
  return Boolean(data?.length);
}

async function closeStoppedAssemblyJob(orderId: string, start: string, failure: AssemblyFailure): Promise<boolean> {
  const jobs = await blockingAssemblyJobs(orderId, start);
  if (!jobs.length) return true;
  const [job] = jobs;
  const expiresAt = claimTime(job.lease_expires_at);
  const queuedBeforeClaim = job.status === 'queued' && job.attempt_count === 0 && !job.lease_expires_at;
  if (jobs.length !== 1 || job.job_type !== 'w3-book-assembly' || !recoverableJobStatuses.has(job.status) ||
      (!queuedBeforeClaim && (!expiresAt || Date.parse(expiresAt) > Date.now())) ||
      claimTime(failureRecord(job.input_snapshot)?.claimedAt) !== start) return false;

  const attempt = await getLatestWorkflowJobAttemptForJob(job.id);
  const attemptStart = claimTime(attempt?.started_at);
  if (!attempt && job.status !== 'queued' && job.status !== 'claimed') return false;
  if (attempt && (attempt.attempt !== job.attempt_count || !attemptStart || attemptStart > failure.stoppedAt ||
      attempt.worker_kind !== 'n8n')) return false;

  // The saved n8n execution is terminal and belongs to this claim. Each
  // write is fenced. A previously recorded failure can finish after interruption.
  if (attempt && attemptStart && recoverableAttemptStatuses.has(attempt.status)) {
    const { data, error } = await supabase.from('workflow_job_attempts').update({
      status: 'failed', ended_at: failure.stoppedAt,
      duration_ms: Date.parse(failure.stoppedAt) - Date.parse(attemptStart),
      error_message: failure.message, error_details: { n8nExecutionId: failure.executionId },
    }).eq('id', attempt.id).eq('job_id', job.id).eq('status', attempt.status)
      .is('ended_at', null).eq('updated_at', attempt.updated_at).select('id');
    if (error) throw error;
    if (!data?.length) return false;
  } else if (attempt && (attempt.status !== 'failed' || attempt.error_details?.n8nExecutionId !== failure.executionId)) {
    return false;
  }

  let update = supabase.from('workflow_jobs').update({
    status: 'failed', failed_at: failure.stoppedAt, lease_owner: null, lease_expires_at: null,
    last_error: { message: failure.message, n8nExecutionId: failure.executionId },
  }).eq('id', job.id).eq('status', job.status).eq('attempt_count', job.attempt_count)
    .eq('updated_at', job.updated_at);
  update = job.lease_expires_at ? update.eq('lease_expires_at', job.lease_expires_at) : update.is('lease_expires_at', null);
  const { data, error } = await update.select('id');
  if (error) throw error;
  if (!data?.length) return false;
  await appendWorkflowJobEvent({ jobId: job.id, attemptId: attempt?.id ?? null, eventType: 'failed',
    payload: { source: 'w3-claim-recovery', n8nExecutionId: failure.executionId, message: failure.message } });
  return true;
}

const recoveryPorts = {
  async hasBlockingAssemblyJob(orderId: string, claimStartedAt: string) {
    return (await blockingAssemblyJobs(orderId, claimStartedAt)).length > 0;
  },
  closeStoppedAssemblyJob,
  list: listDispatches,
  read: readN8NExecution,
  update: compareAndSetBookReview,
  now: () => Date.now(),
};

type RecoveryPorts = Omit<typeof recoveryPorts, 'closeStoppedAssemblyJob'> &
  Partial<Pick<typeof recoveryPorts, 'closeStoppedAssemblyJob'>>;

// Only pre-render requests can be replayed without duplicating a PDF render.
// Never put raw provider messages, request bodies or headers in the admin UI.
export function describeW3Failure(result: Row | null) {
  const error = failureRecord(result?.error);
  const node = result?.lastNodeExecuted;
  const details = [error?.message, error?.description].filter(value => typeof value === 'string').join(' ');
  const timeout = /timed out|timeout|ETIMEDOUT|ECONNRESET/i.test(details);
  const limited = /exceeded its resource limits|exceeded (?:cpu|memory)|1102.*worker/i.test(details);
  const status = Number(error?.httpCode ?? error?.statusCode);
  const missing = /Could not get parameter/i.test(details);
  const reason = limited ? 'was stopped by a Cloudflare Worker resource limit'
    : missing ? 'could not read a required node parameter'
    : timeout ? 'timed out'
    : status >= 400 && status <= 599 && Number.isInteger(status) ? 'received HTTP ' + status : 'stopped';
  const location = typeof node === 'string' && /^[\w ():.\-]{1,90}$/.test(node) ? ' at ' + node : '';
  const early = ['Fetch Repo W3 Assembly Input', 'Normalize One W3 Pose'].includes(String(node));
  const runs = failureRecord(result?.runData);
  const preRender = !!runs && Object.keys(runs).every(name => [
    'Webhook Trigger (Book Assembly)1', 'Idempotency Check', 'Fetch Repo W3 Assembly Input',
    'Prepare W3 Pose Tasks', 'Process W3 Poses Sequentially', 'Normalize One W3 Pose',
  ].includes(name));
  const transient = !limited && !missing && (status ? [408,429,502,503,504].includes(status) : timeout);
  return { summary: 'W3 assembly ' + reason + location, retryable: early && preRender && transient };
}

export async function reconcileStoppedW3Claim(row: Row, ports: RecoveryPorts = recoveryPorts,
  recovery?: { executionId: string; allowRetry: boolean }): Promise<boolean> {
  const start = claimTime(row.started_at);
  if (row.execution_status !== 'processing' || row.current_workflow !== '3' || !start ||
      typeof row.orderId !== 'string' || !row.orderId || !row.id || !row.manifest_2b_url || hasCompletedW3Assembly(row) || row.final_book_url || row.final_cover_url ||
      row.print_submission_id || row.print_claim_token || row.gelato_order_id || row.lulu_job_id) return false;
  const lastActivity = claimTime(row.updated_at) ?? start;
  if (ports.now() - Math.max(Date.parse(start), Date.parse(lastActivity)) < W3_CLAIM_GRACE_MS) return false;
  if (!ports.closeStoppedAssemblyJob && await ports.hasBlockingAssemblyJob(row.orderId, start)) return false;
  const runs = await ports.list(start);
  const matches: Array<{ entry: typeof runs[number]; execution: unknown }> = [];
  for (const entry of runs) {
    const execution = await ports.read(entry.id);
    if (failureRecord(execution)?.id === entry.id && matchesW3Claim(row, execution)) {
      matches.push({ entry, execution });
    }
  }
  if (matches.length !== 1 || !matchesStoppedW3Claim(row, matches[0].execution)) return false;
  const { entry, execution } = matches[0];
  if (recovery && recovery.executionId !== entry.id) return false;
  const result = failureRecord(failureRecord(failureRecord(execution)?.data)?.resultData);
  const nodes = failureRecord(result?.runData);
  // A completion request can outlive its n8n caller. The legacy webhook does
  // not carry a claim token, so an uncertain publication needs inspection.
  if (nodes?.['Complete Workflow Job (3)'] || nodes?.['Mark Previews Ready (3A status)']) return false;
  const { summary, retryable } = describeW3Failure(result);
  const retry = recovery?.allowRetry && retryable && failureRecord(execution)?.status === 'error' &&
    row.next_workflow === '3' && (row.retry_count ?? 0) === 0 && row.has_flags === false &&
    row.customer_approval_status === 'not_requested' && !getCronExcludedOrderReason(row) &&
    (!row.error_type || row.error_type === 'w3_stopped_pending');
  const message = summary + ' (execution ' + entry.id + '). ' + (retry ?
    'W1.5 queued one retry with the existing images.' : 'Use Retry assembly after checking the cause.');
  const stoppedAt = claimTime(failureRecord(execution)?.stoppedAt);
  if (!stoppedAt || ports.now() - Date.parse(stoppedAt) < W3_CLAIM_GRACE_MS || (ports.closeStoppedAssemblyJob &&
      !await ports.closeStoppedAssemblyJob(row.orderId, start, { executionId: entry.id, stoppedAt, message }))) return false;
  if (await ports.hasBlockingAssemblyJob(row.orderId, start)) return false;
  const now = new Date(ports.now()).toISOString();
  if (retry) return ports.update(row, {
    execution_status: 'ready_for_processing', status: 'queued_for_processing',
    current_workflow: null, started_at: null, next_workflow: '3', queued_at: now,
    retry_count: 1, last_error_at: stoppedAt, error_type: null, error_message: null,
    next_retry_at: null, updated_at: now,
  });
  return ports.update(row, {
    execution_status: 'error_requires_manual_review', error_type: 'w3_assembly_failed',
    error_message: message,
    current_workflow: null, started_at: null, next_workflow: '3',
    last_error_at: stoppedAt, next_retry_at: null, updated_at: now,
  });
}

export async function scanStoppedW3Claims() {
  const { data, error } = await supabase.from('orders').select('*')
    .eq('execution_status', 'processing').eq('current_workflow', '3')
    .lt('started_at', new Date(Date.now() - W3_CLAIM_GRACE_MS).toISOString())
    .order('started_at', { ascending: false });
  if (error) throw Error('Could not check order-row assembly claims');
  const summary = { checked: 0, markedForReview: 0, unavailable: 0 };
  for (const row of data ?? []) {
    // Give the direct W1.5 callback its six-minute lease wait. Keep this
    // scan as the fallback if n8n cannot resume the recovery branch.
    if (row.error_type === 'w3_stopped_pending' &&
      Date.now() - Date.parse(claimTime(row.last_error_at) ?? '') < 8 * 60_000) continue;
    summary.checked++;
    try {
      if (await reconcileStoppedW3Claim(row)) summary.markedForReview++;
    } catch {
      summary.unavailable++;
    }
  }
  return summary;
}
