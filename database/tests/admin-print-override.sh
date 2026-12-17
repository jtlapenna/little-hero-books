#!/usr/bin/env bash
# Exercise only an isolated cluster on a private socket. No application credentials.
set -euo pipefail
cd "$(dirname "$0")"
dir=$(mktemp -d /tmp/lhl-override.XXXXXXXX)
trap 'pg_ctl -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
initdb -D "$dir/data" -A trust --no-locale -E UTF8 >/dev/null
pg_ctl -D "$dir/data" -o "-k $dir -c listen_addresses='' -p 55483" -l "$dir/log" start
psql -X -h "$dir" -p 55483 -d postgres -U "$(id -un)" -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE TABLE orders(id integer PRIMARY KEY, "orderId" text, amazon_order_id text, root_order_id text,
  platform text default 'amazon', customer_email text, updated_at timestamp default '2026-12-13',
  customer_approval_status text default 'pending', customer_approval_required boolean default true,
  customer_approval_requested_at timestamp default '2026-12-12', customer_approval_approved_at timestamp,
  human_approved boolean default true, review_stages jsonb default '{"postPdf":{"status":"approved"}}',
  has_flags boolean default false, manifest_3_url text default 'proof', execution_status text default 'done',
  workflow_step text default 'customer_approval', current_workflow text, started_at timestamp, next_workflow text,
  print_submission_id uuid, print_claim_token uuid, gelato_order_id text, gelato_status text,
  lulu_status text, lulu_job_id text, shipped_at timestamp, status text default 'pending_customer_approval',
  product_info jsonb, book_specs jsonb, queued_at timestamp, error_type text, error_message text);
CREATE TABLE audit_logs(order_id integer,action text,workflow_step text,performed_by text,system_component text,created_at timestamp,details jsonb);
CREATE TABLE preview_tokens(id integer,order_id text,order_row_id integer,created_at timestamp default now(),used_at timestamp);
CREATE TABLE notification_logs(order_id text,preview_token_id integer,status text,notification_type text,recipient text);
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO service_role;
\i ../20261215221600_admin_print_override.sql
\i ../20261217043500_admin_print_override_w4_target.sql
SET ROLE service_role;
INSERT INTO orders(id,"orderId",amazon_order_id) VALUES (1,'A','A');
DO $$ DECLARE v timestamp := '2026-12-13'; BEGIN
  ASSERT NOT has_function_privilege('authenticated','public.queue_admin_print_override(integer,text,timestamp,text)','EXECUTE');
  ASSERT NOT has_function_privilege('anon','public.queue_admin_print_override(integer,text,timestamp,text)','EXECUTE');
  ASSERT NOT queue_admin_print_override(1,'A',v,'admin');
  INSERT INTO preview_tokens(id,order_id,order_row_id) VALUES (1,'A',1);
  INSERT INTO notification_logs VALUES ('A',1,'sent','amazon_message','amazon:A');
  ASSERT NOT queue_admin_print_override(1,'A',v,'backend-automation');
  ASSERT NOT queue_admin_print_override(1,'A',v-interval '1 second','admin');
  UPDATE orders SET customer_approval_status='revision_requested';
  ASSERT NOT queue_admin_print_override(1,'A',v,'admin');
  UPDATE orders SET customer_approval_status='approved',customer_approval_approved_at=now();
  ASSERT NOT queue_admin_print_override(1,'A',v,'admin');
  UPDATE orders SET customer_approval_status='pending',customer_approval_approved_at=null,print_submission_id=gen_random_uuid();
  ASSERT NOT queue_admin_print_override(1,'A',v,'admin');
  UPDATE orders SET print_submission_id=null,next_workflow='3';
  ASSERT NOT queue_admin_print_override(1,'A',v,'admin');
  UPDATE orders SET next_workflow='4',execution_status='ready_for_processing';
  ASSERT NOT queue_admin_print_override(1,'A',v,'admin');
  UPDATE orders SET execution_status='done',current_workflow='4';
  ASSERT NOT queue_admin_print_override(1,'A',v,'admin');
  UPDATE orders SET current_workflow=null;
  ASSERT NOT EXISTS (SELECT FROM audit_logs);
  ASSERT queue_admin_print_override(1,'A',v,'admin');
  ASSERT NOT queue_admin_print_override(1,'A',v,'admin');
  ASSERT (SELECT count(*) FROM audit_logs WHERE action='admin_print_override' AND performed_by='admin' AND details->>'reason'='no_customer_response')=1;
  ASSERT EXISTS (SELECT FROM orders WHERE customer_approval_status='admin_override' AND NOT customer_approval_required
    AND customer_approval_approved_at IS NULL AND next_workflow='4' AND execution_status='ready_for_processing' AND print_submission_id IS NULL);
  ASSERT NOT EXISTS (SELECT FROM preview_tokens WHERE used_at IS NOT NULL);
  INSERT INTO orders(id,"orderId",amazon_order_id) VALUES (2,'B','B');
  INSERT INTO preview_tokens(id,order_id,order_row_id) VALUES (2,'B',2);
  INSERT INTO notification_logs VALUES ('B',2,'sent','amazon_message','amazon:B');
  ASSERT queue_admin_print_override(2,'B',v,'admin');
  ASSERT NOT queue_admin_print_override(2,'B',v,'admin');
  ASSERT (SELECT count(*) FROM audit_logs WHERE order_id=2)=1;
END $$;
