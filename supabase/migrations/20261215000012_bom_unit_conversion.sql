-- BOM component quantities honour their stated unit, in every fallback.
--
-- Root cause (2026-12-16): a BOM line written as "1 page" of sheet-based
-- A4 paper (1 page = 0.5 sheet, the paper-category reference ratio) was
-- consumed as a full sheet: this builder only consulted the material's
-- own units[] ratios and fell back to x1, while the client capacity
-- display (producibleFromBOM) divided by the raw quantity with no
-- conversion at all. A duplex job of 1473 pages therefore showed
-- "Can make: 736 pages" from 736.5 sheets / 1473 toner impressions
-- instead of 1473 pages, and server consumption disagreed with any
-- client preview that did convert.
--
-- Fix: resolve the BOM-unit -> base-unit factor through the same chain
-- the client uses: (1) the material's own units[] ratios, (2) explicit
-- unit_conversions rows in either direction, (3) same-category UOM
-- reference ratios (uoms.ratio), (4) x1 when nothing is configured.
-- Function body is byte-identical to
-- 20261210000001_service_items_no_stock.sql except that resolution.
-- Apply after 20261215000010. Idempotent: safe to re-run.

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
          -- BOM-unit -> base-unit factor, resolved like the client does:
          v_ratio := null;
          -- 1. The material's own units[] ratios.
          select coalesce(nullif(u->>'ratio','')::numeric,1) into v_ratio
            from jsonb_array_elements(coalesce(mat.units,'[]'::jsonb)) u
            where lower(u->>'code') = lower(b->>'unit') limit 1;
          -- 2. Explicit conversion rows, either direction.
          if v_ratio is null then
            select uc.factor into v_ratio
              from public.unit_conversions uc
             where lower(uc.from_unit) = lower(b->>'unit')
               and lower(uc.to_unit) = lower(coalesce(mat.base_unit,''))
             limit 1;
          end if;
          if v_ratio is null then
            select 1 / uc.factor into v_ratio
              from public.unit_conversions uc
             where lower(uc.from_unit) = lower(coalesce(mat.base_unit,''))
               and lower(uc.to_unit) = lower(b->>'unit')
               and uc.factor <> 0
             limit 1;
          end if;
          -- 3. Same-category reference ratios (ratio = reference units per 1 unit).
          if v_ratio is null then
            select fu.ratio / bu.ratio into v_ratio
              from public.uoms fu
              join public.uoms bu
                on bu.category_id = fu.category_id and bu.id <> fu.id
             where lower(fu.code) = lower(b->>'unit')
               and lower(bu.code) = lower(coalesce(mat.base_unit,''))
               and fu.category_id is not null
               and fu.ratio is not null and bu.ratio is not null and bu.ratio <> 0
             limit 1;
          end if;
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

select
  pg_get_functiondef('public.build_sale_movements_authoritative(jsonb,uuid,uuid,text,text)'::regprocedure)
    like '%unit_conversions%' as bom_unit_fallback_chain;
