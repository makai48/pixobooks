-- Restore the typed stock-movement actor after the stock-sharing writer.
--
-- 20261211000001 re-declared public.post_stock_movements from an older copy of
-- the function. That copy inserted the JSON text expression for actor_id:
--   column "actor_id" is of type uuid but expression is of type text (42804)
-- and every checkout failed before a single movement was written.
--
-- This migration is the forward repair (the applied migration is left
-- untouched). It re-installs the stock-sharing writer with the guarded actor
-- cast that 20261108000006 / 20261207000001 established: the authenticated
-- profile id is a uuid, and an invalid legacy value becomes NULL instead of
-- blocking an unrelated sale.
--
-- Idempotent: safe to re-run.

create or replace function public.post_stock_movements(
  p_movements jsonb,
  p_apply boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  m jsonb;
  v_existing uuid;
  v_transfer_id uuid;
  v_item uuid;
  v_source_item uuid;
  v_destination_item uuid;
  v_qty numeric;
  v_actor uuid;
  v_need numeric;
  v_deficit numeric;
  v_available numeric;
  v_source_available numeric;
  v_source_take numeric;
  v_destination_qty numeric;
  v_factor numeric;
  v_source_cost numeric;
  v_transfer_unit_cost numeric;
  v_weighted_cost numeric;
  v_destination_stock numeric;
  v_business uuid;
  v_source_discrete boolean;
  v_stock numeric;
  v_new_stock numeric;
  v_result jsonb := '[]'::jsonb;
  v_mapping record;
  v_target public.items;
  v_source public.items;
begin
  if auth.uid() is not null
     and coalesce(current_setting('app.stock_internal', true), '') <> 'on'
     and coalesce(current_setting('app.commit_sale_rpc', true), '') <> 'on'
     and coalesce(current_setting('app.sale_void_rpc', true), '') <> 'on'
     and coalesce(current_setting('app.receive_po_rpc', true), '') <> 'on' then
    raise exception 'Use an authorized inventory transaction RPC' using errcode = '42501';
  end if;
  perform set_config('app.stock_ledger_rpc', 'on', true);

  -- Serialize all movements for one business. The existing sale writer also
  -- takes this lock before inserting the sale; this closes races for direct
  -- receipt/adjustment paths without relying on client timing.
  for m in select value from jsonb_array_elements(coalesce(p_movements, '[]'::jsonb)) loop
    v_item := nullif(m->>'item_id', '')::uuid;
    v_qty := coalesce(nullif(m->>'qty_base', '')::numeric, 0);
    v_actor := case
      when nullif(btrim(m->>'actor_id'), '') is null then null
      when btrim(m->>'actor_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then btrim(m->>'actor_id')::uuid
      else null
    end;
    if v_item is null or v_qty = 0 then continue; end if;
    if not p_apply and v_qty < 0 then
      raise exception 'A non-applying inventory write cannot issue stock'
        using errcode = '22003';
    end if;
    if v_business is null then
      v_business := nullif(m->>'business_id', '')::uuid;
      if v_business is null then
        select business_id into v_business from public.items where id = v_item;
      end if;
      perform pg_advisory_xact_lock(hashtextextended(coalesce(v_business::text, 'main'), 0));
    end if;

    select id into v_existing
      from public.stock_movements
     where source_type = coalesce(nullif(m->>'source_type', ''), 'adjustment')
       and source_id is not distinct from nullif(m->>'source_id', '')
       and item_id = v_item
       and source_line = coalesce(nullif(m->>'source_line', '')::integer, 0)
     limit 1;
    if v_existing is not null then
      select stock into v_stock from public.items where id = v_item;
      v_result := v_result || jsonb_build_object(
        'item_id', v_item, 'duplicate', true, 'new_stock', v_stock
      );
      continue;
    end if;

    if p_apply and v_qty < 0 then
      select * into v_target from public.items where id = v_item for update;
      if not found then
        raise exception 'Inventory item not found' using errcode = 'P0002';
      end if;
      if v_target.stock < 0 then
        raise exception 'Inventory item "%" already has a negative balance; correct it before selling',
          v_target.name using errcode = '22003';
      end if;

      v_need := abs(v_qty);
      v_available := greatest(coalesce(v_target.stock, 0), 0);
      v_destination_stock := v_available;
      v_deficit := greatest(0, v_need - v_available);

      if v_deficit > 0
         and coalesce((
           select c.enabled
             from public.stock_sharing_config c
            where c.business_id is not distinct from v_target.business_id
         ), true) then
        for v_mapping in
          select
            sm.*,
            case
              when sm.destination_item_id = v_item then sm.source_item_id
              else sm.destination_item_id
            end as resolved_source_item_id,
            case
              when sm.destination_item_id = v_item then sm.ratio
              else 1 / sm.ratio
            end as resolved_factor
          from public.stock_sharing_mappings sm
          where sm.business_id is not distinct from v_target.business_id
            and sm.active
            and (
              (
                sm.destination_item_id = v_item
                and sm.direction in ('source_to_destination', 'bidirectional')
              )
              or (
                sm.source_item_id = v_item
                and sm.direction in ('destination_to_source', 'bidirectional')
              )
            )
          order by sm.created_at, sm.id
        loop
          v_source_item := v_mapping.resolved_source_item_id;
          v_factor := v_mapping.resolved_factor;
          if v_source_item = v_item or v_factor <= 0 then continue; end if;

          select * into v_source
            from public.items
           where id = v_source_item
           for update;
          if not found or v_source.stock < 0 then continue; end if;
          v_source_available := greatest(coalesce(v_source.stock, 0), 0);
          if v_source_available <= 0 then continue; end if;

          select coalesce(u.discrete, false) into v_source_discrete
            from public.uoms u
           where u.id = v_source.base_uom_id
              or lower(u.code) = lower(v_source.base_unit)
           order by (u.id = v_source.base_uom_id) desc
           limit 1;
          v_source_discrete := coalesce(v_source_discrete, false);

          if v_source_discrete then
            v_source_take := ceil(v_deficit / v_factor);
          else
            v_source_take := v_deficit / v_factor;
          end if;
          v_source_take := least(v_source_available, greatest(v_source_take, 0));
          if v_source_take <= 0 then continue; end if;
          if v_source_discrete then
            v_source_take := floor(v_source_take);
          end if;
          v_destination_qty := v_source_take * v_factor;
          if v_destination_qty <= 0 then continue; end if;

          v_transfer_id := gen_random_uuid();
          v_source_cost := greatest(coalesce(v_source.cost, 0), 0);
          v_transfer_unit_cost := case
            when v_destination_qty <= 0 then 0
            else (v_destination_qty * v_source_cost) / v_destination_qty
          end;

          insert into public.stock_movements (
            business_id, branch_id, item_id, qty_base, unit_cost,
            source_type, source_id, source_line, occurred_at,
            actor_id, actor_name, reason
          ) values (
            v_target.business_id,
            nullif(m->>'branch_id', '')::uuid,
            v_source_item,
            -v_source_take,
            v_source_cost,
            'uom_transfer',
            v_transfer_id::text,
            0,
            coalesce(nullif(m->>'occurred_at', '')::timestamptz, now()),
            v_actor,
            nullif(m->>'actor_name', ''),
            format('UOM stock transfer for %s %s', coalesce(m->>'source_type', 'inventory'), coalesce(m->>'source_id', ''))
          );
          update public.items
             set stock = coalesce(stock, 0) - v_source_take,
                 updated_at = now()
           where id = v_source_item
           returning stock into v_new_stock;

          insert into public.stock_movements (
            business_id, branch_id, item_id, qty_base, unit_cost,
            source_type, source_id, source_line, occurred_at,
            actor_id, actor_name, reason
          ) values (
            v_target.business_id,
            nullif(m->>'branch_id', '')::uuid,
            v_item,
            v_destination_qty,
            v_transfer_unit_cost,
            'uom_transfer',
            v_transfer_id::text,
            1,
            coalesce(nullif(m->>'occurred_at', '')::timestamptz, now()),
            v_actor,
            nullif(m->>'actor_name', ''),
            format('UOM stock transfer for %s %s', coalesce(m->>'source_type', 'inventory'), coalesce(m->>'source_id', ''))
          );
          v_weighted_cost := case
            when v_destination_stock + v_destination_qty <= 0 then 0
            else (
              v_destination_stock * greatest(coalesce(v_target.cost, 0), 0)
              + v_destination_qty * v_transfer_unit_cost
            ) / (v_destination_stock + v_destination_qty)
          end;
          update public.items
             set stock = coalesce(stock, 0) + v_destination_qty,
                 cost = v_weighted_cost,
                 updated_at = now()
           where id = v_item
           returning stock into v_new_stock;
          v_destination_stock := v_destination_stock + v_destination_qty;
          v_target.stock := v_destination_stock;
          v_target.cost := v_weighted_cost;

          insert into public.stock_sharing_transfers (
            id, business_id, mapping_id,
            trigger_source_type, trigger_source_id, trigger_source_line,
            source_item_id, destination_item_id,
            source_qty, destination_qty,
            source_unit_cost, destination_unit_cost,
            actor_id, actor_name, reason
          ) values (
            v_transfer_id, v_target.business_id, v_mapping.id,
            coalesce(nullif(m->>'source_type', ''), 'adjustment'),
            nullif(m->>'source_id', ''),
            coalesce(nullif(m->>'source_line', '')::integer, 0),
            v_source_item, v_item,
            v_source_take, v_destination_qty,
            v_source_cost, v_transfer_unit_cost,
            nullif(m->>'actor_id', ''),
            nullif(m->>'actor_name', ''),
            format('Automatic stock substitution for %s', v_target.name)
          );

          v_deficit := greatest(0, v_deficit - v_destination_qty);
          if v_deficit <= 0 then exit; end if;
        end loop;
      end if;

      if v_deficit > 0.000000001 then
        raise exception 'Insufficient stock for "%" (% required, % available after mapped substitutions)',
          v_target.name, v_need, v_need - v_deficit using errcode = '22003';
      end if;
    end if;

    insert into public.stock_movements (
      business_id, branch_id, item_id, qty_base, unit_cost,
      source_type, source_id, source_line, occurred_at,
      actor_id, actor_name, reason, reversal_of
    ) values (
      coalesce(nullif(m->>'business_id', '')::uuid, v_business),
      nullif(m->>'branch_id', '')::uuid,
      v_item,
      v_qty,
      nullif(m->>'unit_cost', '')::numeric,
      coalesce(nullif(m->>'source_type', ''), 'adjustment'),
      nullif(m->>'source_id', ''),
      coalesce(nullif(m->>'source_line', '')::integer, 0),
      coalesce(nullif(m->>'occurred_at', '')::timestamptz, now()),
      v_actor,
      nullif(m->>'actor_name', ''),
      nullif(m->>'reason', ''),
      nullif(m->>'reversal_of', '')::uuid
    )
    on conflict (source_type, source_id, item_id, source_line) do nothing
    returning id into v_existing;

    if v_existing is null then
      select stock into v_stock from public.items where id = v_item;
      v_result := v_result || jsonb_build_object(
        'item_id', v_item, 'duplicate', true, 'new_stock', v_stock
      );
      continue;
    end if;

    if p_apply then
      update public.items
         set stock = coalesce(stock, 0) + v_qty,
             updated_at = now()
       where id = v_item
       returning stock into v_stock;
    else
      select stock into v_stock from public.items where id = v_item;
    end if;
    v_result := v_result || jsonb_build_object(
      'item_id', v_item, 'movement_id', v_existing, 'new_stock', v_stock
    );
  end loop;
  return jsonb_build_object('movements', v_result);
end;
$$;

grant execute on function public.post_stock_movements(jsonb, boolean) to authenticated;

notify pgrst, 'reload schema';

select
  pg_get_functiondef(
    'public.post_stock_movements(jsonb,boolean)'::regprocedure
  ) like '%v_actor%' as actor_cast_restored,
  pg_get_functiondef(
    'public.post_stock_movements(jsonb,boolean)'::regprocedure
  ) like '%uom_transfer%' as sharing_writer_present;
