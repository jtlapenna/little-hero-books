import { supabase } from '../supabase-client';
import { resumeKey, trustedTracking } from '../w2b-recovery';
import { claimTime } from '../w2a-execution-failure';
import { getLatestWorkflowJobAttemptForJob } from './repository';
import { createHash } from 'node:crypto';
import {
  appendWorkflowJobEvent,
  claimWorkflowJob,
  createWorkflowJobAttempt,
  enqueueWorkflowJob,
  getWorkflowJobById,
  getWorkflowJobByIdempotencyKey,
  incrementWorkflowJobAttemptCount,
  markWorkflowJobRunning,
} from './repository';
import { buildWorkflowJobIdempotencyKey, buildWorkflowJobLogicalKey } from './idempotency';
import type { WorkflowJobAttemptRecord, WorkflowJobRecord } from './types';

const W2B_POSE_JOB_TYPE = 'w2b-single-pose';
const W2B_STAGE = '2b';
const DEFAULT_W2B_LEASE_OWNER = 'api:internal/w2b/build-pose-input';
const DEFAULT_W2B_WORKER_KIND = 'n8n';

type JsonRecord = Record<string, unknown>;

export interface W2BPoseWorkflowFields {
  workflowJobId: number;
  workflowJobIdempotencyKey: string;
  workflowJobStatus: string;
  workflowAttemptId: number | null;
  workflowAttempt: number | null;
  workflowClaimed: boolean;
  resumePolling?: true;
  briaRequestId?: string;
  briaStatusUrl?: string;
}

export interface W2BPoseWorkItemLike {
  workflowJobStatus?: string | null;
  workflowAttemptId?: number | null;
  workflowAttempt?: number | null;
  workflowClaimed?: boolean;
  orderId: string;
  rootOrderId?: string | null;
  amazonOrderId?: string | null;
  bookId: string;
  characterHash: string;
  poseNumber: number;
  approvedKey?: string | null;
  replacedAt?: string | null;
  replacementCount?: number;
  manifest2aUrl?: string | null;
  manifest2bKey?: string | null;
  backendUrl?: string | null;
  callbackUrl?: string | null;
  force?: boolean;
  workflowJobId?: number | null;
  workflowJobIdempotencyKey?: string | null;
}

export interface AttachW2BPoseJobsInput {
  orderId: string;
  rootOrderId?: string | null;
  amazonOrderId?: string | null;
  bookId: string;
  workItems: W2BPoseWorkItemLike[];
}

export interface ClaimW2BPoseJobOptions {
  leaseOwner?: string;
  workerKind?: string;
  leaseMs?: number;
  canResumePolling?: boolean;
}

export interface W2BPoseJobRepository {
  enqueueWorkflowJob: typeof enqueueWorkflowJob;
  getWorkflowJobById: typeof getWorkflowJobById;
  getWorkflowJobByIdempotencyKey: typeof getWorkflowJobByIdempotencyKey;
  claimWorkflowJob: typeof claimWorkflowJob;
  incrementWorkflowJobAttemptCount: typeof incrementWorkflowJobAttemptCount;
  createWorkflowJobAttempt: typeof createWorkflowJobAttempt;
  markWorkflowJobRunning: typeof markWorkflowJobRunning;
  appendWorkflowJobEvent: typeof appendWorkflowJobEvent;
}

const defaultRepository: W2BPoseJobRepository = {
  enqueueWorkflowJob,
  getWorkflowJobById,
  getWorkflowJobByIdempotencyKey,
  claimWorkflowJob,
  incrementWorkflowJobAttemptCount,
  createWorkflowJobAttempt,
  markWorkflowJobRunning,
  appendWorkflowJobEvent,
};

function toTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.floor(value);
  }
  if (typeof value !== 'string') {
    return null;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function toJsonRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

export function buildW2BPoseLogicalKey(poseNumber: number, source?: W2BPoseWorkItemLike): string {
  const poseKey = `pose-${String(Math.max(0, Math.floor(poseNumber))).padStart(2, '0')}`;
  const replacedAt = toTrimmedString(source?.replacedAt);
  const replacementCount = toInteger(source?.replacementCount) ?? 0;
  // Keep original/legacy jobs stable; each accepted revision gets a distinct,
  // retry-stable Bria job instead of colliding with its completed predecessor.
  if (!source || (!replacedAt && replacementCount <= 0)) return buildWorkflowJobLogicalKey(poseKey);
  const revision = createHash('sha256').update(JSON.stringify([
    source.characterHash, toTrimmedString(source.approvedKey), replacedAt, replacementCount,
  ])).digest('hex').slice(0, 20);
  return buildWorkflowJobLogicalKey(poseKey, `revision-${revision}`);
}

export function buildW2BPoseJobIdentity(input: W2BPoseWorkItemLike) {
  return {
    jobType: W2B_POSE_JOB_TYPE,
    stage: W2B_STAGE,
    orderId: input.orderId,
    rootOrderId: toTrimmedString(input.rootOrderId) ?? toTrimmedString(input.amazonOrderId),
    amazonOrderId: toTrimmedString(input.amazonOrderId) ?? toTrimmedString(input.rootOrderId),
    bookId: input.bookId,
    logicalKey: buildW2BPoseLogicalKey(input.poseNumber, input),
  };
}

function buildQueuedSnapshot(input: W2BPoseWorkItemLike): JsonRecord {
  return {
    orderId: input.orderId,
    rootOrderId: toTrimmedString(input.rootOrderId) ?? null,
    amazonOrderId: toTrimmedString(input.amazonOrderId) ?? null,
    bookId: input.bookId,
    characterHash: input.characterHash,
    poseNumber: input.poseNumber,
    approvedKey: toTrimmedString(input.approvedKey) ?? null,
    replacedAt: toTrimmedString(input.replacedAt) ?? null,
    replacementCount: toInteger(input.replacementCount) ?? 0,
    manifest2aUrl: toTrimmedString(input.manifest2aUrl) ?? null,
    manifest2bKey: toTrimmedString(input.manifest2bKey) ?? null,
    backendUrl: toTrimmedString(input.backendUrl) ?? null,
    callbackUrl: toTrimmedString(input.callbackUrl) ?? null,
    force: input.force === true,
  };
}

function buildWorkflowFields(
  job: WorkflowJobRecord,
  attempt: WorkflowJobAttemptRecord | null,
  workflowClaimed: boolean,
): W2BPoseWorkflowFields {
  return {
    workflowJobId: job.id,
    workflowJobIdempotencyKey: job.idempotency_key,
    workflowJobStatus: job.status,
    workflowAttemptId: attempt?.id ?? null,
    workflowAttempt: attempt?.attempt ?? null,
    workflowClaimed,
  };
}

export async function attachWorkflowJobsToW2BWorkItems(
  input: AttachW2BPoseJobsInput,
  repository: W2BPoseJobRepository = defaultRepository,
): Promise<W2BPoseWorkItemLike[]> {
  const attached: W2BPoseWorkItemLike[] = [];

  for (const workItem of input.workItems) {
    const identity = buildW2BPoseJobIdentity({
      ...workItem,
      rootOrderId: workItem.rootOrderId ?? input.rootOrderId ?? null,
      amazonOrderId: workItem.amazonOrderId ?? input.amazonOrderId ?? null,
    });
    const idempotencyKey =
      toTrimmedString(workItem.workflowJobIdempotencyKey) ?? buildWorkflowJobIdempotencyKey(identity);

    const job =
      (await repository.enqueueWorkflowJob({
        ...identity,
        idempotencyKey,
        externalProvider: 'bria',
        inputSnapshot: buildQueuedSnapshot({
          ...workItem,
          rootOrderId: workItem.rootOrderId ?? input.rootOrderId ?? null,
          amazonOrderId: workItem.amazonOrderId ?? input.amazonOrderId ?? null,
        }),
        normalizedInputSnapshot: buildQueuedSnapshot({
          ...workItem,
          rootOrderId: workItem.rootOrderId ?? input.rootOrderId ?? null,
          amazonOrderId: workItem.amazonOrderId ?? input.amazonOrderId ?? null,
        }),
      })) ??
      (await repository.getWorkflowJobByIdempotencyKey(idempotencyKey));

    if (!job) {
      throw new Error(`Unable to enqueue W2B pose workflow job for ${identity.orderId}:${identity.logicalKey}`);
    }

    await repository.appendWorkflowJobEvent({
      jobId: job.id,
      eventType: 'queued',
      payload: {
        stage: W2B_STAGE,
        orderId: identity.orderId,
        poseNumber: workItem.poseNumber,
      },
    });

    attached.push({
      ...workItem,
      rootOrderId: workItem.rootOrderId ?? input.rootOrderId ?? null,
      amazonOrderId: workItem.amazonOrderId ?? input.amazonOrderId ?? null,
      workflowJobId: job.id,
      workflowJobIdempotencyKey: job.idempotency_key,
      workflowJobStatus: job.status,
      workflowAttemptId: null,
      workflowAttempt: null,
      workflowClaimed: false,
    });
  }

  return attached;
}

function assertPoseJobIdentity(job: WorkflowJobRecord, input: W2BPoseWorkItemLike): void {
  const identity = buildW2BPoseJobIdentity(input);
  if (job.order_id !== identity.orderId || job.book_id !== identity.bookId || job.stage !== identity.stage || job.job_type !== identity.jobType || job.logical_key !== identity.logicalKey || input.workflowJobIdempotencyKey && input.workflowJobIdempotencyKey !== job.idempotency_key) throw Error('W2B job identity differs from the canonical pose');
}

async function resolveJobForW2BPose(
  input: W2BPoseWorkItemLike,
  repository: W2BPoseJobRepository,
): Promise<WorkflowJobRecord> {
  const explicitId = typeof input.workflowJobId === 'number' ? input.workflowJobId : null;
  if (explicitId) {
    const byId = await repository.getWorkflowJobById(explicitId);
    if (!byId) throw Error('Explicit W2B pose job does not exist');
    assertPoseJobIdentity(byId, input); return byId;
  }

  const identity = buildW2BPoseJobIdentity(input);
  const idempotencyKey =
    toTrimmedString(input.workflowJobIdempotencyKey) ?? buildWorkflowJobIdempotencyKey(identity);
  const existing = await repository.getWorkflowJobByIdempotencyKey(idempotencyKey);
  if (existing) {
    assertPoseJobIdentity(existing, input); return existing;
  }

  const created = await repository.enqueueWorkflowJob({
    ...identity,
    idempotencyKey,
    externalProvider: 'bria',
    inputSnapshot: buildQueuedSnapshot(input),
    normalizedInputSnapshot: buildQueuedSnapshot(input),
  });

  if (!created) {
    throw new Error(`Unable to create W2B pose workflow job for ${input.orderId}:${input.poseNumber}`);
  }

  await repository.appendWorkflowJobEvent({
    jobId: created.id,
    eventType: 'queued',
    payload: {
      stage: W2B_STAGE,
      orderId: input.orderId,
      poseNumber: input.poseNumber,
      source: 'build-pose-input-fallback',
    },
  });

  return created;
}

// Never create a new provider attempt for a submitted or ambiguous job.
async function resumeBriaPoll(job: WorkflowJobRecord, input: W2BPoseWorkItemLike): Promise<W2BPoseWorkflowFields> {
  const attempt = await getLatestWorkflowJobAttemptForJob(job.id);
  const snap = job.normalized_input_snapshot;
  const {data:order,error} = await supabase.from('orders').select('product_info,character_hash,print_book_id')
    .eq('orderId',input.orderId).eq('execution_status','processing').eq('current_workflow','2B')
    .is('error_type',null).is('manifest_2b_url',null).is('print_submission_id',null).maybeSingle();
  const marker = order?.product_info?.[resumeKey];
  if (error || !attempt || !trustedTracking(job,attempt) || job.attempt_count !== 1 ||
      job.lease_owner === 'w2b:resume' || !job.lease_expires_at ||
      !(Date.parse(claimTime(job.lease_expires_at) ?? '') <= Date.now()) ||
      marker?.jobId !== job.id || marker.attemptId !== attempt.id || marker.poseNumber !== input.poseNumber ||
      order?.character_hash !== input.characterHash || order?.print_book_id !== input.bookId ||
      snap.characterHash !== input.characterHash || snap.approvedKey !== input.approvedKey ||
      snap.poseNumber !== input.poseNumber || input.force) throw Error('W2B has no verified polling continuation');
  const {data,error:conflict} = await supabase.from('workflow_jobs').update({
    lease_owner:'w2b:resume', lease_expires_at:new Date(Date.now()+300000).toISOString(), status:'polling',
  }).eq('id',job.id).eq('updated_at',job.updated_at).eq('status',job.status)
    .eq('attempt_count',job.attempt_count).eq('external_request_id',job.external_request_id!)
    .eq('lease_expires_at',job.lease_expires_at).select('id').maybeSingle();
  if (conflict || !data) throw Error('W2B polling continuation already claimed or changed');
  return {...buildWorkflowFields(job,attempt,true), workflowJobStatus:'polling', resumePolling:true,
    briaRequestId:job.external_request_id!, briaStatusUrl:job.external_status_url!};
}

export async function claimAndStartW2BPoseJob(
  input: W2BPoseWorkItemLike,
  options: ClaimW2BPoseJobOptions = {},
  repository: W2BPoseJobRepository = defaultRepository,
): Promise<W2BPoseWorkflowFields> {
  const job = await resolveJobForW2BPose(input, repository);
  if (job.external_request_id || job.external_status_url || job.attempt_count > 0 || job.status !== 'queued') {
    if (options.canResumePolling && ['running','polling'].includes(job.status)) return resumeBriaPoll(job,input);
    throw Error('Existing W2B pose held. Refusing a duplicate Bria submission.');
  }
  const leaseOwner = options.leaseOwner ?? DEFAULT_W2B_LEASE_OWNER;
  const workerKind = options.workerKind ?? DEFAULT_W2B_WORKER_KIND;

  const claimedJob = await repository.claimWorkflowJob(job.id, {
    leaseOwner, reserveAttemptCount: true,
    normalizedInputSnapshot: buildQueuedSnapshot(input),
    leaseMs: options.leaseMs,
  });

  if (!claimedJob) {
    await repository.appendWorkflowJobEvent({
      jobId: job.id,
      eventType: 'claim-conflict',
      payload: {
        leaseOwner,
        orderId: input.orderId,
        poseNumber: input.poseNumber,
      },
    });

    const current = (await repository.getWorkflowJobById(job.id)) ?? job;
    return buildWorkflowFields(current, null, false);
  }

  await repository.appendWorkflowJobEvent({
    jobId: claimedJob.id,
    eventType: 'claimed',
    payload: {
      leaseOwner,
      workerKind,
      poseNumber: input.poseNumber,
    },
  });

  const attemptNumber = claimedJob.attempt_count;
  const attempt = await repository.createWorkflowJobAttempt({
    jobId: claimedJob.id,
    attempt: attemptNumber,
    status: 'running',
    workerKind,
    leaseOwner,
    startedAt: new Date().toISOString(),
  });

  if (!attempt) throw Error('A persisted workflow attempt is required before provider work');
  const running = await repository.markWorkflowJobRunning(claimedJob.id, {
    externalProvider: 'bria', expectedAttemptCount: attemptNumber,
  });
  if (!running) throw Error('Workflow attempt ownership changed before provider work');

  await repository.appendWorkflowJobEvent({
    jobId: claimedJob.id,
    attemptId: attempt?.id ?? null,
    eventType: 'started',
    payload: {
      leaseOwner,
      workerKind,
      poseNumber: input.poseNumber,
    },
  });

  return buildWorkflowFields(running ?? claimedJob, attempt, true);
}
