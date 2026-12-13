-- Banking reconciliation: immutable entries, corrections by journal.
--
-- Daily banking entries (bank_deposits) and daily-balancing snapshots are
-- permanent records. This migration makes that absolute and provides the
-- professional correction path instead of editing history:
--
-- * bank_deposits: every UPDATE and DELETE is rejected for everyone,
--   locked period or not. The close guard below carries the refusal.
-- * daily_balancing: snapshots are immutable; only an identical re-save
--   (nothing but updated_at moving) passes. Later same-day bankings
--   append daily_balancing_revisions rows rather than rewriting the
--   snapshot (the FinancialStatements modal writes them).
-- * banking_reconciliations: the append-only correction journal. The
--   post_banking_reconciliation RPC is the only writer. It requires the
--   dedicated finance.bank.reconcile permission (or owner/admin tier --
--   a manager membership alone does not qualify), a reason, and posting
--   date = business today. It locks the original entry, then posts a
--   reversal deposit (-before) and a corrected deposit (+corrected,
--   skipped when the corrected amount is zero) dated today -- so the
--   cash ledger nets to the corrected figure from today onward while
--   the banked period keeps its original, auditable figures. Replaying
--   the same operation id returns the existing posting.
--
-- Guard changes are the mig09 function with four surgical edits (marked
-- inline): reconciliation INSERT exemption, unconditional bank_deposits
-- UPDATE/DELETE refusal, and full snapshot immutability.

create table if not exists public.banking_reconciliations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  original_deposit_id uuid not null,
  previous_reconciliation_id uuid null,
  reversal_deposit_id uuid null,
  corrected_deposit_id uuid null,
  posting_date date not null,
  corrected_deposited_at date not null,
  before_amount numeric not null,
  corrected_amount numeric not null check (corrected_amount >= 0),
  amount_delta numeric not null,
  before_deposited_at date not null,
  before_bank_name text null,
  corrected_bank_name text null,
  before_reference text null,
  corrected_reference text null,
  before_notes text null,
  corrected_notes text null,
  reason text not null check (btrim(reason) <> ''),
  evidence_reference text null,
  operation_id text null,
  created_by uuid null,
  created_by_name text null,
  created_at timestamptz not null default now()
);

create index if not exists banking_reconciliations_original_idx
  on public.banking_reconciliations (business_id, original_deposit_id, created_at desc);
create unique index if not exists banking_reconciliations_operation_uidx
  on public.banking_reconciliations (business_id, operation_id)
  where operation_id is not null;

create table if not exists public.daily_balancing_revisions (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  balance_date date not null,
  opening_balance numeric not null default 0,
  cash_sales numeric not null default 0,
  cash_expenses numeric not null default 0,
  drawings numeric not null default 0,
  net_cash_flow numeric not null default 0,
  deposit_amount numeric not null default 0,
  closing_balance numeric not null default 0,
  physical_cash_count numeric null,
  variance numeric null,
  bank_deposit_id uuid null,
  notes text null,
  created_by uuid null,
  created_by_name text null,
  created_at timestamptz not null default now()
);

create index if not exists daily_balancing_revisions_date_idx
  on public.daily_balancing_revisions (business_id, balance_date, created_at desc);

alter table public.banking_reconciliations enable row level security;
alter table public.daily_balancing_revisions enable row level security;

drop policy if exists banking_reconciliations_read on public.banking_reconciliations;
create policy banking_reconciliations_read on public.banking_reconciliations
  for select to authenticated
  using (business_id is null or public.is_member(business_id));

drop policy if exists daily_balancing_revisions_read on public.daily_balancing_revisions;
create policy daily_balancing_revisions_read on public.daily_balancing_revisions
  for select to authenticated
  using (business_id is null or public.is_member(business_id));

drop policy if exists daily_balancing_revisions_insert on public.daily_balancing_revisions;
create policy daily_balancing_revisions_insert on public.daily_balancing_revisions
  for insert to authenticated
  with check (public.is_member(business_id));

grant select on public.banking_reconciliations to authenticated;
revoke insert, update, delete on public.banking_reconciliations from anon, authenticated;
grant select, insert on public.daily_balancing_revisions to authenticated;
revoke update, delete on public.daily_balancing_revisions from anon, authenticated;

-- Append-only enforcement for the two new journals.
create or replace function public.guard_append_only_banking_records()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  raise exception '% records are append-only and cannot be changed or deleted; post a new entry instead', TG_TABLE_NAME
    using errcode = '55000';
end;
$$;

drop trigger if exists banking_reconciliations_append_only on public.banking_reconciliations;
create trigger banking_reconciliations_append_only
  before update or delete on public.banking_reconciliations
  for each row execute function public.guard_append_only_banking_records();

drop trigger if exists daily_balancing_revisions_append_only on public.daily_balancing_revisions;
create trigger daily_balancing_revisions_append_only
  before update or delete on public.daily_balancing_revisions
  for each row execute function public.guard_append_only_banking_records();

