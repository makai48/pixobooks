-- Banked-period full lock: supersedes the guard in
-- 20261211000005_daily_balancing_close_lock.sql.
--
-- Once a business day is banked (a daily_balancing snapshot exists), no one
-- may edit or delete the banking itself or any transaction dated in the
-- banked period:
--
-- * DELETE: blocked for every locked row (as before); daily_balancing
--   snapshots can never be deleted.
-- * UPDATE: blocked for every locked row on every protected table, not only
--   monetary fields. The latest snapshot is frozen too (previously only
--   earlier snapshots were); re-saving identical figures still passes.
-- * INSERT: a row dated into a banked period is rejected, so history cannot
--   be rewritten by backdated entries either. Rows dated after the banking
--   moment on the same day are unaffected.
--
-- The only exemptions are the sanctioned writers, recognised by the GUC
-- they set transaction-locally. They never rewrite banked figures: they
-- post new current-dated reversal/payment/receiving rows.
--   app.sale_void_rpc      void_sale (already marks itself)
--   app.sale_payment_rpc   add_sale_payment (marked by this migration)
--   app.receive_po_rpc / app.receive_settled_rpc (already mark themselves)
--
-- Re-running daily balancing for the same date with unchanged figures is a
-- no-op update and still passes. Corrections to banked data are new
-- current-dated entries (voids, payments, adjustments), never edits.
--
-- Idempotent and additive: helpers from 20261211000005 are reused unchanged.

