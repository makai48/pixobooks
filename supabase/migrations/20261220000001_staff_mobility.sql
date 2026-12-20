-- Staff mobility: explicit branch access, scoped permission overrides and
-- effective-dated payroll packages. Apply after the existing tenant/RLS
-- migrations. Historical user_profiles data remains the legacy fallback.

create table if not exists public.business_member_branch_access (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  branch_id uuid null references public.branches(id) on delete cascade,
  all_branches boolean not null default false,
  is_primary boolean not null default false,
  valid_from date not null default current_date,
  valid_until date null,
  created_by uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint member_branch_access_target_check
    check ((all_branches and branch_id is null) or (not all_branches and branch_id is not null)),
  constraint member_branch_access_dates_check
    check (valid_until is null or valid_until >= valid_from)
);

drop index if exists public.member_branch_access_branch_uq;
drop index if exists public.member_branch_access_all_uq;
drop index if exists public.member_branch_access_primary_uq;

create unique index if not exists member_branch_access_branch_uq
  on public.business_member_branch_access (business_id, user_id, branch_id, valid_from)
  where branch_id is not null;
create unique index if not exists member_branch_access_all_uq
  on public.business_member_branch_access (business_id, user_id, valid_from)
  where all_branches;
create unique index if not exists member_branch_access_primary_uq
  on public.business_member_branch_access (business_id, user_id, valid_from)
  where is_primary;

create table if not exists public.business_member_permission_overrides (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  branch_id uuid null references public.branches(id) on delete cascade,
  permission text not null,
  effect text not null check (effect in ('grant', 'deny')),
  valid_from date not null default current_date,
  valid_until date null,
  created_by uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint member_permission_override_dates_check
    check (valid_until is null or valid_until >= valid_from)
);

alter table public.business_member_permission_overrides
  drop constraint if exists business_member_permission_overrides_business_id_user_id_branch_id_permission_key;

drop index if exists public.member_permission_override_version_uq;
create unique index if not exists member_permission_override_branch_version_uq
  on public.business_member_permission_overrides
    (business_id, user_id, branch_id, permission, valid_from)
  where branch_id is not null;
create unique index if not exists member_permission_override_global_version_uq
  on public.business_member_permission_overrides
    (business_id, user_id, permission, valid_from)
  where branch_id is null;

create table if not exists public.business_member_payroll_assignments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  branch_id uuid null references public.branches(id) on delete cascade,
  salary jsonb not null default '{}'::jsonb,
  valid_from date not null default current_date,
  valid_until date null,
  created_by uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint member_payroll_dates_check
    check (valid_until is null or valid_until >= valid_from)
);

create index if not exists member_payroll_active_idx
  on public.business_member_payroll_assignments (business_id, user_id, valid_from desc);

