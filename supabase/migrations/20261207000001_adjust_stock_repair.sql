-- Stock-adjustment repair: make `adjust_stock` work on every installation.
--
-- Symptom (production):
--   POST /rest/v1/rpc/adjust_stock 400 (Bad Request)
--   every physical-count / manual adjustment failed ("N failed: SKU (Failed)")
--   while sales and PO receipts — which also write the stock ledger — kept
--   working. Because the UI reported the PostgREST object as the string
--   "Failed", the real Postgres message was never visible.
--
-- Faults that produce this failure (the legacy overload is confirmed in the
-- deployed schema; the type/constraint drift below is reproduced against a
-- real Postgres engine with the drifted objects):
--
--   1. A legacy overload
--        adjust_stock(uuid, numeric, text, text, uuid, text)
--      (p_type / p_reason / p_actor / p_actor_name) is still installed next
--      to the canonical 8-argument writer. PostgREST cannot pick a candidate
--      for any call that omits arguments and answers PGRST203, so the
--      function is a coin flip for every client.
--
--   2. `stock_adjustments.created_by` / `adjustment_type` are legacy columns
--      whose deployed types vary between installations (text vs uuid, text vs
--      enum). The canonical writer assigned a text expression to them, which
--      raises 42804 "column is of type X but expression is of type text" for
--      every adjustment — a 400 with no hint in the UI.
--
--   3. `stock_movements.source_type` was created by an earlier copy of the
--      ledger migration with a shorter CHECK list, so 'stocktake' / 'opening'
--      rows were rejected (23514) while 'sale' rows passed.
--
--   4. The AFTER INSERT audit trigger passed the legacy text actor straight
--      into `audit_logs.actor_id` (uuid). A logging problem must never reject
--      a real stock movement.
--
-- Everything below is idempotent and safe to re-run.
--
-- HOW TO APPLY (the client cannot work around this; the 42804 happens inside
-- the deployed function, whatever arguments the app sends):
--   1. Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
--   2. The editor shows the result of the last statement. `adjust_stock_
--      signatures` must be 1. That row is the proof the repair landed.
--   3. Owner with the Supabase CLI instead:
--        supabase db query --remote <project-ref> -f <this file> --yes
--      (read-only diagnostics: add --read-only)
--   4. Outside check: POST /rest/v1/rpc/adjust_stock with only p_item_id and
--      p_new_stock must answer 401 "authentication required", not 300
--      PGRST203. Then retry a physical-count upload in the app.
--
-- The writer is installed BEFORE the legacy overload is dropped: if anything
-- here fails, the database keeps a working function instead of losing it.

-- 1. stock_movements.actor_id is uuid on most installations but text on a few
--    (`create table if not exists` never reconciles it). Normalise with the
--    same guard as 20261108000006: values that are not uuids become null.
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'stock_movements'
      and column_name = 'actor_id' and udt_name <> 'uuid'
  ) then
    alter table public.stock_movements
      alter column actor_id type uuid
      using case
        when actor_id is null or btrim(actor_id::text) = '' then null
        when btrim(actor_id::text) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then btrim(actor_id::text)::uuid
        else null
      end;
  end if;
exception when others then
  -- A dependent view/index can block the type change. The writer casts the
  -- actor itself, so this step is an optimisation, never a prerequisite.
  raise warning 'stock_movements.actor_id left as-is: %', sqlerrm;
end $$;

