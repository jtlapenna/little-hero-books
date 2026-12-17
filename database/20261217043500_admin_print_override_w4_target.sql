-- Record an explicit human decision and queue the reviewed book in one transaction.
-- No customer action, provider submission or payment occurs here.
begin;
create or replace function public.queue_admin_print_override(
  p_row_id integer, p_book_id text, p_version timestamp without time zone, p_actor text
) returns boolean
language plpgsql security invoker set search_path = ''
as $$
declare
  book public.orders%rowtype;
  decided_at timestamp := clock_timestamp() at time zone 'UTC';
begin
  if nullif(btrim(p_actor), '') is null or p_actor = 'backend-automation' or length(p_actor) > 100 then
    return false;
  end if;
  select * into book from public.orders o
    where o.id=p_row_id and o."orderId"=p_book_id and o.updated_at=p_version
      and o.customer_approval_status='pending' and o.customer_approval_required
      and o.customer_approval_requested_at is not null and o.customer_approval_approved_at is null
      and o.human_approved and o.review_stages#>>'{postPdf,status}'='approved'
      and o.has_flags is not true and nullif(o.manifest_3_url,'') is not null
      and o.execution_status='done' and o.workflow_step='customer_approval'
      and o.current_workflow is null and o.started_at is null -- An idle proof may already point to W4. Only the execution status queues work.
      and (o.next_workflow is null or o.next_workflow='4')
      and o.print_submission_id is null and o.print_claim_token is null
      and o.gelato_order_id is null and o.gelato_status is null
      and o.lulu_status is null and o.lulu_job_id is null and o.shipped_at is null
      and o.status='pending_customer_approval'
      and o.product_info->>'_amazon_cancelled_at' is null
      and o.product_info->>'_admin_workflow_test' is null
      and (o.product_info->>'_overnight_test') is distinct from 'true'
      and (o.book_specs->>'testMode') is distinct from 'true'
      and coalesce(o.root_order_id,o."orderId")=p_book_id
    for update;
  if not found then return false; end if;
  if exists(select 1 from public.orders s where s.id<>book.id and
      (s.root_order_id=p_book_id or s.amazon_order_id=p_book_id or s."orderId"=p_book_id)) then
    return false;
  end if;
  -- Only a sent proof for this exact book can be treated as unanswered.
  if not exists (
    select 1 from public.notification_logs n join public.preview_tokens t on t.id=n.preview_token_id
    where n.order_id=p_book_id and t.order_id=p_book_id and t.order_row_id=p_row_id
      and n.status='sent' and t.used_at is null
      and ((book.platform='amazon' and n.notification_type='amazon_message' and n.recipient='amazon:'||book.amazon_order_id)
        or (book.platform='d2c' and n.notification_type='email' and n.recipient=btrim(book.customer_email)))
      and t.id=(select latest.id from public.preview_tokens latest where latest.order_row_id=p_row_id
                and latest.order_id=p_book_id order by latest.created_at desc limit 1)
  ) then return false; end if;
  -- W4 already supports a waived approval requirement. Invalidation restores the requirement.
  update public.orders set customer_approval_status='admin_override',customer_approval_required=false,
      next_workflow='4',execution_status='ready_for_processing',status='queued_for_processing',
      queued_at=decided_at,updated_at=decided_at,error_type=null,error_message=null
    where id=book.id;
  if not found then return false; end if;
  insert into public.audit_logs(order_id,action,workflow_step,performed_by,system_component,created_at,details)
    values(book.id,'admin_print_override','customer_approval',p_actor,'admin_print',decided_at,
      jsonb_build_object('reason','no_customer_response','previousStatus',book.customer_approval_status,
        'requestedAt',book.customer_approval_requested_at,'decisionAt',decided_at));
  return true;
end $$;
revoke all on function public.queue_admin_print_override(integer,text,timestamp,text) from public, anon, authenticated;
grant execute on function public.queue_admin_print_override(integer,text,timestamp,text) to service_role;
commit;