-- ---------------------------------------------------------------------------
-- The reconciliation writer. SECURITY DEFINER: the only path that creates
-- banking_reconciliations rows, and the only sanctioned source of
-- compensating bank_deposits rows.
-- ---------------------------------------------------------------------------
create or replace function public.post_banking_reconciliation(
  p_original_deposit_id uuid,
  p_corrected_amount numeric,
  p_corrected_deposited_at date,
  p_corrected_bank_name text default null,
  p_corrected_reference text default null,
  p_corrected_notes text default null,
  p_posting_date date default null,
  p_reason text default null,
  p_evidence_reference text default null,
  p_operation_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_actor_name text;
  v_original public.bank_deposits;
  v_business uuid;
  v_latest public.banking_reconciliations;
  v_previous_id uuid := null;
  v_before_amount numeric;
  v_before_deposited_at date;
  v_before_bank text;
  v_before_reference text;
  v_before_notes text;
  v_corr_bank text := nullif(btrim(coalesce(p_corrected_bank_name, '')), '');
  v_corr_reference text := nullif(btrim(coalesce(p_corrected_reference, '')), '');
  v_corr_notes text := nullif(btrim(coalesce(p_corrected_notes, '')), '');
  v_today date;
  v_reversal_id uuid;
  v_corrected_id uuid;
  v_reconciliation_id uuid;
  v_existing public.banking_reconciliations;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  perform public.assert_account_ready();

  select * into v_original
    from public.bank_deposits
   where id = p_original_deposit_id
   for update;
  if not found then
    raise exception 'Banking entry not found' using errcode = 'P0002';
  end if;
  v_business := v_original.business_id;
  if v_business is null then
    raise exception 'Banking entry has no business' using errcode = '22023';
  end if;
  if not public.is_member(v_business) then
    raise exception 'not a member of business %', v_business using errcode = '42501';
  end if;

  -- Dedicated permission. A manager membership alone does not qualify:
  -- the explicit grant, the business owner, or the owner/admin tier only.
  if not (
    'finance.bank.reconcile' = any(public.profile_permission_list(v_uid))
    or exists (
      select 1 from public.business_members bm
       where bm.business_id = v_business
         and bm.user_id = v_uid
         and bm.role in ('owner', 'admin')
    )
    or exists (
      select 1 from public.businesses b
       where b.id = v_business and b.owner_id = v_uid
    )
    or exists (
      select 1 from public.user_profiles up
       where up.id = v_uid
         and lower(coalesce(up.role::text, '')) in ('owner', 'admin')
    )
  ) then
    raise exception 'finance.bank.reconcile permission required to post a banking reconciliation'
      using errcode = '42501';
  end if;

  -- Compensating rows are never reconciliation targets; corrections
  -- always address the original entry and chain from its latest state.
  if coalesce(v_original.from_source, '') like 'reconciliation%' then
    raise exception 'Reconcile the original banking entry, not a reconciliation entry'
      using errcode = '22023';
  end if;

  if p_operation_id is not null and btrim(p_operation_id) <> '' then
    select * into v_existing
      from public.banking_reconciliations
     where business_id = v_business
       and operation_id = btrim(p_operation_id);
    if found then
      return jsonb_build_object(
        'duplicate', true,
        'reconciliation_id', v_existing.id,
        'original_deposit_id', v_existing.original_deposit_id,
        'reversal_deposit_id', v_existing.reversal_deposit_id,
        'corrected_deposit_id', v_existing.corrected_deposit_id,
        'amount_delta', v_existing.amount_delta
      );
    end if;
  end if;

  if p_reason is null or btrim(p_reason) = '' then
    raise exception 'A reconciliation reason is required' using errcode = '22023';
  end if;
  if p_corrected_amount is null or p_corrected_amount < 0 then
    raise exception 'Corrected amount must be zero or more' using errcode = '22023';
  end if;
  if p_corrected_deposited_at is null then
    raise exception 'Corrected banking date is required' using errcode = '22023';
  end if;

  v_today := public.closed_business_date(now(), v_business);
  if p_posting_date is null or p_posting_date <> v_today then
    raise exception 'Reconciliations must be posted today (%); backdating a correction into a banked period is not allowed', v_today
      using errcode = '22023';
  end if;
  if p_corrected_deposited_at > v_today then
    raise exception 'Corrected banking date cannot be in the future' using errcode = '22023';
  end if;

  select * into v_latest
    from public.banking_reconciliations
   where business_id = v_business
     and original_deposit_id = v_original.id
   order by created_at desc, id desc
   limit 1
   for update;

  if found then
    v_previous_id := v_latest.id;
    v_before_amount := v_latest.corrected_amount;
    v_before_deposited_at := v_latest.corrected_deposited_at;
    v_before_bank := v_latest.corrected_bank_name;
    v_before_reference := v_latest.corrected_reference;
    v_before_notes := v_latest.corrected_notes;
  else
    v_before_amount := v_original.amount;
    v_before_deposited_at := v_original.deposited_at;
    v_before_bank := v_original.bank_name;
    v_before_reference := v_original.reference;
    v_before_notes := v_original.notes;
  end if;

  if v_before_amount is null or v_before_amount < 0 then
    raise exception 'Banking entry has an invalid amount and cannot be reconciled' using errcode = '22023';
  end if;

  if v_before_amount is not distinct from p_corrected_amount
     and v_before_deposited_at is not distinct from p_corrected_deposited_at
     and v_before_bank is not distinct from v_corr_bank
     and v_before_reference is not distinct from v_corr_reference
     and v_before_notes is not distinct from v_corr_notes then
    raise exception 'No change to reconcile' using errcode = '22023';
  end if;

  select coalesce(display_name, username, email, 'Employee')
    into v_actor_name
    from public.user_profiles
   where id = v_uid;

  perform set_config('app.banking_reconciliation_rpc', 'on', true);

  insert into public.bank_deposits (
    business_id, amount, from_source, bank_name, reference, notes,
    deposited_at, created_by, created_by_name
  ) values (
    v_business, -v_before_amount, 'reconciliation_reversal',
    v_before_bank, v_before_reference,
    format('Reversal of banking entry %s (%s): %s', v_original.id, coalesce(v_original.reference, ''), btrim(p_reason)),
    p_posting_date, v_uid, v_actor_name
  ) returning id into v_reversal_id;

  if p_corrected_amount > 0 then
    insert into public.bank_deposits (
      business_id, amount, from_source, bank_name, reference, notes,
      deposited_at, created_by, created_by_name
    ) values (
      v_business, p_corrected_amount, 'reconciliation',
      v_corr_bank, v_corr_reference,
      format('Corrected banking entry for %s; corrected date %s: %s', v_original.id, p_corrected_deposited_at, btrim(p_reason)),
      p_posting_date, v_uid, v_actor_name
    ) returning id into v_corrected_id;
  end if;

  insert into public.banking_reconciliations (
    business_id, original_deposit_id, previous_reconciliation_id,
    reversal_deposit_id, corrected_deposit_id,
    posting_date, corrected_deposited_at,
    before_amount, corrected_amount, amount_delta,
    before_deposited_at, before_bank_name, corrected_bank_name,
    before_reference, corrected_reference,
    before_notes, corrected_notes,
    reason, evidence_reference, operation_id,
    created_by, created_by_name
  ) values (
    v_business, v_original.id, v_previous_id,
    v_reversal_id, v_corrected_id,
    p_posting_date, p_corrected_deposited_at,
    v_before_amount, p_corrected_amount, p_corrected_amount - v_before_amount,
    v_before_deposited_at, v_before_bank, v_corr_bank,
    v_before_reference, v_corr_reference,
    v_before_notes, v_corr_notes,
    btrim(p_reason), nullif(btrim(coalesce(p_evidence_reference, '')), ''),
    nullif(btrim(coalesce(p_operation_id, '')), ''),
    v_uid, v_actor_name
  ) returning id into v_reconciliation_id;

  return jsonb_build_object(
    'duplicate', false,
    'reconciliation_id', v_reconciliation_id,
    'original_deposit_id', v_original.id,
    'reversal_deposit_id', v_reversal_id,
    'corrected_deposit_id', v_corrected_id,
    'amount_delta', p_corrected_amount - v_before_amount
  );
end;
$$;

revoke all on function public.post_banking_reconciliation(uuid, numeric, date, text, text, text, date, text, text, text) from public, anon;
grant execute on function public.post_banking_reconciliation(uuid, numeric, date, text, text, text, date, text, text, text) to authenticated;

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
    if TG_TABLE_NAME = 'bank_deposits' then
      raise exception 'Banking entries are immutable; post a reconciliation instead'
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
    if coalesce(current_setting('app.banking_reconciliation_rpc', true), '') = 'on' then
      return NEW;
    end if;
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
    -- Snapshots are immutable. Only an identical re-save (nothing but
    -- updated_at moves) passes; later same-day bankings append a
    -- revision row and corrections go through reconciliations.
    if (v_old - 'updated_at') is distinct from (v_new - 'updated_at') then
      raise exception 'Daily balancing snapshots are immutable; record a revision or a reconciliation instead'
        using errcode = '55000';
    end if;
    return NEW;
  end if;

  if TG_TABLE_NAME = 'bank_deposits' then
    raise exception 'Banking entries are immutable; post a reconciliation instead'
      using errcode = '55000';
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


notify pgrst, 'reload schema';

select
  to_regclass('public.banking_reconciliations') is not null as reconciliations_table_ready,
  to_regclass('public.daily_balancing_revisions') is not null as revisions_table_ready,
  to_regprocedure('public.post_banking_reconciliation(uuid, numeric, date, text, text, text, date, text, text, text)') is not null
    as reconciliation_rpc_ready,
  exists (
    select 1 from pg_trigger tr
      join pg_class c on c.oid = tr.tgrelid
     where tr.tgname = 'banking_reconciliations_append_only'
       and not tr.tgisinternal
       and c.relname = 'banking_reconciliations'
  ) as append_only_trigger_ready;