-- 2. The ledger writer: safe actor cast, and it keeps the idempotency key
--    (source_type, source_id, item_id, source_line) working.
create or replace function public.post_stock_movements(
  p_movements jsonb, p_apply boolean default true
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare
  m jsonb; v_id uuid; v_item uuid; v_qty numeric; v_stock numeric;
  v_business uuid; v_actor uuid; v_results jsonb := '[]'::jsonb;
begin
  if auth.uid() is not null
     and coalesce(current_setting('app.stock_internal', true), '') <> 'on'
     and coalesce(current_setting('app.commit_sale_rpc', true), '') <> 'on'
     and coalesce(current_setting('app.sale_void_rpc', true), '') <> 'on'
     and coalesce(current_setting('app.receive_po_rpc', true), '') <> 'on' then
    raise exception 'Use an authorized inventory transaction RPC' using errcode = '42501';
  end if;

  perform set_config('app.stock_ledger_rpc', 'on', true);
  for m in select value from jsonb_array_elements(coalesce(p_movements, '[]'::jsonb)) loop
    v_item := nullif(m->>'item_id', '')::uuid;
    v_qty := coalesce(nullif(m->>'qty_base', '')::numeric, 0);
    v_business := nullif(m->>'business_id', '')::uuid;
    if v_item is null or v_qty = 0 then continue; end if;
    if v_business is null then
      select i.business_id into v_business from public.items i where i.id = v_item;
    end if;
    if auth.uid() is not null and v_business is not null
       and not public.is_member(v_business) then
      raise exception 'not a member of business %', v_business using errcode = '42501';
    end if;

    v_actor := case
      when nullif(btrim(m->>'actor_id'), '') is null then null
      when btrim(m->>'actor_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then btrim(m->>'actor_id')::uuid
      else null
    end;

    v_id := null;
    insert into public.stock_movements
      (business_id, branch_id, item_id, qty_base, unit_cost, source_type,
       source_id, source_line, occurred_at, actor_id, actor_name, reason,
       reversal_of)
    values (
      v_business,
      nullif(m->>'branch_id','')::uuid,
      v_item,
      v_qty,
      nullif(m->>'unit_cost','')::numeric,
      coalesce(nullif(m->>'source_type',''),'adjustment'),
      nullif(m->>'source_id',''),
      coalesce(nullif(m->>'source_line','')::integer,0),
      coalesce(nullif(m->>'occurred_at','')::timestamptz,now()),
      v_actor,
      nullif(m->>'actor_name',''),
      nullif(m->>'reason',''),
      nullif(m->>'reversal_of','')::uuid
    )
    on conflict (source_type, source_id, item_id, source_line) do nothing
    returning id into v_id;

    if v_id is null then
      select stock into v_stock from public.items where id = v_item;
      v_results := v_results || jsonb_build_object(
        'item_id',v_item,'duplicate',true,'new_stock',v_stock);
      continue;
    end if;

    if p_apply then
      update public.items set stock = coalesce(stock,0) + v_qty, updated_at = now()
        where id = v_item returning stock into v_stock;
    else
      select stock into v_stock from public.items where id = v_item;
    end if;
    v_results := v_results || jsonb_build_object(
      'item_id',v_item,'movement_id',v_id,'new_stock',v_stock);
  end loop;
  return jsonb_build_object('movements',v_results);
end;
$$;

grant execute on function public.post_stock_movements(jsonb, boolean) to authenticated;

-- 3. Rebuild the source_type CHECK with the complete vocabulary. Older copies
--    of the ledger migration shipped a shorter list, so a physical count
--    ('stocktake') and an opening balance ('opening') were rejected with 23514.
do $$
declare r record;
begin
  alter table public.stock_movements
    drop constraint if exists stock_movements_source_type_check;

  for r in
    select c.conname
    from pg_constraint c
    where c.conrelid = 'public.stock_movements'::regclass
      and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%source_type%'
  loop
    execute format('alter table public.stock_movements drop constraint %I', r.conname);
  end loop;

  -- NOT VALID: historical rows are left untouched, every new row is checked.
  alter table public.stock_movements
    add constraint stock_movements_source_type_check
    check (source_type in (
      'sale', 'sale_void', 'po_receipt', 'po_return',
      'adjustment', 'stocktake', 'opening'
    )) not valid;
exception when others then
  raise warning 'stock_movements.source_type CHECK not rebuilt: %', sqlerrm;
end $$;

do $$
begin
  alter table public.stock_movements validate constraint stock_movements_source_type_check;
exception when others then
  raise notice 'stock_movements still has historical source_type values outside the vocabulary; new rows are still checked';
end $$;

-- 4. Audit trigger: read the actor as text (works whether the column is text
--    or uuid) and never let the audit row reject the adjustment.
create or replace function public.audit_adjustment_transaction()
returns trigger language plpgsql security definer set search_path = public
as $$
declare v_actor uuid;
begin
  begin
    v_actor := case
      when new.created_by is null then null
      when btrim(new.created_by::text) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then btrim(new.created_by::text)::uuid
      else null
    end;
    insert into public.audit_logs
      (business_id, actor_id, actor_name, action, entity, entity_id, meta)
    values
      (new.business_id, v_actor, new.created_by_name, 'stock.adjust', 'item', new.item_id,
       jsonb_build_object('adjustment_id',new.id,'delta',new.qty_change,
         'old',new.old_stock,'new',new.new_stock,'reason',new.reason));
  exception when others then
    -- Auditing is secondary to the movement itself.
    null;
  end;
  return new;
end;
$$;

drop trigger if exists audit_adjustment_transaction on public.stock_adjustments;
create trigger audit_adjustment_transaction
after insert on public.stock_adjustments
for each row execute function public.audit_adjustment_transaction();

-- 5. Replace the 8-argument writer in place. Drop that exact signature first
--    (matched by types, so renamed parameters cannot block the replace); the
--    legacy overload is only removed in step 7, after the new body exists.
drop function if exists public.adjust_stock(
  uuid, numeric, text, text, timestamptz, text, text, text);

-- 6. Canonical writer. Casts `created_by` and `adjustment_type` to whatever
--    type the deployed table actually uses, so text/uuid/enum drift cannot
--    reject a valid count again.
create or replace function public.adjust_stock(
  p_item_id uuid, p_new_stock numeric, p_reason text default null,
  p_adjustment_type text default 'manual', p_effective_at timestamptz default now(),
  p_operation_id text default null, p_actor_id text default null, p_actor_name text default null
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_item public.items;
  v_business uuid;
  v_old numeric; v_new numeric; v_delta numeric; v_id uuid;
  v_source text := coalesce(nullif(p_operation_id,''), gen_random_uuid()::text);
  v_adj_type text := coalesce(nullif(p_adjustment_type,''), 'manual');
  v_actor_text text;
  v_adj_udt text;
  v_created_udt text;
  v_has_op boolean;
  v_actor_col text;
  v_cols text;
  v_vals text;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.user_profiles p
    where p.id = v_uid
      and (lower(coalesce(p.role,'')) in ('owner','admin')
        or coalesce(p.permissions::text,'') like '%inventory.adjust%'
        or coalesce(p.permissions::text,'') like '%inventory.edit%'
        or coalesce(p.permissions::text,'') like '%inventory.import%')
  ) then
    raise exception 'inventory.adjust permission required' using errcode = '42501';
  end if;

  select * into v_item from public.items where id = p_item_id for update;
  if not found then
    raise exception 'Inventory item not found' using errcode = 'P0002';
  end if;
  v_business := v_item.business_id;
  if v_business is not null and not public.is_member(v_business) then
    raise exception 'not a member of business %', v_business using errcode = '42501';
  end if;

  select exists (
    select 1 from information_schema.columns
    where table_schema='public' and table_name='stock_adjustments'
      and column_name='operation_id'
  ) into v_has_op;

  if p_operation_id is not null and v_has_op then
    select id into v_id from public.stock_adjustments
      where business_id is not distinct from v_business
        and operation_id = p_operation_id;
    if v_id is not null then
      return (select to_jsonb(a) from public.stock_adjustments a where a.id = v_id);
    end if;
  end if;

  v_old := coalesce(v_item.stock, 0);
  v_new := greatest(0, coalesce(p_new_stock, 0));
  v_delta := v_new - v_old;
  v_actor_text := coalesce(nullif(btrim(p_actor_id), ''), v_uid::text);

  select c.udt_name into v_created_udt from information_schema.columns c
    where c.table_schema='public' and c.table_name='stock_adjustments'
      and c.column_name='created_by';
  select c.udt_name into v_adj_udt from information_schema.columns c
    where c.table_schema='public' and c.table_name='stock_adjustments'
      and c.column_name='adjustment_type';

  v_cols := 'business_id,item_id,item_name,adjustment_type,qty_change,old_stock,'
         || 'new_stock,reason,adjustment_date,created_by';
  v_vals := '$1,$2,$3,$4::' || quote_ident(coalesce(v_adj_udt,'text'))
         || ',$5,$6,$7,$8,$9,$10::' || quote_ident(coalesce(v_created_udt,'text'));

  if exists (
    select 1 from information_schema.columns
    where table_schema='public' and table_name='stock_adjustments'
      and column_name='created_by_name'
  ) then
    v_cols := v_cols || ',created_by_name';
    v_vals := v_vals || ',$11';
  end if;
  if v_has_op then
    v_cols := v_cols || ',operation_id';
    v_vals := v_vals || ',$12';
  end if;

  -- A uuid `created_by` column cannot store a legacy non-uuid actor id; fall
  -- back to the authenticated user (which is always a uuid) instead of null so
  -- a NOT NULL column can never reject the adjustment.
  if coalesce(v_created_udt, 'text') = 'uuid' then
    v_actor_col := coalesce(
      case
        when v_actor_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then v_actor_text else null
      end,
      v_uid::text
    );
  else
    v_actor_col := v_actor_text;
  end if;

  execute format(
    'insert into public.stock_adjustments (%s) values (%s) returning id',
    v_cols, v_vals
  ) into v_id
  using
    v_business, p_item_id, v_item.name, v_adj_type, v_delta, v_old, v_new,
    p_reason, p_effective_at::date, v_actor_col,
    p_actor_name, p_operation_id;

  if v_delta <> 0 then
    perform set_config('app.stock_internal','on',true);
    perform public.post_stock_movements(jsonb_build_array(jsonb_build_object(
      'business_id', v_business,
      'item_id', p_item_id,
      'qty_base', v_delta,
      'source_type', case
        when v_adj_type = 'stocktake' then 'stocktake'
        when v_adj_type = 'opening' then 'opening'
        else 'adjustment' end,
      'source_id', v_source,
      'source_line', 0,
      'occurred_at', p_effective_at,
      'actor_id', v_actor_text,
      'actor_name', p_actor_name,
      'reason', p_reason
    )), true);
  end if;

  return (select to_jsonb(a) from public.stock_adjustments a where a.id = v_id);
end;
$$;

grant execute on function public.adjust_stock(uuid,numeric,text,text,timestamptz,text,text,text) to authenticated;

-- 7. Now drop every other signature — the legacy p_type/p_actor writer — so
--    PostgREST has exactly one candidate to resolve (PGRST203 never recurs).
do $$
declare
  c_keep constant text :=
    'p_item_id uuid, p_new_stock numeric, p_reason text, p_adjustment_type text, '
    'p_effective_at timestamp with time zone, p_operation_id text, p_actor_id text, '
    'p_actor_name text';
  r record;
begin
  for r in
    select p.oid::regprocedure as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'adjust_stock'
      and pg_get_function_identity_arguments(p.oid) <> c_keep
  loop
    execute format('drop function if exists %s', r.signature);
  end loop;
exception when others then
  raise warning 'could not drop an adjust_stock overload: %', sqlerrm;
end $$;

notify pgrst, 'reload schema';

-- 8. Verdict. The SQL editor prints the last statement as the result, so this
--    row tells you whether the database is repaired without reading notices.
--    `adjust_stock_signatures` must be 1; `created_by_type` is informative.
do $$
declare n int; sigs text;
begin
  select count(*), string_agg(pg_get_function_identity_arguments(p.oid), ' | ')
    into n, sigs
  from pg_proc p
  join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.proname = 'adjust_stock';

  if n <> 1 then
    raise warning 'adjust_stock still has % signatures: %', n, sigs;
  end if;
end $$;

select
  (select count(*)
     from pg_proc p
     join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public' and p.proname = 'adjust_stock')
    as adjust_stock_signatures,
  (select udt_name
     from information_schema.columns
    where table_schema = 'public' and table_name = 'stock_adjustments'
      and column_name = 'created_by')
    as created_by_type,
  (select string_agg(c.conname || ' ' || pg_get_constraintdef(c.oid), ' | ')
     from pg_constraint c
    where c.conrelid = 'public.stock_movements'::regclass
      and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%source_type%')
    as source_type_check;
