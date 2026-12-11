-- Purchase settlements: cash / bank / mobile money / supplier credit.
--
-- This is the missing Accounts-Payable layer behind purchase orders. It does
-- not duplicate purchases: a PO stays the purchase document, and this ledger
-- records what was paid and what is still owed for it.
--
-- Design rules
--   * supplier_ledger_entries is signed: + = liability created, - = reduced.
--   * payment_channel_entries is signed: - = money left the channel.
--   * Every write goes through one security-definer RPC; the tables are
--     read-only to clients.
--   * Receiving still runs through public.receive_purchase_order inside the
--     same transaction, so stock, cost, settlement and liability commit or
--     roll back together.
--   * operation_id makes a retried settlement idempotent per business.
--
-- Idempotent: safe to re-run.

create table if not exists public.payment_channels (
  id uuid primary key default gen_random_uuid(),
  business_id uuid,
  code text not null,
  name text not null,
  kind text not null default 'other'
    check (kind in ('cash', 'bank', 'mobile_money', 'other')),
  opening_balance numeric not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists payment_channels_business_code_uidx
  on public.payment_channels (
    coalesce(business_id, '00000000-0000-0000-0000-000000000000'::uuid), code
  );

create table if not exists public.payment_channel_entries (
  id uuid primary key default gen_random_uuid(),
  business_id uuid,
  channel_id uuid not null references public.payment_channels(id),
  amount numeric not null,
  reference text,
  supplier_entry_id uuid,
  actor_id text,
  actor_name text,
  operation_id text,
  created_at timestamptz not null default now()
);
create index if not exists payment_channel_entry_channel_idx
  on public.payment_channel_entries (channel_id, created_at desc);
create unique index if not exists payment_channel_entry_op_uidx
  on public.payment_channel_entries (
    coalesce(business_id, '00000000-0000-0000-0000-000000000000'::uuid), operation_id
  ) where operation_id is not null;

create table if not exists public.supplier_ledger_entries (
  id uuid primary key default gen_random_uuid(),
  business_id uuid,
  supplier_id uuid,
  supplier_name text not null,
  entry_type text not null
    check (entry_type in ('purchase', 'payment', 'credit_note', 'return', 'adjustment', 'opening')),
  purchase_order_id uuid,
  reference text,
  description text,
  amount numeric not null,
  due_date date,
  payment_channel text,
  actor_id text,
  actor_name text,
  operation_id text,
  created_at timestamptz not null default now()
);
create index if not exists supplier_ledger_supplier_idx
  on public.supplier_ledger_entries (business_id, supplier_id, created_at);
create index if not exists supplier_ledger_po_idx
  on public.supplier_ledger_entries (purchase_order_id);
create unique index if not exists supplier_ledger_op_uidx
  on public.supplier_ledger_entries (
    coalesce(business_id, '00000000-0000-0000-0000-000000000000'::uuid), operation_id
  ) where operation_id is not null;

create table if not exists public.supplier_payment_allocations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid,
  payment_entry_id uuid not null references public.supplier_ledger_entries(id) on delete cascade,
  purchase_entry_id uuid not null references public.supplier_ledger_entries(id) on delete cascade,
  amount numeric not null check (amount > 0),
  created_at timestamptz not null default now(),
  unique (payment_entry_id, purchase_entry_id)
);
create index if not exists supplier_allocation_purchase_idx
  on public.supplier_payment_allocations (purchase_entry_id);

alter table public.payment_channels enable row level security;
alter table public.payment_channel_entries enable row level security;
alter table public.supplier_ledger_entries enable row level security;
alter table public.supplier_payment_allocations enable row level security;

drop policy if exists payment_channels_read on public.payment_channels;
create policy payment_channels_read on public.payment_channels
  for select to authenticated
  using (business_id is null or public.is_member(business_id));

drop policy if exists payment_channel_entries_read on public.payment_channel_entries;
create policy payment_channel_entries_read on public.payment_channel_entries
  for select to authenticated
  using (business_id is null or public.is_member(business_id));

drop policy if exists supplier_ledger_read on public.supplier_ledger_entries;
create policy supplier_ledger_read on public.supplier_ledger_entries
  for select to authenticated
  using (business_id is null or public.is_member(business_id));

drop policy if exists supplier_allocations_read on public.supplier_payment_allocations;
create policy supplier_allocations_read on public.supplier_payment_allocations
  for select to authenticated
  using (business_id is null or public.is_member(business_id));

grant select on public.payment_channels, public.payment_channel_entries,
  public.supplier_ledger_entries, public.supplier_payment_allocations
  to authenticated;
revoke insert, update, delete on public.payment_channels,
  public.payment_channel_entries, public.supplier_ledger_entries,
  public.supplier_payment_allocations from anon, authenticated;

