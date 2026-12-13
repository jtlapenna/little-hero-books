#!/usr/bin/env bash
# Exercise only an isolated cluster on a private socket. No application credentials.
set -euo pipefail
cd "$(dirname "$0")"
dir=$(mktemp -d /tmp/lhl-archive.XXXXXXXX)
trap 'pg_ctl -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
initdb -D "$dir/data" -A trust --no-locale -E UTF8 >/dev/null
pg_ctl -D "$dir/data" -o "-k $dir -c listen_addresses='' -p 55482" -l "$dir/log" start
psql -X -h "$dir" -p 55482 -d postgres -U "$(id -un)" -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE TABLE orders (id integer PRIMARY KEY, "orderId" text UNIQUE, amazon_order_id varchar,
  platform text, customer_email text, updated_at timestamp DEFAULT '2026-12-12');
CREATE TABLE archived_orders (id serial PRIMARY KEY, order_id varchar UNIQUE, amazon_order_id varchar,
  platform text, customer_email text, order_data jsonb, archived_at timestamptz, archive_reason text, archived_by text);
CREATE TABLE notification_logs (id uuid PRIMARY KEY);
CREATE TABLE preview_tokens (order_id varchar, token text UNIQUE, used_at timestamp, expires_at timestamp DEFAULT now()+interval '3 days');
INSERT INTO preview_tokens(order_id,token,used_at) VALUES ('A','first',NULL),('A','consumed',now()),('B','sibling',NULL),('root','ambiguous',NULL),('1','legacy-id',NULL);
GRANT SELECT,INSERT,UPDATE ON preview_tokens TO service_role;
CREATE TABLE print_hold (order_row integer REFERENCES orders);
GRANT SELECT,INSERT,UPDATE,DELETE ON orders, archived_orders TO service_role;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO service_role;
\i ../20261213002000_archive_order_version.sql
INSERT INTO orders(id,"orderId",amazon_order_id) VALUES (1,'A','root'),(2,'B','root');
SET ROLE service_role;
DO $$ BEGIN
  ASSERT archive_order_version('root',1,'manual','admin',NULL)->>'status' = 'changed';
  ASSERT archive_order_version('A',1,'auto_delivered',NULL,NULL)->>'status' = 'changed';
  ASSERT archive_order_version('A',1,'auto_delivered',NULL,'2026-11-01')->>'status' = 'changed';
  ASSERT archive_order_version('A',1,'manual','admin',NULL)->>'status' = 'archived';
  ASSERT archive_order_version('A',1,'manual','admin',NULL)->>'status' = 'already_archived';
  ASSERT (SELECT count(*) FROM orders WHERE id=2)=1;
  ASSERT NOT EXISTS (SELECT FROM preview_tokens WHERE order_id='A' AND expires_at>clock_timestamp());
  ASSERT NOT EXISTS (SELECT FROM preview_tokens WHERE token IN ('ambiguous','legacy-id') AND expires_at>clock_timestamp());
  ASSERT EXISTS (SELECT FROM preview_tokens WHERE token='sibling' AND expires_at>clock_timestamp());
END $$;
RESET ROLE;
INSERT INTO orders(id,"orderId",amazon_order_id) VALUES(3,'A','root');
INSERT INTO preview_tokens(order_id,token,order_row_id) VALUES ('A','replacement',3);
INSERT INTO print_hold VALUES(3);
SET ROLE service_role;
DO $$ BEGIN
  ASSERT archive_order_version('A',1,'manual','admin',NULL)->>'status' = 'changed';
  BEGIN
    INSERT INTO preview_tokens(order_id,token,order_row_id) VALUES ('A','late',1);
    RAISE EXCEPTION 'stale approval issued a link to the replacement';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    PERFORM archive_order_version('A',3,'manual','admin',NULL);
    RAISE EXCEPTION 'print hold bypassed';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  ASSERT EXISTS (SELECT FROM orders WHERE id=3);
  ASSERT EXISTS (SELECT FROM preview_tokens WHERE token='replacement' AND expires_at>clock_timestamp());
  ASSERT (SELECT order_data->>'id' FROM archived_orders WHERE order_id='A')='1';
END $$;
RESET ROLE;
DELETE FROM print_hold;
CREATE FUNCTION skip_archive() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
CREATE TRIGGER skip_archive BEFORE INSERT ON archived_orders FOR EACH ROW EXECUTE FUNCTION skip_archive();
SET ROLE service_role;
DO $$ BEGIN
  BEGIN
    PERFORM archive_order_version('A',3,'manual','admin',NULL);
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Order archive was not saved' THEN RAISE; END IF;
  END;
  ASSERT EXISTS (SELECT FROM orders WHERE id=3);
  ASSERT EXISTS (SELECT FROM preview_tokens WHERE token='replacement' AND expires_at>clock_timestamp());
  ASSERT (SELECT order_data->>'id' FROM archived_orders WHERE order_id='A')='1';
END $$;
RESET ROLE;
DROP TRIGGER skip_archive ON archived_orders;
SET ROLE service_role;
DO $$ BEGIN
  ASSERT archive_order_version('A',3,'auto_delivered',NULL,'2026-12-12')->>'status' = 'archived';
  ASSERT (SELECT order_data->>'id' FROM archived_orders WHERE order_id='A')='3';
END $$;
RESET ROLE;
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT FROM preview_tokens WHERE order_id='A' AND expires_at>clock_timestamp());
  ASSERT (SELECT count(*) FROM order_archive_history)=1;
  ASSERT (SELECT previous_archive#>>'{order_data,id}' FROM order_archive_history)='1';
  ASSERT NOT has_function_privilege('authenticated','archive_order_version(text,integer,text,text,timestamp)','execute');
  ASSERT NOT has_table_privilege('anon','order_archive_history','select');
END $$;
SQL
