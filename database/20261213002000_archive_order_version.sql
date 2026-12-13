-- Deploy before the admin build. Keep the archive's unique book ID for existing
-- readers, with an immutable snapshot of the prior import on each replacement.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE public.order_archive_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id text NOT NULL,
  replaced_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  previous_archive jsonb NOT NULL
);
ALTER TABLE public.order_archive_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_archive_history FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT ON public.order_archive_history TO service_role;

-- New issuers pass the physical row they reviewed. Serialize issuance with
-- the archive lock. A delayed request cannot mint a URL for a later import.
-- Keep legacy rows readable without rewriting the token table.
ALTER TABLE public.preview_tokens ADD COLUMN order_row_id integer;
-- Keep the opaque row identifier, never the bearer URL, with each send.
ALTER TABLE public.notification_logs ADD COLUMN preview_token_id uuid;
CREATE FUNCTION public.check_preview_import() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.orders WHERE id = NEW.order_row_id AND
    ("orderId" = NEW.order_id OR id::text = NEW.order_id) FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Book changed before preview creation' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.check_preview_import() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER preview_import_guard BEFORE INSERT ON public.preview_tokens
  FOR EACH ROW WHEN (NEW.order_row_id IS NOT NULL) EXECUTE FUNCTION public.check_preview_import();

CREATE FUNCTION public.archive_order_version(
  p_order_id text, p_row_id integer, p_reason text, p_actor text,
  p_updated_at timestamp without time zone
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  live public.orders%ROWTYPE;
  prior public.archived_orders%ROWTYPE;
  saved_at timestamptz;
BEGIN
  IF nullif(btrim(p_order_id), '') IS NULL OR p_row_id IS NULL OR p_reason IS NULL
     OR p_reason NOT IN ('manual','auto_delivered','auto_cancelled') THEN
    RAISE EXCEPTION 'Invalid archive arguments' USING ERRCODE = '22023';
  END IF;

  -- The Amazon root may own several books. Never fall back to it.
  SELECT * INTO live FROM public.orders WHERE id = p_row_id AND "orderId" = p_order_id FOR UPDATE;
  SELECT * INTO prior FROM public.archived_orders WHERE order_id = p_order_id FOR UPDATE;
  IF live.id IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.orders WHERE "orderId" = p_order_id) AND prior.order_data->>'id' = p_row_id::text THEN
      RETURN jsonb_build_object('status','already_archived','archivedAt',prior.archived_at);
    END IF;
    RETURN jsonb_build_object('status','changed');
  END IF;
  IF live.id <> p_row_id OR ((p_reason <> 'manual' OR p_updated_at IS NOT NULL) AND live.updated_at IS DISTINCT FROM p_updated_at) THEN
    RETURN jsonb_build_object('status','changed');
  END IF;

  saved_at := clock_timestamp();
  IF prior.id IS NOT NULL THEN
    INSERT INTO public.order_archive_history(order_id,previous_archive) VALUES(p_order_id,to_jsonb(prior));
    IF NOT FOUND THEN RAISE EXCEPTION 'Archive history was not saved'; END IF;
    DELETE FROM public.archived_orders WHERE id=prior.id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Archive changed'; END IF;
  END IF;
  INSERT INTO public.archived_orders(order_id,amazon_order_id,platform,customer_email,order_data,archived_at,archive_reason,archived_by)
    VALUES (p_order_id,live.amazon_order_id,coalesce(live.platform,'amazon'),live.customer_email,to_jsonb(live),saved_at,p_reason,p_actor);
  IF NOT FOUND THEN RAISE EXCEPTION 'Order archive was not saved'; END IF;
  -- Preview URLs resolve by reusable book ID. Even consumed links can read
  -- until expiry. Revoke this book's links without affecting its siblings.
  -- Legacy expiry is a timestamp without time zone. A fixed past value
  -- stays expired for both SQL and clients using a different time zone.
  UPDATE public.preview_tokens SET expires_at = timestamp '1970-01-01'
    WHERE (order_row_id = p_row_id OR (order_row_id IS NULL AND (
        order_id = p_order_id OR (
          order_id IN (live.id::text, to_jsonb(live)->>'order_id', live.amazon_order_id, to_jsonb(live)->>'root_order_id')
          -- An unbound root could become readable as the last sibling after
          -- deletion. Preserve aliases that explicitly name another book.
          AND NOT EXISTS (SELECT 1 FROM public.orders sibling WHERE sibling.id <> p_row_id
            AND preview_tokens.order_id IN (sibling."orderId",to_jsonb(sibling)->>'order_id',sibling.id::text))
        )
      )))
      AND expires_at > least(saved_at::timestamp, saved_at AT TIME ZONE 'UTC');
  -- Keep all existing print holds, FK checks and delete triggers. Any error
  -- rolls back the entire transaction, including the previous archive.
  DELETE FROM public.orders WHERE id=p_row_id AND "orderId"=p_order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order changed'; END IF;
  RETURN jsonb_build_object('status','archived','archivedAt',saved_at);
END;
$$;
REVOKE ALL ON FUNCTION public.archive_order_version(text,integer,text,text,timestamp) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.archive_order_version(text,integer,text,text,timestamp) TO service_role;
COMMIT;
