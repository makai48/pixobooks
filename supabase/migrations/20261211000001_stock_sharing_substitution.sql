-- Automatic, explicitly mapped UOM stock sharing.
--
-- A stock-sharing mapping is not a second balance. It authorizes one atomic
-- transfer between two existing inventory items when the authoritative stock
-- writer is about to issue more than the destination has.
--
-- `ratio` means destination base units per source base unit:
--   1 pack -> 20 sheets = source_item=pack, destination_item=sheet, ratio=20.
-- Only one hop is ever considered. This makes circular mappings and recursive
-- substitution impossible.

create table if not exists public.stock_sharing_config (
  business_id uuid primary key,
  enabled boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by text
);

create table if not exists public.stock_sharing_mappings (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  source_item_id uuid not null references public.items(id),
  destination_item_id uuid not null references public.items(id),
  ratio numeric not null check (ratio > 0),
  direction text not null default 'source_to_destination'
    check (direction in ('source_to_destination', 'destination_to_source', 'bidirectional')),
  active boolean not null default true,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint stock_sharing_mapping_distinct check (source_item_id <> destination_item_id),
  constraint stock_sharing_mapping_unique_pair
    unique (business_id, source_item_id, destination_item_id)
);

create index if not exists stock_sharing_mapping_destination_idx
  on public.stock_sharing_mappings (business_id, destination_item_id, active);
create index if not exists stock_sharing_mapping_source_idx
  on public.stock_sharing_mappings (business_id, source_item_id, active);

create table if not exists public.stock_sharing_transfers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  mapping_id uuid not null references public.stock_sharing_mappings(id),
  trigger_source_type text not null,
  trigger_source_id text,
  trigger_source_line integer not null default 0,
  source_item_id uuid not null references public.items(id),
  destination_item_id uuid not null references public.items(id),
  source_qty numeric not null check (source_qty > 0),
  destination_qty numeric not null check (destination_qty > 0),
  source_unit_cost numeric not null default 0,
  destination_unit_cost numeric not null default 0,
  actor_id text,
  actor_name text,
  reason text,
  created_at timestamptz not null default now()
);

create index if not exists stock_sharing_transfer_business_time_idx
  on public.stock_sharing_transfers (business_id, created_at desc);
create index if not exists stock_sharing_transfer_source_idx
  on public.stock_sharing_transfers (source_item_id, created_at desc);
create index if not exists stock_sharing_transfer_destination_idx
  on public.stock_sharing_transfers (destination_item_id, created_at desc);

alter table public.stock_sharing_config enable row level security;
alter table public.stock_sharing_mappings enable row level security;
alter table public.stock_sharing_transfers enable row level security;

drop policy if exists stock_sharing_config_read on public.stock_sharing_config;
drop policy if exists stock_sharing_config_insert on public.stock_sharing_config;
drop policy if exists stock_sharing_config_update on public.stock_sharing_config;
create policy stock_sharing_config_read on public.stock_sharing_config
  for select to authenticated using (public.is_member(business_id));
create policy stock_sharing_config_insert on public.stock_sharing_config
  for insert to authenticated
  with check (
    public.is_member(business_id)
    and (public.has_business_permission(business_id, 'inventory.edit')
      or public.has_business_permission(business_id, 'settings.units')
      or public.has_business_permission(business_id, 'settings.manage'))
  );
create policy stock_sharing_config_update on public.stock_sharing_config
  for update to authenticated
  using (
    public.is_member(business_id)
    and (public.has_business_permission(business_id, 'inventory.edit')
      or public.has_business_permission(business_id, 'settings.units')
      or public.has_business_permission(business_id, 'settings.manage'))
  )
  with check (
    public.is_member(business_id)
    and (public.has_business_permission(business_id, 'inventory.edit')
      or public.has_business_permission(business_id, 'settings.units')
      or public.has_business_permission(business_id, 'settings.manage'))
  );

drop policy if exists stock_sharing_mapping_read on public.stock_sharing_mappings;
drop policy if exists stock_sharing_mapping_insert on public.stock_sharing_mappings;
drop policy if exists stock_sharing_mapping_update on public.stock_sharing_mappings;
drop policy if exists stock_sharing_mapping_delete on public.stock_sharing_mappings;
create policy stock_sharing_mapping_read on public.stock_sharing_mappings
  for select to authenticated using (public.is_member(business_id));
create policy stock_sharing_mapping_insert on public.stock_sharing_mappings
  for insert to authenticated
  with check (
    public.is_member(business_id)
    and (public.has_business_permission(business_id, 'inventory.edit')
      or public.has_business_permission(business_id, 'settings.units')
      or public.has_business_permission(business_id, 'settings.manage'))
  );