-- ---------------------------------------------------------------------------
-- 1. add_sale_payment marks itself like void_sale does, so the guard can tell
--    a legitimate late collection (new payment row dated today, derived sale
--    fields refreshed) from a direct edit of a banked sale. Body otherwise
--    identical to 20261210000003.
-- ---------------------------------------------------------------------------
create or replace function public.add_sale_payment(
  p_sale_id uuid, p_amount numeric, p_method text, p_received_by text,
  p_received_by_name text, p_notes text default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_sale public.sales;
  v_amount numeric;
  v_due numeric;
  v_business uuid;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  select * into v_sale from public.sales where id = p_sale_id for update;
  if not found then raise exception 'Sale not found' using errcode = 'P0002'; end if;
  v_business := v_sale.business_id;
  if v_business is not null and not public.is_member(v_business) then
    raise exception 'not a member of business %', v_business using errcode = '42501';
  end if;
  if not (
    public.has_business_permission(v_business, 'pos.credit')
    or public.has_business_permission(v_business, 'pos.sell')
  ) then
    raise exception 'Payment collection permission required' using errcode = '42501';
  end if;
  perform set_config('app.sale_payment_rpc', 'on', true);
  if v_sale.voided_at is not null then raise exception 'This sale was voided'; end if;
  if p_idempotency_key is not null and exists (
    select 1 from public.sale_payments
    where business_id is not distinct from v_business
      and idempotency_key = p_idempotency_key
  ) then
    return to_jsonb(v_sale);
  end if;
  if p_method not in ('cash', 'card', 'transfer', 'credit') then
    raise exception 'Unsupported payment method';
  end if;
  if coalesce(p_amount, 0) <= 0 or p_amount > coalesce(v_sale.amount_due, 0) then
    raise exception 'Payment must be greater than zero and no greater than the outstanding balance';
  end if;
  v_amount := p_amount;
  insert into public.sale_payments
    (sale_id, business_id, amount, payment_method, received_by,
     received_by_name, notes, idempotency_key)
  values
    (p_sale_id, v_business, v_amount, p_method, v_uid,
     p_received_by_name, p_notes, p_idempotency_key);
  v_due := greatest(0, coalesce(v_sale.total, 0) - coalesce(v_sale.amount_paid, 0) - v_amount);
  update public.sales
     set amount_paid = coalesce(amount_paid, 0) + v_amount,
         amount_due = v_due,
         payment_status = case when v_due = 0 then 'paid' else 'partial' end,
         document_type = case when v_due = 0 then 'receipt' else 'invoice' end
   where id = p_sale_id
   returning * into v_sale;
  return to_jsonb(v_sale);
end;
$$;
grant execute on function public.add_sale_payment(uuid, numeric, text, text, text, text, text)
  to authenticated;

-- ---------------------------------------------------------------------------
-- 2. The guard: full freeze inside a banked period.
--    A row is locked when its effective date is before the latest banking
--    date, or on that date at/before the banking was saved.
-- ---------------------------------------------------------------------------
create or replace function public.guard_daily_balancing_closed_period()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_business uuid;
  v_closed date;
  v_locked_at timestamptz;
  v_old_date date;
  v_old_ts timestamptz;
  v_new_date date;
  v_new_ts timestamptz;
  v_old_locked boolean := false;
  v_new_locked boolean := false;
  v_rpc boolean;
begin
  -- DELETE ---------------------------------------------------------------
  if TG_OP = 'DELETE' then
    if TG_TABLE_NAME = 'daily_balancing' then
      raise exception 'Daily balancing snapshots cannot be deleted'
        using errcode = '55000';
    end if;

    v_old := to_jsonb(OLD);
    v_business := nullif(v_old->>'business_id', '')::uuid;
    v_closed := public.daily_balancing_closed_through(v_business);
    if v_closed is null then
      return OLD;
    end if;
    v_locked_at := public.daily_balancing_locked_at(v_business);

    select e.effective_date, e.effective_ts
      into v_old_date, v_old_ts
      from public.daily_close_effective(TG_TABLE_NAME, v_old, v_business) e;

    v_old_locked :=
      v_old_date is not null
      and (
        v_old_date < v_closed
        or (v_old_date = v_closed and (v_old_ts is null or v_locked_at is null or v_old_ts <= v_locked_at))
      );

    if v_old_locked then
      raise exception 'Record dated % is in a banked (daily-balanced) period and cannot be deleted', v_old_date
        using errcode = '55000';
    end if;
    return OLD;
  end if;

  -- INSERT ---------------------------------------------------------------
  if TG_OP = 'INSERT' then
    v_new := to_jsonb(NEW);
    v_business := nullif(v_new->>'business_id', '')::uuid;
    v_closed := public.daily_balancing_closed_through(v_business);
    if v_closed is null then
      return NEW;
    end if;
    v_locked_at := public.daily_balancing_locked_at(v_business);

    select e.effective_date, e.effective_ts
      into v_new_date, v_new_ts
      from public.daily_close_effective(TG_TABLE_NAME, v_new, v_business) e;

    v_new_locked :=
      v_new_date is not null
      and (
        v_new_date < v_closed
        or (v_new_date = v_closed and (v_new_ts is null or v_locked_at is null or v_new_ts <= v_locked_at))
      );

    if v_new_locked then
      raise exception 'Record dated % falls in a banked (daily-balanced) period and cannot be backdated into it; use a current date or post a correction', v_new_date
        using errcode = '55000';
    end if;
    return NEW;
  end if;

  -- UPDATE ---------------------------------------------------------------
  v_old := to_jsonb(OLD);
  v_new := to_jsonb(NEW);
  v_business := nullif(v_old->>'business_id', '')::uuid;

  if TG_TABLE_NAME = 'daily_balancing' then
    if (v_old->>'business_id') is distinct from (v_new->>'business_id')
       or left(coalesce(v_old->>'balance_date', ''), 10)
          is distinct from left(coalesce(v_new->>'balance_date', ''), 10) then
      raise exception 'Daily balancing date and business cannot be changed'
        using errcode = '55000';
    end if;
    v_closed := public.daily_balancing_closed_through(v_business);
    if v_closed is not null
       and nullif(left(coalesce(v_old->>'balance_date', ''), 10), '')::date <= v_closed
       and (
         (v_old->'opening_balance') is distinct from (v_new->'opening_balance')
         or (v_old->'cash_sales') is distinct from (v_new->'cash_sales')
         or (v_old->'cash_expenses') is distinct from (v_new->'cash_expenses')
         or (v_old->'drawings') is distinct from (v_new->'drawings')
         or (v_old->'net_cash_flow') is distinct from (v_new->'net_cash_flow')
         or (v_old->'deposit_amount') is distinct from (v_new->'deposit_amount')
         or (v_old->'closing_balance') is distinct from (v_new->'closing_balance')
         or (v_old->'physical_cash_count') is distinct from (v_new->'physical_cash_count')
         or (v_old->'variance') is distinct from (v_new->'variance')
         or (v_old->'bank_deposit_id') is distinct from (v_new->'bank_deposit_id')
       ) then
      raise exception 'Daily balancing snapshots cannot be rewritten once banked'
        using errcode = '55000';
    end if;
    return NEW;
  end if;

  -- Sanctioned writers only. They post new current-dated reversal, payment
  -- or receiving rows; they never rewrite the banked figures themselves.
  v_rpc :=
    coalesce(current_setting('app.sale_void_rpc', true), '') = 'on'
    or coalesce(current_setting('app.sale_payment_rpc', true), '') = 'on'
    or coalesce(current_setting('app.receive_po_rpc', true), '') = 'on'
    or coalesce(current_setting('app.receive_settled_rpc', true), '') = 'on';
  if v_rpc then
    return NEW;
  end if;

  v_closed := public.daily_balancing_closed_through(v_business);
  if v_closed is null then
    return NEW;
  end if;
  v_locked_at := public.daily_balancing_locked_at(v_business);

  select e.effective_date, e.effective_ts
    into v_old_date, v_old_ts
    from public.daily_close_effective(TG_TABLE_NAME, v_old, v_business) e;
  select e.effective_date, e.effective_ts
    into v_new_date, v_new_ts
    from public.daily_close_effective(TG_TABLE_NAME, v_new, v_business) e;

  v_old_locked :=
    v_old_date is not null
    and (
      v_old_date < v_closed
      or (v_old_date = v_closed and (v_old_ts is null or v_locked_at is null or v_old_ts <= v_locked_at))
    );
  v_new_locked :=
    v_new_date is not null
    and (
      v_new_date < v_closed
      or (v_new_date = v_closed and (v_new_ts is null or v_locked_at is null or v_new_ts <= v_locked_at))
    );

  if v_old_locked or v_new_locked then
    raise exception 'Record dated % is in a banked (daily-balanced) period and cannot be changed; post a current-dated correction instead',
      coalesce(v_old_date, v_new_date)
      using errcode = '55000';
  end if;

  return NEW;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Re-attach the guard including INSERT (backdating) on every table.
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
  protected_tables text[] := array[
    'daily_balancing',
    'sales',
    'sale_payments',
    'expenses',
    'bank_deposits',
    'purchase_orders',
    'stock_movements',
    'stock_adjustments',
    'inventory_valuation_events',
    'supplier_ledger_entries',
    'supplier_payment_allocations',
    'payment_channel_entries',
    'client_invoices',
    'client_invoice_payments',
    'client_work_entries',
    'loyalty_transactions',
    'debt_invoices'
  ];
begin
  foreach t in array protected_tables loop
    if to_regclass('public.' || t) is not null then
      execute format(
        'drop trigger if exists daily_balancing_close_guard on public.%I', t
      );
      execute format(
        'create trigger daily_balancing_close_guard '
        || 'before insert or update or delete on public.%I '
        || 'for each row execute function public.guard_daily_balancing_closed_period()',
        t
      );
      execute format(
        'revoke truncate on public.%I from anon, authenticated', t
      );
    else
      raise notice 'Skipping banked-period guard for missing table %', t;
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';

-- Verdict: function ready, payment RPC ready, insert guard live, 5 core tables.
select
  to_regprocedure('public.guard_daily_balancing_closed_period()') is not null
    as close_guard_function_ready,
  to_regprocedure('public.add_sale_payment(uuid, numeric, text, text, text, text, text)') is not null
    as sale_payment_rpc_ready,
  exists (
    select 1 from information_schema.triggers
     where trigger_name = 'daily_balancing_close_guard'
       and event_manipulation = 'INSERT'
       and event_object_table = 'sales'
  ) as insert_guard_ready,
  (
    select count(*)
      from pg_trigger tr
      join pg_class c on c.oid = tr.tgrelid
     where tr.tgname = 'daily_balancing_close_guard'
       and not tr.tgisinternal
       and c.relname in ('daily_balancing', 'expenses', 'bank_deposits', 'sales', 'sale_payments')
  ) as core_close_guards_installed;
