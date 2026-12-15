import { isCancelledOrder } from './order-cancellation';
import { n8nRecoveryBaseUrl } from './n8n-recovery-client';
import { supabase } from './supabase-client';
import { claimTime, failureRecord as record } from './w2a-execution-failure';
import { getCronExcludedOrderReason } from './cron-order-guards';
import { downloadManifest } from './r2-service';
import { headObject, R2_PUBLIC_BUCKET } from './r2-client';
import { buildOrderPrefix, buildBgRemovedPoseAssetKey, extractManifestKey } from './order-paths';
import { getLatestWorkflowJobAttemptForJob } from './workflow-jobs/repository';
import type { WorkflowJobRecord, WorkflowJobAttemptRecord } from './workflow-jobs/types';

type Row = Record<string, unknown>;
type Job = WorkflowJobRecord;
const worker = '4fxha79xAEaYEBYb';
const pending = 'w2b_stopped_pending';
const time = (v: unknown) => Date.parse(claimTime(v) ?? '');
export const resumeKey = '_w2b_poll_resume';

export function trustedTracking(job: Job, attempt: WorkflowJobAttemptRecord | null) {
  return job.external_provider === 'bria' && /^[A-Za-z0-9_-]{1,160}$/.test(job.external_request_id ?? '') &&
    job.external_status_url === 'https://engine.prod.bria-api.com/v2/status/' + job.external_request_id &&
    attempt?.job_id === job.id && attempt.attempt === job.attempt_count && !attempt.ended_at &&
    attempt.provider_request_id === job.external_request_id && attempt.provider_status_url === job.external_status_url &&
    ['running','polling'].includes(attempt.status) && ['running','polling'].includes(job.status);
}

function outputs(result: Row, name: string) {
  const runs = record(result.runData)?.[name];
  if (!Array.isArray(runs) || runs.length !== 1) return [];
  const main = record(record(runs[0])?.data)?.main;
  if (!Array.isArray(main) || !Array.isArray(main[0])) return [];
  return main[0].map(item => record(record(item)?.json) ?? {});
}

// Do not put raw n8n error bodies, provider URLs or personalization in operator messages.
export function describeW2B(result: Row) {
  const error = record(result.error);
  const child = record(error?.errorResponse) ?? error;
  const node = record(child?.node)?.name;
  const childId = child?.executionId ?? error?.executionId;
  const knownWorker = (child?.workflowId ?? error?.workflowId) === worker && /^\d{1,30}$/.test(String(childId));
  const poll = knownWorker && ['Log Workflow Job Poll','Bria Poll','Decide Poll','Log Workflow Job Submit'].includes(String(node));
  const lost = node === 'Log Workflow Job Poll' && Array.isArray(child?.messages) &&
    child.messages.some(m => typeof m === 'string' && m.includes('Workflow job not found'));
  const reason = lost ? 'The status check lost its job ID while recording the Bria result' :
    node === 'Bria Poll' ? 'Bria status lookup failed' :
    node === 'Decide Poll' ? 'The Bria status response could not be validated' :
    node === 'Log Workflow Job Submit' ? 'The Bria submission receipt could not be saved' :
    node === 'Log Workflow Job Poll' ? 'The Bria status could not be saved' :
    node === 'Bria Submit' ? 'Bria submission could not be confirmed' :
    node === 'Normalize Input' ? 'The pose input or job claim could not be verified' :
    node === 'Download BG Removed (Binary)' ? 'The completed Bria image could not be downloaded' :
    'Background removal stopped before publication';
  const work = outputs(result, 'Build Worklist');
  const runs = record(result.runData)?.['Execute Workflow: s2B-sw'];
  const index = Array.isArray(runs) && runs.at(-1)?.executionStatus === 'error' ? runs.length - 1 : -1;
  const pose = work[index]?.poseNumber;
  const label = Number.isSafeInteger(pose) ? 'Pose ' + pose + ' · ' : '';
  return { work, index, childId: String(childId), node, poll: poll && index >= 0 && !!work[index],
    summary: label + reason + (knownWorker ? ' (worker ' + childId + ')' : '') };
}

const dependencies = {
  async jobs(orderId: string) {
    const {data,error} = await supabase.from('workflow_jobs').select('*').eq('stage','2b').eq('order_id',orderId);
    if (error || !data) throw Error('Cannot read pose jobs');
    return data as Job[];
  },
  latest: getLatestWorkflowJobAttemptForJob,
  manifest: downloadManifest,
  exists: async (key: string) => (await headObject(R2_PUBLIC_BUCKET,key)).ok,
  now: Date.now,
};

