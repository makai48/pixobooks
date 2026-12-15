-- Fixed asset register: business/branch-scoped management data.
--
-- This is intentionally a register, not a second accounting ledger. It stores
-- the acquisition basis and lifecycle facts; the client derives book value
-- using straight-line depreciation. No existing sales, expenses, inventory or
-- stock-ledger rows are modified by this migration.

create table if not exists public.fixed_assets (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete restrict,
  asset_number text not null,
  name text not null,
  category text not null default 'Equipment',
  description text,
  acquisition_date date not null,
  in_service_date date not null,
  purchase_cost numeric(14,2) not null default 0 check (purchase_cost >= 0),
  salvage_value numeric(14,2) not null default 0 check (salvage_value >= 0),
  useful_life_months integer not null default 60 check (useful_life_months > 0),
  depreciation_method text not null default 'straight_line'
    check (depreciation_method in ('straight_line')),
  retired_date date,
  retirement_reason text,
  created_by uuid references auth.users(id) default auth.uid(),
  updated_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint fixed_assets_value_basis_check
    check (salvage_value <= purchase_cost),
  constraint fixed_assets_service_dates_check
    check (in_service_date >= acquisition_date),
  constraint fixed_assets_retirement_date_check
    check (retired_date is null or retired_date >= in_service_date),
  constraint fixed_assets_asset_number_check
    check (length(btrim(asset_number)) > 0),
  constraint fixed_assets_name_check
    check (length(btrim(name)) > 0),
  constraint fixed_assets_business_asset_number_key
    unique (business_id, asset_number)
);

create index if not exists fixed_assets_business_branch_idx
  on public.fixed_assets (business_id, branch_id, name);
create index if not exists fixed_assets_business_status_idx
  on public.fixed_assets (business_id, retired_date);

create or replace function public.touch_fixed_asset()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $fn$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  if new.branch_id is not null and not exists (
    select 1 from public.branches b
     where b.id = new.branch_id
       and b.business_id = new.business_id
  ) then
    raise exception 'Asset branch does not belong to its business'
      using errcode = '23514';
  end if;
  return new;
end;
$fn$;

drop trigger if exists fixed_assets_touch on public.fixed_assets;
create trigger fixed_assets_touch
before insert or update on public.fixed_assets
for each row execute function public.touch_fixed_asset();

alter table public.fixed_assets enable row level security;

drop policy if exists fixed_assets_member_read on public.fixed_assets;
create policy fixed_assets_member_read
on public.fixed_assets for select
to authenticated
using (
  public.is_member(business_id)
  and (
    public.is_privileged(business_id)
    or branch_id is null
    or branch_id = public.member_branch(business_id)
  )
);

drop policy if exists fixed_assets_privileged_insert on public.fixed_assets;
create policy fixed_assets_privileged_insert
on public.fixed_assets for insert
to authenticated
with check (
  public.is_privileged(business_id)
  and (
    branch_id is null
    or branch_id = public.member_branch(business_id)
    or public.is_privileged(business_id)
  )
);

drop policy if exists fixed_assets_privileged_update on public.fixed_assets;
create policy fixed_assets_privileged_update
on public.fixed_assets for update
to authenticated
using (public.is_privileged(business_id))
with check (public.is_privileged(business_id));

drop policy if exists fixed_assets_privileged_delete on public.fixed_assets;
create policy fixed_assets_privileged_delete
on public.fixed_assets for delete
to authenticated
using (public.is_privileged(business_id));

revoke all on public.fixed_assets from anon;
grant select, insert, update, delete on public.fixed_assets to authenticated;
grant all on public.fixed_assets to service_role;

notify pgrst, 'reload schema';

select
  to_regclass('public.fixed_assets') is not null as table_created,
  exists (
    select 1 from pg_indexes
     where schemaname = 'public'
       and indexname = 'fixed_assets_business_asset_number_key'
  ) as unique_asset_numbers,
  exists (
    select 1 from pg_trigger
     where tgname = 'fixed_assets_touch'
       and tgrelid = 'public.fixed_assets'::regclass
  ) as timestamp_guard,
  exists (
    select 1 from pg_policies
     where schemaname = 'public'
       and tablename = 'fixed_assets'
       and policyname = 'fixed_assets_member_read'
  ) as rls_read_policy;
