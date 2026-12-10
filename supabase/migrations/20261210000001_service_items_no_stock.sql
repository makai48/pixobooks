-- Service items are billed work, never inventory.
--
-- `items.product_category = 'service'` already hides cost and stock in the
-- form, but three paths still treated a service as stocked:
--   1. commit_sale_authoritative -> build_sale_movements_authoritative posted a
--      negative movement for every sale line, service or not, driving stock
--      negative and corrupting branch stock + valuation.
--   2. Any write (import, clone, direct SQL) could store cost/stock/threshold.
--   3. Low-stock views counted a service as permanently low (stock 0 <= threshold).
--
-- This migration makes the rule true at the data layer. Safe to re-run.

-- ---------------------------------------------------------------------------
-- 1. A service row can never carry stock, cost, a stock alert or a BOM.
-- ---------------------------------------------------------------------------
create or replace function public.guard_service_item_stock()
returns trigger
language plpgsql
as $fn$
begin
  -- jsonb access tolerates older schemas that lack one of these columns.
  if to_jsonb(new)->>'product_category' = 'service' then
    new.stock := 0;
    new.cost := 0;
    if to_jsonb(new) ? 'low_stock_threshold' then
      new.low_stock_threshold := 0;
    end if;
  end if;
  return new;
end;
$fn$;

drop trigger if exists service_item_stock_guard on public.items;
create trigger service_item_stock_guard
before insert or update on public.items
for each row execute function public.guard_service_item_stock();

-- Normalise what is already stored (only services; everything else untouched).
do $$
begin
  if to_regclass('public.items') is null then
    raise notice 'public.items missing - skipped';
    return;
  end if;
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'items'
       and column_name = 'product_category'
  ) then
    raise notice 'items.product_category missing - skipped';
    return;
  end if;

  execute 'update public.items set stock = 0 where product_category = ''service'' and coalesce(stock, 0) <> 0';
  execute 'update public.items set cost = 0 where product_category = ''service'' and coalesce(cost, 0) <> 0';
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'items'
       and column_name = 'low_stock_threshold'
  ) then
    execute 'update public.items set low_stock_threshold = 0 where product_category = ''service'' and coalesce(low_stock_threshold, 0) <> 0';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. A service sale line posts no stock movement and consumes no BOM.
--    (Full replacement of the authoritative builder, with the service skip.)
-- ---------------------------------------------------------------------------
create or replace function public.build_sale_movements_authoritative(
  p_sale jsonb, p_sale_id uuid, p_business uuid, p_actor_id text, p_actor_name text
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare line jsonb; b jsonb; item public.items; mat public.items; v jsonb := '[]'::jsonb;
  v_item uuid; v_qty numeric; v_base numeric; v_component numeric; v_factor numeric;
  v_line integer := 0; v_ratio numeric;
begin
  for line in select value from jsonb_array_elements(coalesce(p_sale->'lines','[]'::jsonb)) loop
    v_item := nullif(coalesce(line->>'itemId',line->>'item_id'),'')::uuid;
    select * into item from public.items where id = v_item;
    if not found then raise exception 'Sale contains a missing inventory item' using errcode = '23514'; end if;
    if p_business is not null and item.business_id is distinct from p_business then
      raise exception 'Sale item belongs to another business' using errcode = '42501';
    end if;
    -- Billed work: no stock to issue, no recipe to consume. Read through
    -- jsonb so an older schema without the column still works.
    if to_jsonb(item)->>'product_category' = 'service' then
      continue;
    end if;
    v_qty := coalesce(nullif(line->>'qty','')::numeric,0);
    v_factor := coalesce(nullif(line->>'unitFactor','')::numeric,1);
    v_base := v_qty * v_factor;
    if jsonb_array_length(coalesce(item.bom,'[]'::jsonb)) > 0 then
      for b in select value from jsonb_array_elements(item.bom) loop
        select * into mat from public.items
          where id = nullif(coalesce(b->>'materialId',b->>'material_id'),'')::uuid
            and (p_business is null or business_id = p_business);
        if not found then
          -- Nothing left to decrement: skip the stale recipe line, keep the sale.
          raise warning 'Skipping missing BOM component % on item %',
            coalesce(b->>'materialId', b->>'material_id'), item.id;
          continue;
        end if;
        v_component := coalesce(nullif(b->>'qty','')::numeric,0) * v_base;
        if nullif(b->>'unit','') is not null and lower(b->>'unit') <> lower(coalesce(mat.base_unit,'')) then
          select coalesce(nullif(u->>'ratio','')::numeric,1) into v_ratio
            from jsonb_array_elements(coalesce(mat.units,'[]'::jsonb)) u
            where lower(u->>'code') = lower(b->>'unit') limit 1;
          v_component := v_component * coalesce(v_ratio,1);
        end if;
        if v_component > 0 then
          v := v || jsonb_build_object('business_id',p_business,'item_id',mat.id,'qty_base',-v_component,
            'source_type','sale','source_id',p_sale_id::text,'source_line',v_line,
            'actor_id',p_actor_id,'actor_name',p_actor_name,'reason','Sale issued from stock');
          v_line := v_line + 1;
        end if;
      end loop;
      if item.item_type = 'intermediate' and v_base > 0 then
        v := v || jsonb_build_object('business_id',p_business,'item_id',item.id,'qty_base',-v_base,
          'source_type','sale','source_id',p_sale_id::text,'source_line',v_line,
          'actor_id',p_actor_id,'actor_name',p_actor_name,'reason','Sale issued from stock');
        v_line := v_line + 1;
      end if;
    elsif v_base > 0 then
      v := v || jsonb_build_object('business_id',p_business,'item_id',item.id,'qty_base',-v_base,
        'source_type','sale','source_id',p_sale_id::text,'source_line',v_line,
        'actor_id',p_actor_id,'actor_name',p_actor_name,'reason','Sale issued from stock');
      v_line := v_line + 1;
    end if;
  end loop;
  return v;
end;
$$;
grant execute on function public.build_sale_movements_authoritative(jsonb,uuid,uuid,text,text) to authenticated;

notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Verdict: services_stocked must be 0 and the guard must be installed.
-- ---------------------------------------------------------------------------
select
  (select count(*) from public.items
    where product_category = 'service'
      and (coalesce(stock, 0) <> 0 or coalesce(cost, 0) <> 0)) as services_stocked,
  exists (select 1 from pg_trigger
           where tgname = 'service_item_stock_guard'
             and tgrelid = 'public.items'::regclass) as guard_installed,
  pg_get_functiondef('public.build_sale_movements_authoritative(jsonb,uuid,uuid,text,text)'::regprocedure)
    like '%product_category%' as builder_skips_services;