create policy stock_sharing_mapping_update on public.stock_sharing_mappings
  for update to authenticated
  using (
    public.is_member(business_id)
    and (public.has_business_permission(business_id, 'inventory.edit')
      or public.has_business_permission(business_id, 'settings.units')
      or public.has_business_permission(business_id, 'settings.manage'))
  )
  with check (
    public.is_member(business_id)
    and (public.has_business_permission(business_id, 'inventory.edit')
      or public.has_business_permission(business_id, 'settings.units')
      or public.has_business_permission(business_id, 'settings.manage'))
  );
create policy stock_sharing_mapping_delete on public.stock_sharing_mappings
  for delete to authenticated
  using (
    public.is_member(business_id)
    and (public.has_business_permission(business_id, 'inventory.edit')
      or public.has_business_permission(business_id, 'settings.units')
      or public.has_business_permission(business_id, 'settings.manage'))
  );

drop policy if exists stock_sharing_transfer_read on public.stock_sharing_transfers;
create policy stock_sharing_transfer_read on public.stock_sharing_transfers
  for select to authenticated using (public.is_member(business_id));
grant select on public.stock_sharing_config, public.stock_sharing_mappings,
  public.stock_sharing_transfers to authenticated;
grant insert, update on public.stock_sharing_config to authenticated;
grant insert, update, delete on public.stock_sharing_mappings to authenticated;
revoke insert, update, delete on public.stock_sharing_transfers from anon, authenticated;

-- A mapping cannot cross businesses, point at a service/kit, or be created
-- from a client that bypasses the RLS permission. This trigger is also used by
-- the security-definer sale writer, so it remains a database invariant.
create or replace function public.guard_stock_sharing_mapping()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_source public.items;
  v_destination public.items;
begin
  select * into v_source from public.items where id = new.source_item_id;
  select * into v_destination from public.items where id = new.destination_item_id;
  if not found or v_source.id is null or v_destination.id is null then
    raise exception 'Both stock-sharing items must exist' using errcode = 'P0002';
  end if;
  if v_source.business_id is distinct from new.business_id
     or v_destination.business_id is distinct from new.business_id then
    raise exception 'Stock-sharing items must belong to the mapping business'
      using errcode = '42501';
  end if;
  if exists (
    select 1
      from public.stock_sharing_mappings sm
     where sm.business_id = new.business_id
       and sm.source_item_id = new.destination_item_id
       and sm.destination_item_id = new.source_item_id
       and sm.id <> new.id
  ) then
    raise exception 'Reverse mapping already exists; use one bidirectional mapping instead'
      using errcode = '23505';
  end if;
  if to_jsonb(v_source)->>'product_category' in ('service', 'kit')
     or to_jsonb(v_destination)->>'product_category' in ('service', 'kit') then
    raise exception 'Services and kits cannot participate in stock sharing'
      using errcode = '22023';
  end if;
  new.updated_at := now();
  return new;
end;
$$;
drop trigger if exists stock_sharing_mapping_guard on public.stock_sharing_mappings;
create trigger stock_sharing_mapping_guard
before insert or update on public.stock_sharing_mappings
for each row execute function public.guard_stock_sharing_mapping();

-- No future writer may leave the cached on-hand balance below zero. Existing
-- legacy negatives are not silently rewritten; the owner can correct them
-- through the normal stock-take flow.
create or replace function public.guard_nonnegative_item_stock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.stock < 0 then
    raise exception 'Inventory stock cannot be negative; configure an active stock-sharing mapping or correct the stock first'
      using errcode = '22003';
  end if;
  return new;
end;
$$;
drop trigger if exists item_nonnegative_stock_guard on public.items;
create trigger item_nonnegative_stock_guard
before insert or update on public.items
for each row execute function public.guard_nonnegative_item_stock();

-- Extend the ledger source contract without weakening its other source types.
do $$
declare r record;
begin
  for r in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'public.stock_movements'::regclass
       and pg_get_constraintdef(c.oid) like '%source_type%'
  loop
    execute format('alter table public.stock_movements drop constraint %I', r.conname);
  end loop;
end $$;
alter table public.stock_movements
  add constraint stock_movements_source_type_check check (
    source_type in (
      'sale', 'sale_void', 'po_receipt', 'po_return',
      'adjustment', 'stocktake', 'opening', 'uom_transfer'
    )
  );

-- Replace the generic writer. Sale/BOM/kit issues already arrive here as a
-- signed movement list, so this is the single enforcement point for every
-- authoritative consumption path.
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
            nullif(m->>'actor_id', ''),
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
            nullif(m->>'actor_id', ''),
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
      nullif(m->>'actor_id', ''),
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
  to_regclass('public.stock_sharing_mappings') is not null as mappings_ready,
  to_regclass('public.stock_sharing_transfers') is not null as history_ready,
  exists (
    select 1 from pg_trigger
     where tgname = 'item_nonnegative_stock_guard'
       and tgrelid = 'public.items'::regclass
  ) as nonnegative_guard_ready;