-- The three standard channels exist for every business. Cash and bank carry
-- an admin-set opening balance because this app derives the till and bank
-- statement elsewhere; the Creditors screen shows those reference figures so
-- the opening balance can be reconciled instead of guessed.
create or replace function public.ensure_payment_channels(p_business uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_business is null or auth.uid() is null or not public.is_member(p_business) then
    raise exception 'business membership required' using errcode = '42501';
  end if;
  insert into public.payment_channels (business_id, code, name, kind)
  select p_business, v.code, v.name, v.kind
    from (values
      ('cash', 'Cash / Till', 'cash'),
      ('bank', 'Bank Account', 'bank'),
      ('mobile_money', 'Mobile Money', 'mobile_money')
    ) as v(code, name, kind)
  on conflict do nothing;
end;
$$;

revoke all on function public.ensure_payment_channels(uuid) from public, anon;
revoke execute on function public.ensure_payment_channels(uuid) from authenticated;

create or replace function public.create_payment_channel(
  p_business uuid,
  p_code text,
  p_name text,
  p_kind text default 'other',
  p_opening_balance numeric default 0
)
returns public.payment_channels
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.payment_channels;
  v_code text := lower(btrim(coalesce(p_code, '')));
begin
  if auth.uid() is null or p_business is null or not public.is_member(p_business) then
    raise exception 'business membership required' using errcode = '42501';
  end if;
  if not public.has_business_permission(p_business, 'settings.manage') then
    raise exception 'settings.manage permission required' using errcode = '42501';
  end if;
  if v_code = '' or btrim(coalesce(p_name, '')) = '' then
    raise exception 'Payment channel code and name are required' using errcode = '22023';
  end if;
  if p_kind not in ('cash', 'bank', 'mobile_money', 'other') then
    raise exception 'Unsupported payment channel kind' using errcode = '22023';
  end if;
  if coalesce(p_opening_balance, 0) < 0 then
    raise exception 'Opening balance cannot be negative' using errcode = '22003';
  end if;
  insert into public.payment_channels (
    business_id, code, name, kind, opening_balance
  ) values (
    p_business, v_code, btrim(p_name), p_kind, coalesce(p_opening_balance, 0)
  )
  returning * into v_row;
  return v_row;
exception
  when unique_violation then
    raise exception 'A payment channel with this code already exists'
      using errcode = '23505';
end;
$$;

revoke all on function public.create_payment_channel(uuid, text, text, text, numeric)
  from public, anon;
grant execute on function public.create_payment_channel(uuid, text, text, text, numeric)
  to authenticated;

do $$
begin
  insert into public.payment_channels (business_id, code, name, kind)
  select distinct i.business_id, v.code, v.name, v.kind
    from public.items i
    cross join (values
      ('cash', 'Cash / Till', 'cash'),
      ('bank', 'Bank Account', 'bank'),
      ('mobile_money', 'Mobile Money', 'mobile_money')
    ) as v(code, name, kind)
   where i.business_id is not null
  on conflict do nothing;
exception when others then
  raise warning 'Could not seed payment channels: %', sqlerrm;
end $$;

create or replace function public.payment_channel_balance(p_channel_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(c.opening_balance, 0)
       + case
           when c.kind = 'cash' then
             coalesce((
               select sum(sp.amount)
                 from public.sale_payments sp
                where sp.business_id is not distinct from c.business_id
                  and sp.payment_method = 'cash'
             ), 0)
             + coalesce((
               select sum(s.amount_paid)
                 from public.sales s
                where s.business_id is not distinct from c.business_id
                  and s.payment_method in ('cash', 'partial')
                  and s.voided_at is null
                  and not exists (
                    select 1 from public.sale_payments sp
                     where sp.sale_id = s.id
                  )
             ), 0)
             - coalesce((
               select sum(e.amount)
                 from public.expenses e
                where e.business_id is not distinct from c.business_id
                  and e.payment_method = 'cash'
             ), 0)
             - coalesce((
               select sum(d.amount)
                 from public.bank_deposits d
                where d.business_id is not distinct from c.business_id
             ), 0)
           when c.kind = 'bank' then
             coalesce((
               select sum(d.amount)
                 from public.bank_deposits d
                where d.business_id is not distinct from c.business_id
             ), 0)
           else 0
         end
       + coalesce((select sum(e.amount) from public.payment_channel_entries e
                    where e.channel_id = c.id), 0)
    from public.payment_channels c
   where c.id = p_channel_id;
$$;

revoke all on function public.payment_channel_balance(uuid) from public, anon, authenticated;

create or replace function public.supplier_balance(
  p_business uuid,
  p_supplier_id uuid,
  p_supplier_name text default null
)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(e.amount), 0)
    from public.supplier_ledger_entries e
   where e.business_id is not distinct from p_business
     and (
       (p_supplier_id is not null and e.supplier_id = p_supplier_id)
       or (
         p_supplier_id is null
         and e.supplier_id is null
         and e.supplier_name is not distinct from p_supplier_name
       )
     );
$$;

revoke all on function public.supplier_balance(uuid, uuid, text)
  from public, anon, authenticated;

-- How much of a purchase is still unpaid.
create or replace function public.supplier_purchase_outstanding(p_purchase_entry uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select greatest(0, coalesce(e.amount, 0)
    - coalesce((select sum(a.amount) from public.supplier_payment_allocations a
                 where a.purchase_entry_id = e.id), 0))
    from public.supplier_ledger_entries e
   where e.id = p_purchase_entry;
$$;

revoke all on function public.supplier_purchase_outstanding(uuid)
  from public, anon, authenticated;

-- Atomic receiving + settlement.
--
-- p_settlement:
--   { supplier_id?, supplier_name, payable, due_date?, terms_days?,
--     allocations: [{ channel_id, amount }], operation_id, notes? }
--
-- The received quantity may be partial. Only the value delivered by THIS
-- receipt is settled (the client derives it from the receipt deltas); the
-- server validates it against the PO total and the allocation sum.
create or replace function public.receive_purchase_order_settled(
  p_po_id uuid,
  p_lines jsonb,
  p_status text,
  p_received_at timestamptz,
  p_movements jsonb,
  p_cost_updates jsonb,
  p_settlement jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_po public.purchase_orders;
  v_settlement jsonb := coalesce(p_settlement, '{}'::jsonb);
  v_op text := nullif(btrim(coalesce(v_settlement->>'operation_id', '')), '');
  v_existing uuid;
  v_payable numeric := coalesce(nullif(v_settlement->>'payable', '')::numeric, 0);
  v_receipt_subtotal numeric := 0;
  v_expected_payable numeric := 0;
  v_supplier_id uuid := nullif(v_settlement->>'supplier_id', '')::uuid;
  v_supplier_name text := nullif(btrim(coalesce(v_settlement->>'supplier_name', '')), '');
  v_alloc jsonb := coalesce(v_settlement->'allocations', '[]'::jsonb);
  v_row jsonb;
  v_channel public.payment_channels;
  v_amount numeric;
  v_alloc_total numeric := 0;
  v_credit numeric;
  v_balance numeric;
  v_purchase_entry uuid;
  v_payment_entry uuid;
  v_new_paid numeric;
  v_payment_method text;
  v_due date;
  v_actor_name text;
  v_payment_entries uuid[] := '{}';
  v_channel_ids uuid[] := '{}';
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select * into v_po from public.purchase_orders where id = p_po_id for update;
  if not found then
    raise exception 'Purchase order not found' using errcode = 'P0002';
  end if;
  if v_po.business_id is not null and not public.is_member(v_po.business_id) then
    raise exception 'not a member of business %', v_po.business_id using errcode = '42501';
  end if;
  if not public.has_business_permission(v_po.business_id, 'po.receive') then
    raise exception 'po.receive permission required' using errcode = '42501';
  end if;
  if v_op is null then
    raise exception 'Settlement operation id is required' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(
    hashtextextended(
      coalesce(v_po.business_id::text, 'main') || ':supplier-settlement',
      0
    )
  );

  -- A retried call returns the committed result instead of posting twice.
  select id into v_existing
   from public.supplier_ledger_entries
   where business_id is not distinct from v_po.business_id
     and operation_id = v_op || ':purchase'
   limit 1;
  if v_existing is not null then
    return jsonb_build_object('duplicate', true, 'entry_id', v_existing);
  end if;

  if v_payable <= 0 then
    raise exception 'Settlement amount must be positive' using errcode = '22023';
  end if;
  if v_payable > coalesce(v_po.total, 0) + 0.01 then
    raise exception 'Settlement exceeds the purchase order total'
      using errcode = '22003';
  end if;
  for v_row in
    select value from jsonb_array_elements(coalesce(p_movements, '[]'::jsonb))
  loop
    if coalesce(nullif(v_row->>'qty_base', '')::numeric, 0) > 0
       and coalesce(nullif(v_row->>'source_type', ''), 'po_receipt') = 'po_receipt' then
      v_receipt_subtotal := v_receipt_subtotal
        + coalesce(nullif(v_row->>'qty_base', '')::numeric, 0)
        * coalesce(nullif(v_row->>'unit_cost', '')::numeric, 0);
    end if;
  end loop;
  v_expected_payable := v_receipt_subtotal
    + case
        when coalesce(v_po.subtotal, 0) > 0
          then coalesce(v_po.tax, 0) * v_receipt_subtotal / v_po.subtotal
        else 0
      end;
  if abs(v_payable - v_expected_payable) > 0.01 then
    raise exception 'Settlement amount does not match the value of this receipt (% expected, % supplied)',
      round(v_expected_payable, 2), round(v_payable, 2)
      using errcode = '22003';
  end if;
  if v_supplier_id is not null and not exists (
    select 1 from public.suppliers s
     where s.id = v_supplier_id
       and s.business_id is not distinct from v_po.business_id
  ) then
    raise exception 'Supplier does not belong to this business' using errcode = '42501';
  end if;

  select coalesce(display_name, username, email, 'Employee')
    into v_actor_name
    from public.user_profiles
   where id = v_uid;

  perform public.ensure_payment_channels(v_po.business_id);

  -- Every channel allocation must be funded NOW; the channel row is locked so
  -- two tills cannot spend the same balance.
  for v_row in select value from jsonb_array_elements(v_alloc) loop
    v_amount := coalesce(nullif(v_row->>'amount', '')::numeric, 0);
    if v_amount <= 0 then
      raise exception 'An allocation must be greater than zero' using errcode = '22023';
    end if;
    select * into v_channel
      from public.payment_channels
     where id = nullif(v_row->>'channel_id', '')::uuid
       and business_id is not distinct from v_po.business_id
     for update;
    if not found then
      raise exception 'Payment channel not found' using errcode = 'P0002';
    end if;
    if not v_channel.active then
      raise exception 'Payment channel "%" is inactive', v_channel.name
        using errcode = '22023';
    end if;
    if v_channel.id = any(v_channel_ids) then
      raise exception 'Each payment channel can appear once; combine its amounts'
        using errcode = '22023';
    end if;
    v_channel_ids := v_channel_ids || v_channel.id;
    v_balance := public.payment_channel_balance(v_channel.id);
    if v_balance + 0.005 < v_amount then
      raise exception 'Insufficient funds in %: % available, % requested',
        v_channel.name, round(v_balance, 2), round(v_amount, 2)
        using errcode = '22003';
    end if;
    v_alloc_total := v_alloc_total + v_amount;
  end loop;

  v_credit := v_payable - v_alloc_total;
  if v_credit < -0.005 then
    raise exception 'Payments exceed the amount payable' using errcode = '22003';
  end if;
  if v_credit > 0.005 then
    if v_supplier_id is null then
      raise exception 'A valid supplier account is required for the credit portion'
        using errcode = '22023';
    end if;
  end if;
  if v_supplier_name is null then
    v_supplier_name := v_po.vendor;
  end if;

  v_due := case
    when nullif(v_settlement->>'due_date', '') is not null
      then (v_settlement->>'due_date')::date
    when nullif(v_settlement->>'terms_days', '') is not null
      then current_date + (v_settlement->>'terms_days')::integer
    else null
  end;

  -- Stock, cost and PO state: the existing authoritative writer, nested in
  -- this transaction. Any failure below rolls the receipt back too.
  perform set_config('app.receive_settled_rpc', 'on', true);
  perform public.receive_purchase_order(
    p_po_id, p_lines, p_status, p_received_at, p_movements, p_cost_updates
  );

  v_new_paid := coalesce(v_po.amount_paid, 0) + v_alloc_total;
  v_payment_method := case
    when v_alloc_total <= 0 then 'credit'
    when jsonb_array_length(v_alloc) = 1 then
      coalesce(
        (
          select c.code
            from public.payment_channels c
           where c.id = nullif(v_alloc->0->>'channel_id', '')::uuid
        ),
        'channel'
      )
    else 'mixed'
  end;
  update public.purchase_orders
     set amount_paid = v_new_paid,
         payment_status = case
           when v_new_paid >= coalesce(total, 0) - 0.01 then 'paid'
           when v_new_paid > 0 then 'partial'
           else 'unpaid'
         end,
         payment_method = v_payment_method,
         updated_at = now()
   where id = v_po.id;

  insert into public.supplier_ledger_entries (
    business_id, supplier_id, supplier_name, entry_type, purchase_order_id,
    reference, description, amount, due_date, actor_id, actor_name,
    operation_id
  ) values (
    v_po.business_id, v_supplier_id, v_supplier_name, 'purchase', v_po.id,
    v_po.number,
    coalesce(nullif(v_settlement->>'notes', ''), 'Goods received on ' || v_po.number),
    v_payable, v_due, v_uid::text, v_actor_name, v_op || ':purchase'
  )
  returning id into v_purchase_entry;

  for v_row in select value from jsonb_array_elements(v_alloc) loop
    v_amount := (v_row->>'amount')::numeric;
    select * into v_channel
      from public.payment_channels
     where id = (v_row->>'channel_id')::uuid;
    insert into public.supplier_ledger_entries (
      business_id, supplier_id, supplier_name, entry_type, purchase_order_id,
      reference, description, amount, payment_channel, actor_id, actor_name,
      operation_id
    ) values (
      v_po.business_id, v_supplier_id, v_supplier_name, 'payment', v_po.id,
      v_po.number, 'Paid by ' || v_channel.name,
      -v_amount, v_channel.code, v_uid::text, v_actor_name,
      v_op || ':pay:' || v_channel.id::text
    )
    returning id into v_payment_entry;
    v_payment_entries := v_payment_entries || v_payment_entry;

    insert into public.payment_channel_entries (
      business_id, channel_id, amount, reference, supplier_entry_id,
      actor_id, actor_name, operation_id
    ) values (
      v_po.business_id, v_channel.id, -v_amount, v_po.number, v_payment_entry,
      v_uid::text, v_actor_name, v_op || ':channel:' || v_channel.id::text
    );

    insert into public.supplier_payment_allocations (
      business_id, payment_entry_id, purchase_entry_id, amount
    ) values (
      v_po.business_id, v_payment_entry, v_purchase_entry, v_amount
    );
  end loop;

  return jsonb_build_object(
    'duplicate', false,
    'purchase_entry_id', v_purchase_entry,
    'payment_entry_ids', to_jsonb(v_payment_entries),
    'credit', greatest(0, v_credit),
    'supplier_balance', public.supplier_balance(v_po.business_id, v_supplier_id, v_supplier_name)
  );
end;
$$;

grant execute on function public.receive_purchase_order_settled(
  uuid, jsonb, text, timestamptz, jsonb, jsonb, jsonb
) to authenticated;

-- Subsequent creditor settlement.
--
-- p_payment:
--   { supplier_id, supplier_name, channel_id, amount, reference,
--     operation_id, oldest_first?, advance?, allocations?: [{purchase_entry_id, amount}] }
create or replace function public.settle_supplier_payment(p_payment jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_business uuid := nullif(p_payment->>'business_id', '')::uuid;
  v_supplier uuid := nullif(p_payment->>'supplier_id', '')::uuid;
  v_supplier_name text := nullif(btrim(coalesce(p_payment->>'supplier_name', '')), '');
  v_channel public.payment_channels;
  v_amount numeric := coalesce(nullif(p_payment->>'amount', '')::numeric, 0);
  v_op text := nullif(btrim(coalesce(p_payment->>'operation_id', '')), '');
  v_balance numeric;
  v_supplier_balance numeric;
  v_entry uuid;
  v_channel_entry uuid;
  v_row jsonb;
  v_alloc_amount numeric;
  v_alloc_total numeric := 0;
  v_remaining numeric;
  v_outstanding numeric;
  v_purchase_row public.supplier_ledger_entries;
  v_actor_name text;
  v_oldest boolean := coalesce((p_payment->>'oldest_first')::boolean, false);
  v_advance boolean := coalesce((p_payment->>'advance')::boolean, false);
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_business is null then
    if (select count(*) from public.business_members where user_id = v_uid) = 1 then
      select business_id into v_business
        from public.business_members
       where user_id = v_uid
       order by created_at
       limit 1;
    else
      raise exception 'business_id is required for this payment'
        using errcode = '42501';
    end if;
  end if;
  if v_business is not null and not public.is_member(v_business) then
    raise exception 'not a member of business %', v_business using errcode = '42501';
  end if;
  if not (
    public.has_business_permission(v_business, 'po.manage')
    or public.has_business_permission(v_business, 'finance.manage')
  ) then
    raise exception 'po.manage or finance.manage permission required'
      using errcode = '42501';
  end if;
  if v_supplier is null then
    raise exception 'Supplier is required' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.suppliers s
     where s.id = v_supplier
       and s.business_id is not distinct from v_business
  ) then
    raise exception 'Supplier does not belong to this business' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(
    hashtextextended(
      coalesce(v_business::text, 'main') || ':supplier:' || v_supplier::text,
      0
    )
  );
  if v_amount <= 0 then
    raise exception 'Payment amount must be positive' using errcode = '22023';
  end if;
  if v_op is null then
    raise exception 'Payment operation id is required' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.supplier_ledger_entries
     where business_id is not distinct from v_business and operation_id = v_op
  ) then
    return jsonb_build_object('duplicate', true);
  end if;

  select coalesce(display_name, username, email, 'Employee')
    into v_actor_name from public.user_profiles where id = v_uid;

  perform public.ensure_payment_channels(v_business);

  select * into v_channel
    from public.payment_channels
   where id = nullif(p_payment->>'channel_id', '')::uuid
     and business_id is not distinct from v_business
   for update;
  if not found or not v_channel.active then
    raise exception 'Choose an active payment channel' using errcode = '22023';
  end if;
  v_balance := public.payment_channel_balance(v_channel.id);
  if v_balance + 0.005 < v_amount then
    raise exception 'Insufficient funds in %: % available, % requested',
      v_channel.name, round(v_balance, 2), round(v_amount, 2)
      using errcode = '22003';
  end if;

  v_supplier_balance := public.supplier_balance(v_business, v_supplier, v_supplier_name);
  if v_amount > v_supplier_balance + 0.005 and not v_advance then
    raise exception 'Payment exceeds the supplier balance (%) - record an advance explicitly',
      round(v_supplier_balance, 2) using errcode = '22003';
  end if;

  insert into public.supplier_ledger_entries (
    business_id, supplier_id, supplier_name, entry_type, reference,
    description, amount, payment_channel, actor_id, actor_name, operation_id
  ) values (
    v_business, v_supplier, coalesce(v_supplier_name, 'Supplier'), 'payment',
    nullif(p_payment->>'reference', ''),
    case
      when v_advance and v_amount > v_supplier_balance then 'Supplier advance'
      else 'Supplier payment'
    end,
    -v_amount, v_channel.code, v_uid::text, v_actor_name, v_op
  )
  returning id into v_entry;

  insert into public.payment_channel_entries (
    business_id, channel_id, amount, reference, supplier_entry_id,
    actor_id, actor_name, operation_id
  ) values (
    v_business, v_channel.id, -v_amount, nullif(p_payment->>'reference', ''),
    v_entry, v_uid::text, v_actor_name, v_op || ':channel'
  )
  returning id into v_channel_entry;

  -- Explicit allocations first.
  for v_row in select value from jsonb_array_elements(coalesce(p_payment->'allocations', '[]'::jsonb)) loop
    v_alloc_amount := coalesce(nullif(v_row->>'amount', '')::numeric, 0);
    if v_alloc_amount <= 0 then continue; end if;
    select * into v_purchase_row
      from public.supplier_ledger_entries
     where id = nullif(v_row->>'purchase_entry_id', '')::uuid
       and business_id is not distinct from v_business
       and supplier_id = v_supplier
       and entry_type = 'purchase'
     for update;
    if not found then
      raise exception 'Purchase allocation does not belong to this supplier'
        using errcode = '42501';
    end if;
    v_outstanding := public.supplier_purchase_outstanding(
      v_purchase_row.id
    );
    if v_alloc_amount > v_outstanding + 0.005 then
      raise exception 'Allocation exceeds the purchase outstanding balance'
        using errcode = '22003';
    end if;
    insert into public.supplier_payment_allocations (
      business_id, payment_entry_id, purchase_entry_id, amount
    ) values (
      v_business, v_entry, (v_row->>'purchase_entry_id')::uuid, v_alloc_amount
    )
    on conflict (payment_entry_id, purchase_entry_id)
    do update set amount = public.supplier_payment_allocations.amount + excluded.amount;
    v_alloc_total := v_alloc_total + v_alloc_amount;
  end loop;
  if v_alloc_total > v_amount + 0.005 then
    raise exception 'Allocations exceed the payment amount' using errcode = '22003';
  end if;

  -- Then oldest-due-first for the rest, when asked.
  v_remaining := v_amount - v_alloc_total;
  if v_oldest and v_remaining > 0.005 then
    for v_row in
      select jsonb_build_object(
        'purchase_entry_id', e.id,
        'outstanding', public.supplier_purchase_outstanding(e.id)
      )
        from public.supplier_ledger_entries e
       where e.business_id is not distinct from v_business
         and e.supplier_id = v_supplier
         and e.entry_type = 'purchase'
         and public.supplier_purchase_outstanding(e.id) > 0.005
       order by coalesce(e.due_date, e.created_at::date), e.created_at, e.id
    loop
      exit when v_remaining <= 0.005;
      v_alloc_amount := least(v_remaining, (v_row->>'outstanding')::numeric);
      insert into public.supplier_payment_allocations (
        business_id, payment_entry_id, purchase_entry_id, amount
      ) values (
        v_business, v_entry, (v_row->>'purchase_entry_id')::uuid, v_alloc_amount
      )
      on conflict (payment_entry_id, purchase_entry_id)
      do update set amount = public.supplier_payment_allocations.amount + excluded.amount;
      v_remaining := v_remaining - v_alloc_amount;
    end loop;
  end if;
  if v_remaining > 0.005 and not v_advance then
    raise exception 'Payment must be allocated to supplier purchases, or explicitly marked as an advance'
      using errcode = '22003';
  end if;

  return jsonb_build_object(
    'duplicate', false,
    'entry_id', v_entry,
    'channel_entry_id', v_channel_entry,
    'supplier_balance', public.supplier_balance(v_business, v_supplier, v_supplier_name),
    'channel_balance', public.payment_channel_balance(v_channel.id)
  );
end;
$$;

grant execute on function public.settle_supplier_payment(jsonb) to authenticated;

-- Credit note / return / adjustment against a supplier account.
--
-- p_note:
--   { supplier_id, supplier_name, business_id?, amount, entry_type?,
--     purchase_order_id?, purchase_entry_id?, reference, reason,
--     operation_id }
create or replace function public.record_supplier_credit_note(p_note jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_business uuid := nullif(p_note->>'business_id', '')::uuid;
  v_supplier uuid := nullif(p_note->>'supplier_id', '')::uuid;
  v_supplier_name text := nullif(btrim(coalesce(p_note->>'supplier_name', '')), '');
  v_amount numeric := coalesce(nullif(p_note->>'amount', '')::numeric, 0);
  v_type text := coalesce(nullif(p_note->>'entry_type', ''), 'credit_note');
  v_op text := nullif(btrim(coalesce(p_note->>'operation_id', '')), '');
  v_entry uuid;
  v_purchase uuid := nullif(p_note->>'purchase_entry_id', '')::uuid;
  v_outstanding numeric;
  v_purchase_row public.supplier_ledger_entries;
  v_actor_name text;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_business is null then
    if (select count(*) from public.business_members where user_id = v_uid) = 1 then
      select business_id into v_business
        from public.business_members
       where user_id = v_uid
       order by created_at
       limit 1;
    else
      raise exception 'business_id is required for this supplier note'
        using errcode = '42501';
    end if;
  end if;
  if v_business is not null and not public.is_member(v_business) then
    raise exception 'not a member of business %', v_business using errcode = '42501';
  end if;
  if not (
    public.has_business_permission(v_business, 'po.manage')
    or public.has_business_permission(v_business, 'finance.manage')
  ) then
    raise exception 'po.manage or finance.manage permission required'
      using errcode = '42501';
  end if;
  if v_supplier is null then
    raise exception 'Supplier is required' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.suppliers s
     where s.id = v_supplier
       and s.business_id is not distinct from v_business
  ) then
    raise exception 'Supplier does not belong to this business' using errcode = '42501';
  end if;
  if v_amount <= 0 then
    raise exception 'Credit note amount must be positive' using errcode = '22023';
  end if;
  if v_type not in ('credit_note', 'return', 'adjustment') then
    raise exception 'Unsupported supplier entry type' using errcode = '22023';
  end if;
  if v_op is null then
    raise exception 'Operation id is required' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.supplier_ledger_entries
     where business_id is not distinct from v_business and operation_id = v_op
  ) then
    return jsonb_build_object('duplicate', true);
  end if;

  select coalesce(display_name, username, email, 'Employee')
    into v_actor_name from public.user_profiles where id = v_uid;

  insert into public.supplier_ledger_entries (
    business_id, supplier_id, supplier_name, entry_type, purchase_order_id,
    reference, description, amount, actor_id, actor_name, operation_id
  ) values (
    v_business, v_supplier, coalesce(v_supplier_name, 'Supplier'), v_type,
    nullif(p_note->>'purchase_order_id', '')::uuid,
    nullif(p_note->>'reference', ''),
    coalesce(nullif(p_note->>'reason', ''), 'Supplier credit note'),
    -v_amount, v_uid::text, v_actor_name, v_op
  )
  returning id into v_entry;

  if v_purchase is not null then
    select * into v_purchase_row
      from public.supplier_ledger_entries
     where id = v_purchase
       and business_id is not distinct from v_business
       and supplier_id = v_supplier
       and entry_type = 'purchase'
     for update;
    if not found then
      raise exception 'Purchase entry does not belong to this supplier'
        using errcode = '42501';
    end if;
    v_outstanding := public.supplier_purchase_outstanding(v_purchase_row.id);
    if v_outstanding > 0.005 then
      insert into public.supplier_payment_allocations (
        business_id, payment_entry_id, purchase_entry_id, amount
      ) values (
        v_business, v_entry, v_purchase, least(v_amount, v_outstanding)
      )
      on conflict (payment_entry_id, purchase_entry_id) do nothing;
    end if;
  end if;

  return jsonb_build_object(
    'duplicate', false,
    'entry_id', v_entry,
    'supplier_balance', public.supplier_balance(v_business, v_supplier, v_supplier_name)
  );
end;
$$;

grant execute on function public.record_supplier_credit_note(jsonb) to authenticated;

-- Read models for the Creditors screen. Balances and ageing are computed
-- from the ledger, never stored, so they cannot drift from the entries.
create or replace function public.supplier_balances(p_business uuid)
returns table (
  supplier_key text,
  supplier_id uuid,
  supplier_name text,
  balance numeric,
  overdue numeric,
  current_bucket numeric,
  days_1_30 numeric,
  days_31_60 numeric,
  days_61_90 numeric,
  days_over_90 numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with entries as (
    select e.*,
           coalesce(e.supplier_id::text, 'name:' || e.supplier_name) as supplier_key
      from public.supplier_ledger_entries e
     where e.business_id is not distinct from p_business
       and auth.uid() is not null
       and public.is_member(p_business)
  ),
  purchases as (
    select e.id, e.supplier_key, e.due_date,
           public.supplier_purchase_outstanding(e.id) as outstanding
      from entries e
     where e.entry_type = 'purchase'
  ),
  aged as (
    select p.supplier_key,
           sum(case when p.due_date is null or p.due_date >= current_date then p.outstanding else 0 end) as current_bucket,
           sum(case when p.due_date < current_date and current_date - p.due_date between 1 and 30 then p.outstanding else 0 end) as days_1_30,
           sum(case when current_date - p.due_date between 31 and 60 then p.outstanding else 0 end) as days_31_60,
           sum(case when current_date - p.due_date between 61 and 90 then p.outstanding else 0 end) as days_61_90,
           sum(case when p.due_date < current_date and current_date - p.due_date > 90 then p.outstanding else 0 end) as days_over_90
      from purchases p
     group by p.supplier_key
  )
  select e.supplier_key,
         -- supplier_id is uuid: max() has no uuid aggregate. The group is one
         -- supplier, so the text max is that same id; a name-only supplier has
         -- no id and stays null.
         max(e.supplier_id::text)::uuid as supplier_id,
         max(e.supplier_name) as supplier_name,
         sum(e.amount) as balance,
         coalesce(max(a.days_1_30), 0) + coalesce(max(a.days_31_60), 0)
           + coalesce(max(a.days_61_90), 0) + coalesce(max(a.days_over_90), 0) as overdue,
         coalesce(max(a.current_bucket), 0) as current_bucket,
         coalesce(max(a.days_1_30), 0) as days_1_30,
         coalesce(max(a.days_31_60), 0) as days_31_60,
         coalesce(max(a.days_61_90), 0) as days_61_90,
         coalesce(max(a.days_over_90), 0) as days_over_90
    from entries e
    left join aged a on a.supplier_key = e.supplier_key
   group by e.supplier_key
   order by sum(e.amount) desc;
$$;

revoke all on function public.supplier_balances(uuid) from public, anon;
grant execute on function public.supplier_balances(uuid) to authenticated;

create or replace function public.payment_channel_balances(p_business uuid)
returns table (
  id uuid,
  code text,
  name text,
  kind text,
  active boolean,
  balance numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select c.id, c.code, c.name, c.kind, c.active,
         public.payment_channel_balance(c.id)
    from public.payment_channels c
   where c.business_id is not distinct from p_business
     and auth.uid() is not null
     and public.is_member(p_business)
   order by c.kind, c.name;
$$;

revoke all on function public.payment_channel_balances(uuid) from public, anon;
grant execute on function public.payment_channel_balances(uuid) to authenticated;

-- An admin may adjust a channel's opening balance or deactivate it. The
-- policy restricts rows to their business; the UI edits only those fields.
create or replace function public.guard_payment_channel_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.business_id is distinct from old.business_id
     or new.code is distinct from old.code
     or new.kind is distinct from old.kind then
    raise exception 'Payment channel identity is immutable'
      using errcode = '42501';
  end if;
  if new.opening_balance < 0 then
    raise exception 'Opening balance cannot be negative'
      using errcode = '22003';
  end if;
  new.updated_at := now();
  return new;
end;
$$;
drop trigger if exists payment_channel_update_guard on public.payment_channels;
create trigger payment_channel_update_guard
before update on public.payment_channels
for each row execute function public.guard_payment_channel_update();

drop policy if exists payment_channels_update on public.payment_channels;
create policy payment_channels_update on public.payment_channels
  for update to authenticated
  using (
    business_id is not null
    and public.is_member(business_id)
    and public.has_business_permission(business_id, 'settings.manage')
  )
  with check (
    business_id is not null
    and public.is_member(business_id)
    and public.has_business_permission(business_id, 'settings.manage')
  );
grant update on public.payment_channels to authenticated;

-- Direct receiving is closed: stock and settlement must commit together.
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
  if coalesce(current_setting('app.receive_settled_rpc', true), '') <> 'on' then
    raise exception 'Purchase receiving must include a settlement';
  end if;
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
grant execute on function public.receive_purchase_order(uuid, jsonb, text, timestamptz, jsonb, jsonb) to authenticated;

notify pgrst, 'reload schema';

select
  to_regclass('public.supplier_ledger_entries') is not null as supplier_ledger_ready,
  to_regclass('public.payment_channels') is not null as channels_ready,
  to_regprocedure('public.receive_purchase_order_settled(uuid,jsonb,text,timestamptz,jsonb,jsonb,jsonb)') is not null as settled_receiving_ready,
  to_regprocedure('public.settle_supplier_payment(jsonb)') is not null as creditor_payment_ready;
