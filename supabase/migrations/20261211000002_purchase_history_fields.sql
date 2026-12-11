-- Procurement history fields on the existing purchase-order source record.
-- No purchase-history table is introduced: history remains derived from
-- purchase_orders and its JSONB lines.

alter table public.purchase_orders
  add column if not exists payment_status text not null default 'unpaid',
  add column if not exists payment_method text,
  add column if not exists amount_paid numeric not null default 0,
  add column if not exists received_by text,
  add column if not exists received_by_name text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'purchase_orders_payment_status_check'
       and conrelid = 'public.purchase_orders'::regclass
  ) then
    alter table public.purchase_orders
      add constraint purchase_orders_payment_status_check
      check (payment_status in ('unpaid', 'partial', 'paid'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'purchase_orders_amount_paid_nonnegative'
       and conrelid = 'public.purchase_orders'::regclass
  ) then
    alter table public.purchase_orders
      add constraint purchase_orders_amount_paid_nonnegative
      check (amount_paid >= 0);
  end if;
end $$;

-- Normalize legacy rows without changing their historical totals.
update public.purchase_orders
   set payment_status = case
     when coalesce(amount_paid, 0) >= coalesce(total, 0) and coalesce(total, 0) > 0 then 'paid'
     when coalesce(amount_paid, 0) > 0 then 'partial'
     else 'unpaid'
   end
 where payment_status is null
    or payment_status not in ('unpaid', 'partial', 'paid');

-- Receiving already runs through one locked RPC. Capture the authenticated
-- receiver there so the history page does not infer a person from a later
-- catalog/profile state.
create or replace function public.receive_purchase_order(
  p_po_id uuid,
  p_lines jsonb,
  p_status text,
  p_received_at timestamptz,
  p_movements jsonb,
  p_cost_updates jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_po public.purchase_orders;
  v jsonb;
  v_item uuid;
  v_cost numeric;
  v_uid uuid := auth.uid();
  v_receiver_name text;
begin
  select * into v_po
    from public.purchase_orders
   where id = p_po_id
   for update;
  if not found then
    raise exception 'Purchase order not found' using errcode = 'P0002';
  end if;
  if v_po.business_id is not null and not public.is_member(v_po.business_id) then
    raise exception 'not a member of business %', v_po.business_id using errcode = '42501';
  end if;
  if v_po.status = 'received' then
    raise exception 'This purchase order was already fully received';
  end if;
  if not public.has_business_permission(v_po.business_id, 'po.receive') then
    raise exception 'po.receive permission required' using errcode = '42501';
  end if;

  select coalesce(display_name, username, email, 'Employee')
    into v_receiver_name
    from public.user_profiles
   where id = v_uid;

  perform set_config('app.receive_po_rpc', 'on', true);
  perform set_config('app.stock_internal', 'on', true);

  update public.purchase_orders
     set lines = p_lines,
         status = p_status,
         received_at = p_received_at,
         received_by = v_uid,
         received_by_name = coalesce(v_receiver_name, 'Employee'),
         updated_at = now()
   where id = p_po_id;

  for v in select value from jsonb_array_elements(coalesce(p_cost_updates, '[]'::jsonb)) loop
    v_item := nullif(v->>'item_id', '')::uuid;
    v_cost := nullif(v->>'cost', '')::numeric;
    if v_item is not null and v_cost is not null then
      update public.items
         set cost = v_cost, updated_at = now()
       where id = v_item
         and business_id is not distinct from v_po.business_id;
    end if;
  end loop;

  perform public.post_stock_movements(p_movements, true);
  return (select to_jsonb(p) from public.purchase_orders p where p.id = p_po_id);
end;
$$;

grant execute on function public.receive_purchase_order(
  uuid, jsonb, text, timestamptz, jsonb, jsonb
) to authenticated;

notify pgrst, 'reload schema';

select
  exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name = 'purchase_orders'
       and column_name = 'payment_status'
  ) as payment_fields_ready,
  exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name = 'purchase_orders'
       and column_name = 'received_by_name'
  ) as receiving_snapshot_ready;
