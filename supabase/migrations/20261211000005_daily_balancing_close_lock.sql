-- Daily-balancing close lock for accounting and inventory records.
--
-- A daily_balancing row closes its business day. Records dated before the
-- latest balancing date are locked outright; records on the balancing date
-- are locked once they existed at the latest balancing save. This is a
-- database trigger, not a UI rule: direct PostgREST deletes, offline replay
-- and the data-wipe tool all hit the same guard.
--
-- Daily-balancing snapshots themselves can never be deleted through the app
-- paths, or deleting the marker would reopen the period it closed.
--
-- Scope: the cash sources used by daily balancing (sales, sale payments,
-- expenses including Drawings, bank deposits), procurement and supplier
-- settlement entries, client-billing money, loyalty entries and the stock
-- ledger / valuation records behind inventory balances.
--
-- The guard is deliberately delete-focused. Expenses, bank deposits and
-- purchase orders also reject monetary/date rewrites while locked, because
-- changing an amount to zero or moving the date forward would otherwise be
-- a delete in substance. Legitimate corrections remain possible as new,
-- current-dated reversal/adjustment records and through the existing
-- sale void / payment / receiving RPCs.
--
-- Idempotent: safe to re-run. Tables are attached only when present.

create or replace function public.business_timezone_name(p_business uuid)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_timezone text;
begin
  select coalesce(nullif(btrim(s.timezone), ''), 'UTC')
    into v_timezone
    from public.shop_settings s
   where s.business_id is not distinct from p_business
      or s.id = 'main'
   order by (s.business_id is not distinct from p_business) desc,
            (s.id = 'main') desc,
            s.updated_at desc nulls last
   limit 1;
  return coalesce(v_timezone, 'UTC');
exception when others then
  return 'UTC';
end;
$$;

revoke all on function public.business_timezone_name(uuid)
  from public, anon, authenticated;

create or replace function public.daily_balancing_closed_through(p_business uuid)
returns date
language sql
stable
security definer
set search_path = public
as $$
  select max(db.balance_date::date)
    from public.daily_balancing db
   where db.business_id is not distinct from p_business;
$$;

revoke all on function public.daily_balancing_closed_through(uuid)
  from public, anon, authenticated;

create or replace function public.daily_balancing_locked_at(p_business uuid)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select greatest(
    coalesce(db.updated_at, db.created_at),
    coalesce(db.created_at, db.updated_at)
  )
    from public.daily_balancing db
   where db.business_id is not distinct from p_business
   order by db.balance_date desc,
            db.updated_at desc nulls last,
            db.created_at desc nulls last
   limit 1;
$$;

revoke all on function public.daily_balancing_locked_at(uuid)
  from public, anon, authenticated;

create or replace function public.closed_business_date(
  p_ts timestamptz,
  p_business uuid
)
returns date
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_timezone text := public.business_timezone_name(p_business);
begin
  if p_ts is null then return null; end if;
  return (p_ts at time zone v_timezone)::date;
exception when others then
  return (p_ts at time zone 'UTC')::date;
end;
$$;

revoke all on function public.closed_business_date(timestamptz, uuid)
  from public, anon, authenticated;

