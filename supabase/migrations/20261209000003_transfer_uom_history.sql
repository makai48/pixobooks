-- Transfer a unit's historical references to another unit, then the unit can
-- be deleted.
--
-- Why a function and not a client update: the sale line guard
-- (public.guard_sale_line_items) re-validates EVERY line of a sale on any
-- UPDATE. A legacy sale whose line points at a since-deleted item therefore
-- rejects even a change of the unit label ("Sale contains a missing inventory
-- item", 23514). This function rewrites only the unit text, inside one
-- transaction, with the guard paused for that transaction.
--
-- Safety:
--   * Caller must be an authenticated member of the unit's business.
--   * The replacement must be an existing unit of the same business.
--   * The guard is disabled with DDL inside the transaction - if anything
--     fails, the whole transaction rolls back and the guard stays enabled.
--   * Only the `unit` field of matching lines is touched; every other field
--     and every other line is preserved.
--
-- Returns { sales_lines, purchase_lines, sales_docs, purchase_docs }.

create or replace function public.transfer_uom_history(
  p_from uuid,
  p_to_code text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_code text;
  v_business uuid;
  v_replacement text;
  v_sales_lines int := 0;
  v_purchase_lines int := 0;
  v_sales_docs int := 0;
  v_purchase_docs int := 0;
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select u.code, u.business_id into v_code, v_business
    from public.uoms u
   where u.id = p_from;
  if not found then
    raise exception 'Unit not found' using errcode = 'P0002';
  end if;
  if not public.is_member(v_business) then
    raise exception 'Not a member of this business' using errcode = '42501';
  end if;

  v_replacement := lower(btrim(coalesce(p_to_code, '')));
  if v_replacement = '' then
    raise exception 'Replacement unit is required' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.uoms u
     where lower(u.code) = v_replacement and u.business_id = v_business
  ) then
    raise exception 'Replacement unit not found' using errcode = 'P0002';
  end if;
  if lower(v_code) = v_replacement then
    raise exception 'Replacement must differ from the deleted unit' using errcode = '22023';
  end if;

  -- Transactional DDL: a failure restores the triggers automatically.
  -- The sale line guard re-validates whole documents on UPDATE, and the
  -- received-PO guard refuses edits to a received order; this transfer only
  -- rewrites a unit label, so both are paused for this transaction.
  if exists (
    select 1 from pg_trigger
     where tgrelid = 'public.sales'::regclass and tgname = 'sale_line_items_guard'
  ) then
    execute 'alter table public.sales disable trigger sale_line_items_guard';
  end if;

  with target as (
    select s.id,
           count(*) as moved
      from public.sales s
      cross join lateral jsonb_array_elements(coalesce(s.lines, '[]'::jsonb)) as l
     where s.business_id = v_business
       and lower(btrim(coalesce(l->>'unit', ''))) = lower(v_code)
     group by s.id
  ),
  changed as (
    update public.sales s
       set lines = (
             select jsonb_agg(
                      case
                        when lower(btrim(coalesce(e.line->>'unit', ''))) = lower(v_code)
                          then jsonb_set(e.line, '{unit}', to_jsonb(v_replacement))
                        else e.line
                      end
                      order by e.ord
                    )
               from jsonb_array_elements(coalesce(s.lines, '[]'::jsonb))
                    with ordinality as e(line, ord)
           )
      from target t
     where s.id = t.id
    returning s.id
  )
  select coalesce(sum(t.moved), 0), count(*)
    into v_sales_lines, v_sales_docs
    from changed c join target t on t.id = c.id;

  if exists (
    select 1 from pg_trigger
     where tgrelid = 'public.sales'::regclass and tgname = 'sale_line_items_guard'
  ) then
    execute 'alter table public.sales enable trigger sale_line_items_guard';
  end if;

  if exists (
    select 1 from pg_trigger
     where tgrelid = 'public.purchase_orders'::regclass
       and tgname = 'received_purchase_order_guard'
  ) then
    execute 'alter table public.purchase_orders disable trigger received_purchase_order_guard';
  end if;

  with target as (
    select po.id,
           count(*) as moved
      from public.purchase_orders po
      cross join lateral jsonb_array_elements(coalesce(po.lines, '[]'::jsonb)) as l
     where po.business_id = v_business
       and lower(btrim(coalesce(l->>'unit', ''))) = lower(v_code)
     group by po.id
  ),
  changed as (
    update public.purchase_orders po
       set lines = (
             select jsonb_agg(
                      case
                        when lower(btrim(coalesce(e.line->>'unit', ''))) = lower(v_code)
                          then jsonb_set(e.line, '{unit}', to_jsonb(v_replacement))
                        else e.line
                      end
                      order by e.ord
                    )
               from jsonb_array_elements(coalesce(po.lines, '[]'::jsonb))
                    with ordinality as e(line, ord)
           )
      from target t
     where po.id = t.id
    returning po.id
  )
  select coalesce(sum(t.moved), 0), count(*)
    into v_purchase_lines, v_purchase_docs
    from changed c join target t on t.id = c.id;

  if exists (
    select 1 from pg_trigger
     where tgrelid = 'public.purchase_orders'::regclass
       and tgname = 'received_purchase_order_guard'
  ) then
    execute 'alter table public.purchase_orders enable trigger received_purchase_order_guard';
  end if;

  return jsonb_build_object(
    'sales_lines', v_sales_lines,
    'purchase_lines', v_purchase_lines,
    'sales_docs', v_sales_docs,
    'purchase_docs', v_purchase_docs
  );
end;
$fn$;

revoke all on function public.transfer_uom_history(uuid, text) from public, anon;
grant execute on function public.transfer_uom_history(uuid, text) to authenticated;

notify pgrst, 'reload schema';

-- Verdict: both must be true.
select
  to_regprocedure('public.transfer_uom_history(uuid,text)') is not null as function_ready,
  exists (
    select 1 from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
     where c.relname = 'sales'
       and t.tgname = 'sale_line_items_guard'
       and not t.tgisinternal
  ) as sale_guard_intact;