function held(reason: string) { return { action: 'held' as const, reason }; }
export async function planW2BResume(row: Row, parent: Row, body: Row, result: Row,
    read: (id: string) => Promise<unknown>, io = dependencies) {
  const {work,index,childId,node,poll} = describeW2B(result);
  const info = record(row.product_info), review = record(row.review_stages);
  if (!poll || parent.status !== 'error' || row.error_type !== pending ||
      !String(row.error_message).includes('(execution ' + parent.id + ')') ||
      row.current_workflow !== '2B' || row.execution_status !== 'processing' || row.next_workflow !== '2B' ||
      row.manifest_2b_url || row.has_flags !== false || row.requires_human_review ||
      row.customer_approval_status !== 'not_requested' || record(review?.preBria)?.status !== 'approved' ||
      record(review?.postBria)?.status !== 'pending' || !info || isCancelledOrder(row) || getCronExcludedOrderReason(row) ||
      body.bookId !== row.print_book_id || !body.characterHash || body.characterHash !== row.character_hash ||
      body.print_config_version !== row.print_config_version || body.print_format_id !== row.print_format_id ||
      body.force || body.workflow !== '2B') return held('Check the stopped step, approvals and book version in Workflow details.');
  if (info[resumeKey] || (row.retry_count ?? 0) !== 0) return held('Automatic retry limit reached. Inspect the saved attempt before further work.');
  if (!(io.now() - time(parent.stoppedAt) >= 300000)) return held('Wait five minutes for the previous worker to release its lease.');
  const child = record(await read(childId)), data = record(child?.data), execution = record(data?.resultData);
  const owner = record(data?.parentExecution);
  if (!child || child.id !== childId || child.workflowId !== worker || child.mode !== 'integrated' ||
      owner?.executionId !== parent.id || owner?.workflowId !== parent.workflowId || child.status !== 'error' ||
      !(time(child.startedAt) >= time(parent.startedAt) && time(child.stoppedAt) <= time(parent.stoppedAt)) ||
      !execution || execution.lastNodeExecuted !== node) return held('Cannot verify the stopped pose worker. Check its execution.');
  const normalized = outputs(execution,'Normalize Input');
  const ctx = normalized[0], item = work[index];
  if (normalized.length !== 1 || !ctx.workflowClaimed || ctx.orderId !== row.orderId ||
      ctx.characterHash !== row.character_hash || ctx.bookId !== row.print_book_id ||
      ctx.workflowJobId !== item.workflowJobId || ctx.poseNumber !== item.poseNumber ||
      ctx.approvedKey !== item.approvedKey || ctx.testMode) return held('The pose worker does not match this book.');
  const id = String(row.orderId), book = String(row.print_book_id), hash = String(row.character_hash);
  const jobs = await io.jobs(id);
  const target = jobs.find(j => j.id === ctx.workflowJobId);
  if (!target || target.attempt_count !== 1 || !(time(target.lease_expires_at) <= io.now()) ||
      target.idempotency_key !== ctx.workflowJobIdempotencyKey || target.last_error) {
    return held('The pose job changed or is still leased. Check it again after the lease expires.');
  }
  const attempt = await io.latest(target.id);
  if (!attempt || attempt.id !== ctx.workflowAttemptId || !trustedTracking(target,attempt)) {
    return held('The original Bria request cannot be verified. Check the provider receipt before retrying.');
  }
  const prefix = buildOrderPrefix(id,book) + '/manifests/';
  if (extractManifestKey(String(row.manifest_2a_url)) !== prefix+'2a-manifest.json') return held('The approved pose manifest changed.');
  const source = record(await io.manifest(prefix+'2a-manifest.json'));
  const partial = index ? record(await io.manifest(prefix+'2b-manifest.json')) : null;
  const matches = (m: Row | null) => m && m.orderId === id && m.bookId === book && m.characterHash === hash && Array.isArray(m.entries);
  if (!matches(source) || (index && !matches(partial))) return held('Check the order and character in the saved manifests.');
  const approved = (source!.entries as Row[]).filter(e=>e.approved === true && e.status === 'approved');
  const entries = (partial?.entries ?? []) as Row[];
  if (jobs.length !== work.length || work.length !== approved.length ||
      new Set(work.map(i=>i.workflowJobId)).size !== work.length || new Set(approved.map(e=>e.poseNumber)).size !== work.length ||
      (index && (entries.length !== work.length || new Set(entries.map(e=>e.poseNumber)).size !== work.length))) {
    return held('The set of approved poses or jobs changed. Review the affected poses.');
  }
  const saved: string[] = [];
  for (const [i, planned] of work.entries()) {
    const pose = Number(planned.poseNumber), job = jobs.find(j=>j.id === planned.workflowJobId);
    const from = approved[i], output = entries.find(e=>e.poseNumber===pose);
    if (!job || job.order_id !== id || job.job_type !== 'w2b-single-pose' || job.book_id !== book ||
        job.idempotency_key !== planned.workflowJobIdempotencyKey || planned.force ||
        !Number.isSafeInteger(pose) || from.poseNumber !== pose || !from.approvedKey || (index && !output) ||
        [planned,job.normalized_input_snapshot].some(s=>s.orderId !== id || s.bookId !== book ||
          s.characterHash !== hash || s.poseNumber !== pose || s.approvedKey !== from.approvedKey ||
          (s.replacedAt ?? null) !== (from.replacedAt ?? null) || (s.replacementCount ?? 0) !== (from.replacementCount ?? 0))) {
      return held('An approved pose has changed. Review the source images.');
    }
    if (i < index) {
      const key = buildBgRemovedPoseAssetKey(hash,pose,book);
      if (job.status !== 'succeeded' || job.result_snapshot?.bgRemovedKey !== key ||
          output?.bgRemovedKey !== key || output.briaStatus !== 'completed' ||
          output.sourceApprovedKey !== from.approvedKey || (output.sourceReplacedAt ?? null) !== (from.replacedAt ?? null) ||
          (output.sourceReplacementCount ?? 0) !== (from.replacementCount ?? 0)) {
        return held('A completed pose does not match the saved result. Inspect the background images.');
      }
      saved.push(key);
    } else if (output?.bgRemovedKey || output?.briaStatus ||
        (i > index && (job.status !== 'queued' || job.attempt_count || job.external_request_id || job.external_status_url))) {
      return held('Another pose has already started. Inspect the active jobs.');
    }
  }
  if (!(await Promise.all(saved.map(io.exists))).every(Boolean)) return held('A saved background image is missing. Inspect storage.');
  const now = new Date(io.now()).toISOString();
  return { action:'resume' as const, patch:{
    execution_status:'ready_for_processing', status:'queued_for_processing', next_workflow:'2B',
    current_workflow:null, started_at:null, queued_at:now, retry_count:1, error_type:null,
    error_message:null, next_retry_at:null, updated_at:now,
    product_info:{...info,[resumeKey]:{ executionId:parent.id, jobId:target.id, attemptId:attempt.id,
      poseNumber:ctx.poseNumber, preserved:saved.length, queuedAt:now }},
  }};
}