-- Effective business date + timestamp for a protected row. Date columns keep
-- their stored calendar date; timestamp columns use the shop timezone, the
-- same basis the client uses for localISODate.
create or replace function public.daily_close_effective(
  p_table text,
  p_row jsonb,
  p_business uuid
)
returns table (effective_date date, effective_ts timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_text text;
begin
  effective_date := null;
  effective_ts := null;

  case p_table
    when 'daily_balancing' then
      v_text := nullif(left(coalesce(p_row->>'balance_date', ''), 10), '');
      effective_date := v_text::date;
      effective_ts := coalesce(
        nullif(p_row->>'updated_at', '')::timestamptz,
        nullif(p_row->>'created_at', '')::timestamptz
      );
    when 'expenses' then
      v_text := nullif(left(coalesce(p_row->>'expense_date', ''), 10), '');
      effective_date := v_text::date;
      effective_ts := nullif(p_row->>'created_at', '')::timestamptz;
    when 'bank_deposits' then
      v_text := nullif(left(coalesce(p_row->>'deposited_at', ''), 10), '');
      effective_date := v_text::date;
      effective_ts := nullif(p_row->>'created_at', '')::timestamptz;
    when 'purchase_orders' then
      v_text := coalesce(
        nullif(p_row->>'received_at', ''),
        nullif(p_row->>'created_at', '')
      );
      effective_ts := nullif(v_text, '')::timestamptz;
      effective_date := public.closed_business_date(effective_ts, p_business);
    when 'stock_movements' then
      v_text := coalesce(
        nullif(p_row->>'occurred_at', ''),
        nullif(p_row->>'created_at', '')
      );
      effective_ts := nullif(v_text, '')::timestamptz;
      effective_date := public.closed_business_date(effective_ts, p_business);
    when 'stock_adjustments' then
      v_text := nullif(left(coalesce(p_row->>'adjustment_date', ''), 10), '');
      effective_ts := nullif(p_row->>'created_at', '')::timestamptz;
      effective_date := coalesce(
        v_text::date,
        public.closed_business_date(effective_ts, p_business)
      );
    when 'client_invoices' then
      v_text := nullif(left(coalesce(p_row->>'issue_date', ''), 10), '');
      effective_ts := nullif(p_row->>'created_at', '')::timestamptz;
      effective_date := coalesce(
        v_text::date,
        public.closed_business_date(effective_ts, p_business)
      );
    when 'client_invoice_payments' then
      v_text := nullif(left(coalesce(p_row->>'payment_date', ''), 10), '');
      effective_ts := nullif(p_row->>'created_at', '')::timestamptz;
      effective_date := coalesce(
        v_text::date,
        public.closed_business_date(effective_ts, p_business)
      );
    when 'client_work_entries' then
      v_text := nullif(left(coalesce(p_row->>'work_date', ''), 10), '');
      effective_ts := nullif(p_row->>'created_at', '')::timestamptz;
      effective_date := coalesce(
        v_text::date,
        public.closed_business_date(effective_ts, p_business)
      );
    when 'debt_invoices' then
      v_text := nullif(left(coalesce(p_row->>'issue_date', ''), 10), '');
      effective_ts := nullif(p_row->>'created_at', '')::timestamptz;
      effective_date := coalesce(
        v_text::date,
        public.closed_business_date(effective_ts, p_business)
      );
    else
      v_text := coalesce(
        nullif(p_row->>'created_at', ''),
        nullif(p_row->>'occurred_at', '')
      );
      effective_ts := nullif(v_text, '')::timestamptz;
      effective_date := public.closed_business_date(effective_ts, p_business);
  end case;

  return next;
end;
$$;

revoke all on function public.daily_close_effective(text, jsonb, uuid)
  from public, anon, authenticated;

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
  v_monetary_changed boolean := false;
  v_receive_rpc boolean;
begin
  if TG_OP = 'UPDATE'
     and TG_TABLE_NAME not in ('daily_balancing', 'expenses', 'bank_deposits', 'purchase_orders') then
    return NEW;
  end if;

  v_old := to_jsonb(OLD);
  v_business := nullif(v_old->>'business_id', '')::uuid;

  if TG_OP = 'DELETE' then
    if TG_TABLE_NAME = 'daily_balancing' then
      raise exception 'Daily balancing snapshots cannot be deleted'
        using errcode = '55000';
    end if;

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
      raise exception 'Record dated % is in a daily-balanced period and cannot be deleted', v_old_date
        using errcode = '55000';
    end if;
    return OLD;
  end if;

  -- UPDATE path
  v_new := to_jsonb(NEW);

  if TG_TABLE_NAME = 'daily_balancing' then
    if (v_old->>'business_id') is distinct from (v_new->>'business_id')
       or left(coalesce(v_old->>'balance_date', ''), 10)
          is distinct from left(coalesce(v_new->>'balance_date', ''), 10) then
      raise exception 'Daily balancing date and business cannot be changed'
        using errcode = '55000';
    end if;
    v_closed := public.daily_balancing_closed_through(v_business);
    if v_closed is not null
       and nullif(left(coalesce(v_old->>'balance_date', ''), 10), '')::date < v_closed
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
      raise exception 'Earlier daily balancing snapshots cannot be rewritten'
        using errcode = '55000';
    end if;
    return NEW;
  end if;

  v_receive_rpc :=
    coalesce(current_setting('app.receive_po_rpc', true), '') = 'on'
    or coalesce(current_setting('app.receive_settled_rpc', true), '') = 'on';
  if TG_TABLE_NAME = 'purchase_orders' and v_receive_rpc then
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

  v_monetary_changed := case TG_TABLE_NAME
    when 'expenses' then
      (v_old->'amount') is distinct from (v_new->'amount')
      or (v_old->'expense_date') is distinct from (v_new->'expense_date')
      or (v_old->'payment_method') is distinct from (v_new->'payment_method')
      or (v_old->'category') is distinct from (v_new->'category')
    when 'bank_deposits' then
      (v_old->'amount') is distinct from (v_new->'amount')
      or (v_old->'deposited_at') is distinct from (v_new->'deposited_at')
      or (v_old->'from_source') is distinct from (v_new->'from_source')
    when 'purchase_orders' then
      (v_old->'lines') is distinct from (v_new->'lines')
      or (v_old->'total') is distinct from (v_new->'total')
      or (v_old->'subtotal') is distinct from (v_new->'subtotal')
      or (v_old->'tax') is distinct from (v_new->'tax')
      or (v_old->'vendor') is distinct from (v_new->'vendor')
      or (v_old->'status') is distinct from (v_new->'status')
      or (v_old->'amount_paid') is distinct from (v_new->'amount_paid')
      or (v_old->'payment_status') is distinct from (v_new->'payment_status')
      or (v_old->'payment_method') is distinct from (v_new->'payment_method')
    else false
  end;

  if v_monetary_changed and (v_old_locked or v_new_locked) then
    raise exception 'Records in a daily-balanced period cannot have monetary or date fields changed; post a current-dated correction instead'
      using errcode = '55000';
  end if;

  return NEW;
end;
$$;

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
        || 'before delete or update on public.%I '
        || 'for each row execute function public.guard_daily_balancing_closed_period()',
        t
      );
      execute format(
        'revoke truncate on public.%I from anon, authenticated', t
      );
    else
      raise notice 'Skipping daily-balancing close guard for missing table %', t;
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';

select
  to_regprocedure('public.guard_daily_balancing_closed_period()') is not null
    as close_guard_function_ready,
  to_regprocedure('public.daily_balancing_closed_through(uuid)') is not null
    as close_helper_ready,
  (
    select count(*)
      from pg_trigger tr
      join pg_class c on c.oid = tr.tgrelid
     where tr.tgname = 'daily_balancing_close_guard'
       and not tr.tgisinternal
       and c.relname in ('daily_balancing', 'expenses', 'bank_deposits', 'sales', 'sale_payments')
  ) as core_close_guards_installed;
