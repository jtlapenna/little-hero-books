import { readN8NExecution } from './n8n-recovery-client';
import { supabase } from './supabase-client';
import { compareAndSetBookReview } from './book-review-invalidation';
import { describeW2B, planW2BResume, dispatchW2BResume } from './w2b-recovery';
import { resolveWorkflowAlertsByDedupeKeys, upsertWorkflowAlert } from './workflow-alerts';
import { claimTime, failureRecord, W2A_ORCHESTRATOR_ID } from './w2a-execution-failure';
import { recordW2AExecutionFailure } from './w2a-failure-recovery';
import { describeW3Failure, matchesStoppedW3Claim, reconcileStoppedW3Claim } from './w3-claim-recovery';

const stages = new Map([
  ['9E0oVs46bMoiyRIP', '0'], ['TDwc85g03FqPf9D6', '1.1'],
  [W2A_ORCHESTRATOR_ID, '2A'], ['KhMxEgo57Deo1QWu', '2B'],
  ['D4rQ0zJG8JlKhZqq', '3'], ['8ZqgZ7ksY0Fj8Acx', '4'], ['d7wi1rS0CxGVdRVb', '4.1'],
]);

type Row = Record<string, unknown>;
const ports = {
  dispatch: dispatchW2BResume,
  read: readN8NExecution, alert: upsertWorkflowAlert, update: compareAndSetBookReview,
  w2a: recordW2AExecutionFailure, reconcile: reconcileStoppedW3Claim,
  async order(id: number): Promise<Row | null> {
    const { data, error } = await supabase.from('orders').select('*').eq('id', id).maybeSingle();
    if (error) throw Error('Could not verify workflow claim');
    return data;
  },
};

function webhookBody(result: Row, name: string) {
  const runs = failureRecord(result.runData)?.[name];
  if (!Array.isArray(runs) || runs.length !== 1) return null;
  const main = failureRecord(failureRecord(runs[0])?.data)?.main;
  if (!Array.isArray(main) || !Array.isArray(main[0]) || main[0].length !== 1) return null;
  const json = failureRecord(failureRecord(main[0][0])?.json);
  return failureRecord(json?.body) ?? json;
}

// W1.5 supplies only a saved execution id. Re-read the authoritative run and
// bind it to the physical book, stage and claim before changing an order.
export async function observeWorkflowFailure(executionId: string, phase: 'report' | 'recover', io = ports, expected?: {id: unknown; updatedAt: unknown}) {
  const run = failureRecord(await io.read(executionId));
  const stage = stages.get(String(run?.workflowId));
  const start = claimTime(run?.startedAt), stop = claimTime(run?.stoppedAt);
  const result = failureRecord(failureRecord(run?.data)?.resultData);
  if (!stage || !run || run.id !== executionId || !result || !start || !stop || start > stop ||
    !['error', 'crashed', 'canceled'].includes(String(run.status)) || run.mode === 'manual' || run.mode === 'error') {
    throw Error('Unverified failure');
  }
  if (expected && stage !== '2B') return { action: 'stale' };
  const node = result.lastNodeExecuted;
  const location = typeof node === 'string' && /^[\w ():.\-]{1,90}$/.test(node) ? ' at ' + node : '';
  const summary = (stage === '2B' ? describeW2B(result).summary : stage === '3' ? describeW3Failure(result).summary : 'W' + stage + ' stopped' + location)
    + ' (execution ' + executionId + ').';
  const alert = async () => {
    await io.alert({ dedupeKey: 'n8n:failure:' + executionId, alertType: 'workflow_failure',
      stage, summary, severity: 'critical', details: { executionId, stage } });
    return { action: 'alerted' };
  };
  if (stage === '2A') {
    try {
      const saved = await io.w2a(executionId);
      return { action: saved.recorded ? 'recorded' : 'stale' };
    } catch { await alert(); throw Error('W2A failure needs inspection'); }
  }
  // Intake, router and print can cover several books or an accepted provider
  // request. Surface an alert without changing a claim or replaying a purchase.
  if (stage !== '3' && stage !== '2B') return alert();
  const body = webhookBody(result, stage === '3' ? 'Webhook Trigger (Book Assembly)1' : 'Webhook Trigger');
  const id = Number(body?.orderDbId);
  if (!body || !Number.isSafeInteger(id) || id < 1 || !body.orderId || !claimTime(body.claimedAt)) return alert();
  const row = await io.order(id);
  if (!row || row.id !== id || row.orderId !== body.orderId || row.execution_status !== 'processing' ||
      row.current_workflow !== stage || claimTime(row.started_at) !== claimTime(body.claimedAt)) return { action: 'stale' };
  if (expected && (row.id !== expected.id || row.updated_at !== expected.updatedAt)) return { action: 'stale' };
  if (row.print_submission_id || row.print_claim_token || row.gelato_order_id || row.lulu_job_id ||
      row.manifest_3_url || row.final_book_url || row.final_cover_url || claimTime(row.started_at)! > start) return alert();
  if (stage === '2B') {
    if (row.manifest_2b_url || (row.error_type && row.error_type !== 'w2b_stopped_pending')) return alert();
    if (row.error_type && !String(row.error_message).includes('(execution ' + executionId + ')')) return {action:'stale'};
    if (phase === 'recover') {
      if (!row.error_type) return {action:'stale'};
      const plan = await planW2BResume(row,run,body,result,io.read);
      if (plan.action === 'held') {
        if (!expected) await io.update(row,{error_message:summary+' '+plan.reason, updated_at:new Date().toISOString()});
        return plan;
      }
      if (!await io.update(row,plan.patch)) return {action:'stale'};
      const claimed = await io.dispatch(row,executionId,io.order).catch(() => false);
      if (!claimed) {
        await io.alert({dedupeKey:'n8n:failure:'+executionId, alertType:'workflow_failure', stage,
          severity:'critical', details:{executionId, stage},
          summary:summary+' Resume queued. Check W1.1 for a claim before running the router. Keep saved poses.'});
        return {action:'reconciled', claimed:false};
      }
      await resolveWorkflowAlertsByDedupeKeys(['n8n:failure:'+executionId]).catch(() => console.warn('W2B recovery alert resolution deferred'));
      return {action:'reconciled', claimed:true};
    }
    const check = describeW2B(result).poll && !row.retry_count && run.status === 'error';
    if (!row.error_type) {
      await alert();
      const message = check ? ' W1.5 will check the saved Bria request after six minutes.' :
        ' Automatic recovery is on hold. Inspect the failed step in Workflow details.';
      const saved = await io.update(row, { error_type:'w2b_stopped_pending', last_error_at:stop,
        error_message:summary + message, updated_at:new Date().toISOString() });
      if (!saved) return {action:'stale'};
    }
    return {action:check ? 'wait' : 'recorded'};
  }
  if (!matchesStoppedW3Claim(row, run) || (row.error_type && row.error_type !== 'w3_stopped_pending')) return alert();
  if (phase === 'recover') {
    if (await io.reconcile(row, undefined, { executionId, allowRetry: true })) return { action: 'reconciled' };
    return alert();
  }
  if (!row.error_type) {
    const saved = await io.update(row, { error_type: 'w3_stopped_pending', last_error_at: stop,
      error_message: summary + ' W1.5 is checking whether this run can be retried.', updated_at: new Date().toISOString() });
    if (!saved) throw Error('Claim changed while saving the failure');
  }
  return { action: 'wait' };
}