create table if not exists public.staff_mobility_changes (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  action text not null check (action in ('transfer', 'access_change', 'permission_change', 'payroll_change')),
  effective_from date not null,
  reason text null,
  before_state jsonb not null default '{}'::jsonb,
  after_state jsonb not null default '{}'::jsonb,
  changed_by uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists staff_mobility_changes_target_idx
  on public.staff_mobility_changes (business_id, user_id, created_at desc);

create or replace function public.can_manage_staff_mobility(p_business_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.business_members bm
    left join public.businesses b on b.id = bm.business_id
    where bm.business_id = p_business_id
      and bm.user_id = auth.uid()
      and (
        bm.role in ('owner', 'admin', 'manager')
        or b.owner_id = auth.uid()
        or public.has_business_permission(p_business_id, 'users.permissions')
      )
  );
$$;

grant execute on function public.can_manage_staff_mobility(uuid) to authenticated;

alter table public.business_member_branch_access enable row level security;
alter table public.business_member_permission_overrides enable row level security;
alter table public.business_member_payroll_assignments enable row level security;
alter table public.staff_mobility_changes enable row level security;

drop policy if exists staff_branch_access_read on public.business_member_branch_access;
create policy staff_branch_access_read on public.business_member_branch_access
  for select to authenticated
  using (
    user_id = auth.uid()
    or public.can_manage_staff_mobility(business_id)
  );

drop policy if exists staff_branch_access_write on public.business_member_branch_access;
create policy staff_branch_access_write on public.business_member_branch_access
  for all to authenticated
  using (public.can_manage_staff_mobility(business_id))
  with check (public.can_manage_staff_mobility(business_id));

drop policy if exists staff_permission_override_read on public.business_member_permission_overrides;
create policy staff_permission_override_read on public.business_member_permission_overrides
  for select to authenticated
  using (user_id = auth.uid() or public.can_manage_staff_mobility(business_id));

drop policy if exists staff_permission_override_write on public.business_member_permission_overrides;
create policy staff_permission_override_write on public.business_member_permission_overrides
  for all to authenticated
  using (public.can_manage_staff_mobility(business_id))
  with check (public.can_manage_staff_mobility(business_id));

drop policy if exists staff_payroll_assignment_read on public.business_member_payroll_assignments;
create policy staff_payroll_assignment_read on public.business_member_payroll_assignments
  for select to authenticated
  using (public.can_manage_staff_mobility(business_id) or user_id = auth.uid());

drop policy if exists staff_payroll_assignment_write on public.business_member_payroll_assignments;
create policy staff_payroll_assignment_write on public.business_member_payroll_assignments
  for all to authenticated
  using (public.can_manage_staff_mobility(business_id))
  with check (public.can_manage_staff_mobility(business_id));

drop policy if exists staff_mobility_changes_read on public.staff_mobility_changes;
create policy staff_mobility_changes_read on public.staff_mobility_changes
  for select to authenticated
  using (public.can_manage_staff_mobility(business_id));

create or replace function public.member_can_access_branch(
  p_business_id uuid,
  p_branch_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    p_branch_id is null
    or exists (
      select 1
      from public.business_members bm
      where bm.business_id = p_business_id
        and bm.user_id = auth.uid()
        and (
          bm.role in ('owner', 'admin', 'manager')
          or bm.branch_id is null
          or bm.branch_id = p_branch_id
          or exists (
            select 1
            from public.business_member_branch_access ba
            where ba.business_id = p_business_id
              and ba.user_id = auth.uid()
              and (ba.all_branches or ba.branch_id = p_branch_id)
              and ba.valid_from <= current_date
              and (ba.valid_until is null or ba.valid_until >= current_date)
          )
        )
    );
$$;

grant execute on function public.member_can_access_branch(uuid, uuid) to authenticated;

create or replace function public.configure_staff_mobility(
  p_business_id uuid,
  p_user_id uuid,
  p_access jsonb,
  p_permission_overrides jsonb,
  p_payroll jsonb,
  p_effective_from date default current_date,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_end date := p_effective_from - 1;
  v_target_role text;
  v_before jsonb;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;
  if not exists (
    select 1 from public.business_members
    where business_id = p_business_id and user_id = v_actor
      and (
        role in ('owner', 'admin', 'manager')
        or public.has_business_permission(p_business_id, 'users.permissions')
      )
  ) then
    raise exception 'Only a business owner or manager can change staff mobility';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(coalesce(p_access, '[]'::jsonb)) x
    where nullif(coalesce(x->>'branchId', x->>'branch_id'), '') is not null
      and not exists (
        select 1 from public.branches b
        where b.id = nullif(coalesce(x->>'branchId', x->>'branch_id'), '')::uuid
          and b.business_id = p_business_id
      )
  ) or exists (
    select 1
    from jsonb_array_elements(coalesce(p_permission_overrides, '[]'::jsonb)) x
    where nullif(coalesce(x->>'branchId', x->>'branch_id'), '') is not null
      and not exists (
        select 1 from public.branches b
        where b.id = nullif(coalesce(x->>'branchId', x->>'branch_id'), '')::uuid
          and b.business_id = p_business_id
      )
  ) or exists (
    select 1
    from jsonb_array_elements(coalesce(p_payroll, '[]'::jsonb)) x
    where nullif(coalesce(x->>'branchId', x->>'branch_id'), '') is not null
      and not exists (
        select 1 from public.branches b
        where b.id = nullif(coalesce(x->>'branchId', x->>'branch_id'), '')::uuid
          and b.business_id = p_business_id
      )
  ) then
    raise exception 'Every assigned branch must belong to this business';
  end if;
  select role into v_target_role
    from public.business_members
    where business_id = p_business_id and user_id = p_user_id;
  if v_target_role is null then raise exception 'Staff member is not in this business'; end if;
  if v_target_role = 'owner' and p_user_id <> v_actor then
    raise exception 'The business owner cannot be transferred by another staff member';
  end if;
  if p_effective_from is null then raise exception 'Effective date is required'; end if;

  select jsonb_build_object(
    'access', coalesce((select jsonb_agg(to_jsonb(x)) from public.business_member_branch_access x
      where x.business_id = p_business_id and x.user_id = p_user_id and x.valid_until is null), '[]'::jsonb),
    'overrides', coalesce((select jsonb_agg(to_jsonb(x)) from public.business_member_permission_overrides x
      where x.business_id = p_business_id and x.user_id = p_user_id and x.valid_until is null), '[]'::jsonb),
    'payroll', coalesce((select jsonb_agg(to_jsonb(x)) from public.business_member_payroll_assignments x
      where x.business_id = p_business_id and x.user_id = p_user_id and x.valid_until is null), '[]'::jsonb)
  ) into v_before;

  update public.business_member_branch_access
    set valid_until = v_end
    where business_id = p_business_id and user_id = p_user_id
      and valid_until is null and valid_from < p_effective_from;
  delete from public.business_member_branch_access
    where business_id = p_business_id and user_id = p_user_id
      and valid_from >= p_effective_from;

  insert into public.business_member_branch_access
    (business_id, user_id, branch_id, all_branches, is_primary, valid_from, created_by)
  select
    p_business_id, p_user_id,
    nullif(coalesce(x->>'branchId', x->>'branch_id'), '')::uuid,
    coalesce((x->>'allBranches')::boolean, (x->>'all_branches')::boolean, false),
    coalesce((x->>'isPrimary')::boolean, (x->>'is_primary')::boolean, false),
    p_effective_from, v_actor
  from jsonb_array_elements(coalesce(p_access, '[]'::jsonb)) x;

  update public.business_member_permission_overrides
    set valid_until = v_end
    where business_id = p_business_id and user_id = p_user_id
      and valid_until is null and valid_from < p_effective_from;
  delete from public.business_member_permission_overrides
    where business_id = p_business_id and user_id = p_user_id
      and valid_from >= p_effective_from;

  insert into public.business_member_permission_overrides
    (business_id, user_id, branch_id, permission, effect, valid_from, created_by)
  select
    p_business_id, p_user_id,
    nullif(coalesce(x->>'branchId', x->>'branch_id'), '')::uuid,
    x->>'permission',
    case when x->>'effect' = 'deny' then 'deny' else 'grant' end,
    p_effective_from, v_actor
  from jsonb_array_elements(coalesce(p_permission_overrides, '[]'::jsonb)) x
  where coalesce(x->>'permission', '') <> '';

  update public.business_member_payroll_assignments
    set valid_until = v_end
    where business_id = p_business_id and user_id = p_user_id
      and valid_until is null and valid_from < p_effective_from;
  delete from public.business_member_payroll_assignments
    where business_id = p_business_id and user_id = p_user_id
      and valid_from >= p_effective_from;

  insert into public.business_member_payroll_assignments
    (business_id, user_id, branch_id, salary, valid_from, created_by)
  select
    p_business_id, p_user_id,
    nullif(coalesce(x->>'branchId', x->>'branch_id'), '')::uuid,
    coalesce(x->'salary', '{}'::jsonb),
    p_effective_from, v_actor
  from jsonb_array_elements(coalesce(p_payroll, '[]'::jsonb)) x;

  insert into public.staff_mobility_changes
    (business_id, user_id, action, effective_from, reason, before_state, after_state, changed_by)
  values (
    p_business_id, p_user_id, 'transfer', p_effective_from, nullif(trim(p_reason), ''),
    v_before,
    jsonb_build_object('access', coalesce(p_access, '[]'::jsonb),
      'overrides', coalesce(p_permission_overrides, '[]'::jsonb),
      'payroll', coalesce(p_payroll, '[]'::jsonb)),
    v_actor
  );

  return jsonb_build_object('ok', true, 'effective_from', p_effective_from);
end;
$$;

grant execute on function public.configure_staff_mobility(uuid, uuid, jsonb, jsonb, jsonb, date, text)
  to authenticated;

-- Add mobility-aware policies without deleting existing tenant or
-- permission-specific policies. PostgreSQL combines policies with OR, so this
-- extends branch access while preserving the existing write restrictions.
do $$
declare
  t text;
  has_branch boolean;
  standard_tables text[] := array[
    'attendance','bank_deposits','client_accounts','client_billing_periods',
    'client_invoice_payments','client_invoices','client_services',
    'client_work_entries','customers','daily_balancing','debt_invoices',
    'expenses','held_tickets','items','loyalty_transactions',
    'purchase_orders','quotes','sale_payments','sales','standing_orders',
    'stock_adjustments','suppliers','unit_conversions','uom_categories','uoms'
  ];
begin
  foreach t in array standard_tables loop
    if to_regclass('public.' || t) is null then continue; end if;
    if not exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = t
        and column_name = 'business_id'
    ) then continue; end if;

    select exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = t
        and column_name = 'branch_id'
    ) into has_branch;

    if has_branch then
      execute format('drop policy if exists %I on public.%I', t || '_mobility_read', t);
      execute format('drop policy if exists %I on public.%I', t || '_mobility_insert', t);
      execute format('drop policy if exists %I on public.%I', t || '_mobility_update', t);
      execute format('drop policy if exists %I on public.%I', t || '_mobility_delete', t);
      execute format(
        'create policy %I on public.%I for select to authenticated using (public.member_can_access_branch(business_id, branch_id))',
        t || '_mobility_read', t
      );
      execute format(
        'create policy %I on public.%I for insert to authenticated with check (public.member_can_access_branch(business_id, branch_id))',
        t || '_mobility_insert', t
      );
      execute format(
        'create policy %I on public.%I for update to authenticated using (public.member_can_access_branch(business_id, branch_id)) with check (public.member_can_access_branch(business_id, branch_id))',
        t || '_mobility_update', t
      );
      execute format(
        'create policy %I on public.%I for delete to authenticated using (public.member_can_access_branch(business_id, branch_id))',
        t || '_mobility_delete', t
      );
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