// The scheduled router is operator-run and also does intake, reminders and print
// work. Route only this verified continuation through the normal W1.1 claim.
const dispatchPorts = {
  async processing() {
    const {data,error} = await supabase.from('queue_status').select('processing_count').single();
    if (error) throw Error('Capacity unavailable');
    return data?.processing_count;
  },
  async send(order: Row) {
    const target = n8nRecoveryBaseUrl() + '/webhook/w1-1-router-sibtest';
    const configured = process.env.N8N_ROUTER_WEBHOOK_URL?.trim().replace(/\/+$/, '');
    if (configured && configured !== target) throw Error('Router configuration changed');
    const response = await fetch(target, {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({orders:[order]}), redirect:'error', signal:AbortSignal.timeout(10000)});
    await response.body?.cancel();
    if (!response.ok) throw Error('Router did not confirm receipt');
  },
};

export async function dispatchW2BResume(before: Row, executionId: string,
    read: (id:number)=>Promise<Row|null>, io = dispatchPorts): Promise<boolean> {
  const id = Number(before.id);
  if (!Number.isSafeInteger(id) || id < 1 || !before.orderId || !before.character_hash) return false;
  const count = await io.processing();
  if (!Number.isSafeInteger(count) || count < 0 || count >= 5) return false;
  const queued = await read(id);
  const marker = (row: Row) => record(record(row.product_info)?.[resumeKey]);
  const fields = ['id','orderId','root_order_id','amazon_order_id','character_hash','next_workflow',
    'one_manifest_url','print_book_id','print_format_id','print_config_version'];
  if (!queued || fields.some(k=>queued[k] !== before[k]) || marker(queued)?.executionId !== executionId ||
      queued.execution_status !== 'ready_for_processing' || queued.next_workflow !== '2B' ||
      queued.current_workflow || queued.started_at || queued.retry_count !== 1 || queued.error_type ||
      queued.manifest_2b_url || queued.manifest_3_url || queued.print_submission_id || queued.print_claim_token ||
      queued.lulu_job_id || queued.gelato_order_id || queued.has_flags !== false || queued.requires_human_review ||
      record(record(queued.review_stages)?.preBria)?.status !== 'approved' ||
      record(record(queued.review_stages)?.postBria)?.status !== 'pending' ||
      isCancelledOrder(queued) || getCronExcludedOrderReason(queued)) return false;
  // Never replay a timeout. A webhook receipt alone does not prove the claim.
  await io.send(Object.fromEntries(fields.map(k=>[k,queued[k]])));
  const claimed = await read(id);
  return !!claimed && claimed.id === id && claimed.orderId === before.orderId &&
    marker(claimed)?.executionId === executionId && claimed.execution_status === 'processing' &&
    claimed.current_workflow === '2B' && !claimed.error_type && time(claimed.started_at) > time(before.started_at);
}
