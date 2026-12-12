import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { verifyBearerAuth } from '@/lib/auth';
import { normalizeW3PoseTask } from '@/lib/books/w3-assembly-input';
import { normalizePoseScaleAsset } from '@/lib/pose-scale-normalization';
import { supabase } from '@/lib/supabase-client';
import { claimTime } from '@/lib/w2a-execution-failure';
import { getLatestWorkflowJobAttemptForJob, getWorkflowJobById } from '@/lib/workflow-jobs';

export const dynamic = 'force-dynamic';

const inputSchema = z.object({
  jobId: z.number().int().positive(),
  attemptId: z.number().int().positive(),
  index: z.number().int().nonnegative(),
});
const taskSchema = z.object({
  imageKey: z.string().min(1),
  poseNumber: z.number().int().nonnegative(),
  bookId: z.string().min(1),
  referenceKey: z.string().optional(),
  characterHash: z.string().nullable().optional(),
  mode: z.literal('strict'),
});

class PoseOwnershipConflict extends Error {}

async function readActivePose(jobId: number, attemptId: number, index: number) {
  const job = await getWorkflowJobById(jobId);
  const input = job?.normalized_input_snapshot;
  const tasks = input?.poseScaleTasks;
  const task = taskSchema.safeParse(Array.isArray(tasks) ? tasks[index] : undefined);
  if (job?.job_type !== 'w3-book-assembly' || job.stage !== '3' || job.status !== 'running' || !task.success) {
    throw new PoseOwnershipConflict('W3 pose task is unavailable');
  }
  const attempt = await getLatestWorkflowJobAttemptForJob(jobId);
  if (attempt?.id !== attemptId || attempt.attempt !== job.attempt_count || attempt.status !== 'running' || attempt.ended_at) {
    throw new PoseOwnershipConflict('W3 attempt is no longer active');
  }
  if (input?.claimedAt) {
    const start = claimTime(input.claimedAt);
    const { data, error } = await supabase.from('orders').select('started_at')
      .eq('id', input.orderDbId).eq('orderId', job.order_id)
      .eq('execution_status', 'processing').eq('current_workflow', '3').maybeSingle();
    if (error) throw error;
    if (!start || !data || claimTime(data.started_at) !== start) {
      throw new PoseOwnershipConflict('W3 order claim is no longer active');
    }
  }
  return task.data;
}

export async function POST(request: NextRequest) {
  if (!verifyBearerAuth(request).ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const parsed = inputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid W3 pose task' }, { status: 400 });

  const { jobId, attemptId, index } = parsed.data;
  try {
    const task = await readActivePose(jobId, attemptId, index);
    const assertActive = async () => {
      request.signal.throwIfAborted();
      await readActivePose(jobId, attemptId, index);
      request.signal.throwIfAborted();
    };
    request.signal.throwIfAborted();
    await normalizeW3PoseTask(task, input => normalizePoseScaleAsset(input, assertActive));
    await assertActive();
    return NextResponse.json({ success: true, index });
  } catch (error) {
    if (error instanceof PoseOwnershipConflict) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error('[W3 normalize pose]', { jobId, attemptId, index, error });
    return NextResponse.json({ error: 'W3 pose normalization failed' }, { status: 500 });
  }
}
