-- Security hardening for profile escalation, employee-private fields and backups.
--
-- Additive and idempotent. Existing valid admin/manager edits continue through
-- the private profile RPC and the existing profile RLS policies. Service-role
-- onboarding/import paths remain able to write profile security fields.

-- 1. Do not let a signed-in user promote or unlock their own profile ----------

create or replace function public.guard_profile_security_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_bypass text := current_setting('pixo.allow_password_completion', true);
  v_changed boolean;
begin
  if tg_op = 'INSERT' then
    -- RLS already limits client inserts to the caller's own id. Still
    -- normalise the security fields so a crafted first profile cannot become
    -- an administrator before the normal onboarding path repairs it.
    if v_caller is not null and new.id = v_caller then
      if lower(coalesce(new.role::text, '')) not in ('', 'staff') then
        raise exception 'self-created profiles must use the Staff role';
      end if;
      if exists (
        select 1
        from jsonb_array_elements_text(coalesce(to_jsonb(new.permissions), '[]'::jsonb)) permission
        where permission not in ('pos.sell', 'inventory.view')
      ) then
        raise exception 'self-created profiles cannot grant elevated permissions';
      end if;
      new.role := 'Staff';
      new.active := true;
      new.approval_status := 'approved';
      new.must_change_password := false;
    end if;
    return new;
  end if;

  v_changed :=
    new.role is distinct from old.role
    or new.permissions is distinct from old.permissions
    or new.active is distinct from old.active
    or new.pin is distinct from old.pin
    or new.approval_status is distinct from old.approval_status
    or new.approval_requested_at is distinct from old.approval_requested_at
    or new.approved_at is distinct from old.approved_at
    or new.approved_by is distinct from old.approved_by
    or new.approved_by_name is distinct from old.approved_by_name
    or new.must_change_password is distinct from old.must_change_password
    or new.temp_password_expires_at is distinct from old.temp_password_expires_at
    or new.invited_by is distinct from old.invited_by
    or new.invited_by_name is distinct from old.invited_by_name
    or new.invited_at is distinct from old.invited_at;

  -- auth.uid() is NULL for the service-role SQL paths used by onboarding,
  -- imports and repairs. Those paths are already restricted to service_role.
  if v_caller is null or not v_changed then
    return new;
  end if;

  -- Completing a password change is the one self-service state transition.
  -- The RPC sets this transaction-local marker immediately before the update.
  if v_caller = old.id and v_bypass = 'on' then
    return new;
  end if;

  if v_caller = old.id then
    raise exception 'profile security fields can only be changed by an administrator';
  end if;

  if not public.can_manage_member(old.id) then
    raise exception 'profile security fields can only be changed by a workspace administrator';
  end if;

  return new;
end;
$$;

drop trigger if exists guard_profile_security_fields on public.user_profiles;
create trigger guard_profile_security_fields
before insert or update on public.user_profiles
for each row execute function public.guard_profile_security_fields();

-- The forced-password-change screen uses this narrow RPC instead of a normal
-- profile update, so the self-service exception cannot be forged by a client.
create or replace function public.complete_password_change()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'authentication required';
  end if;

  perform set_config('pixo.allow_password_completion', 'on', true);

  update public.user_profiles
     set must_change_password = false,
         temp_password_expires_at = null
   where id = auth.uid();

  if not found then
    raise exception 'profile not found';
  end if;
end;
$$;

revoke all on function public.complete_password_change() from public, anon;
grant execute on function public.complete_password_change() to authenticated;

-- 2. Restrict employee-private columns from ordinary PostgREST reads ---------

do $$
declare
  v_column text;
  v_private text[] := array[
    'pin',
    'salary',
    'phone',
    'address',
    'emergency_contact',
    'emergency_contact_phone'
  ];
begin
  if to_regclass('public.user_profiles') is null then
    return;
  end if;

  foreach v_column in array v_private loop
    if exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'user_profiles'
        and column_name = v_column
    ) then
      execute format(
        'revoke select (%I) on public.user_profiles from anon, authenticated',
        v_column
      );
    end if;
  end loop;
end;
$$;

-- This RPC is the only client-readable path for employee-private data. A
-- manager/owner/admin can read members of the selected business; a person can
-- read their own private row. Payroll/expense permissions can read the salary
-- of a selected member for salary-expense autofill, but never the full roster.
create or replace function public.employee_private_profiles(
  p_business_id uuid,
  p_user_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_can_manage boolean;
  v_can_payroll boolean;
  v_result jsonb;
begin
  if v_caller is null then
    raise exception 'authentication required';
  end if;

  if p_business_id is null or not public.is_member(p_business_id) then
    raise exception 'business membership required';
  end if;

  v_can_manage := public.is_privileged(p_business_id);
  select exists (
    select 1
    from public.user_profiles caller
    where caller.id = v_caller
      and (
        lower(coalesce(caller.role::text, '')) in ('owner', 'admin', 'manager')
        or coalesce(caller.permissions::text, '') like '%payroll.view%'
        or coalesce(caller.permissions::text, '') like '%payroll.run%'
        or coalesce(caller.permissions::text, '') like '%expenses.manage%'
      )
  ) into v_can_payroll;

  if p_user_id is null then
    if not v_can_manage then
      raise exception 'workspace administrator permission required';
    end if;
  elsif not exists (
    select 1
    from public.business_members
    where business_id = p_business_id
      and user_id = p_user_id
  ) then
    raise exception 'employee is not a member of this business';
  elsif p_user_id <> v_caller and not (v_can_manage or v_can_payroll) then
    raise exception 'employee-private permission required';
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'pin', case when v_can_manage or p.id = v_caller then p.pin else null end,
        'salary', case
          when v_can_manage or v_can_payroll or p.id = v_caller then p.salary
          else null
        end,
        'phone', case when v_can_manage or p.id = v_caller then p.phone else null end,
        'address', case when v_can_manage or p.id = v_caller then p.address else null end,
        'emergency_contact', case
          when v_can_manage or p.id = v_caller then p.emergency_contact
          else null
        end,
        'emergency_contact_phone', case
          when v_can_manage or p.id = v_caller then p.emergency_contact_phone
          else null
        end,
        'failed_login_count', case
          when v_can_manage or p.id = v_caller then p.failed_login_count
          else null
        end,
        'locked_until', case
          when v_can_manage or p.id = v_caller then p.locked_until
          else null
        end
      )
      order by p.created_at
    ),
    '[]'::jsonb
  )
    into v_result
    from public.user_profiles p
    join public.business_members bm on bm.user_id = p.id
   where bm.business_id = p_business_id
     and (p_user_id is null or p.id = p_user_id);

  return v_result;
end;
$$;

revoke all on function public.employee_private_profiles(uuid, uuid) from public, anon;
grant execute on function public.employee_private_profiles(uuid, uuid) to authenticated;

-- 3. Tenant-scope backup object names and policies ---------------------------

create or replace function public.backup_business_id(p_name text)
returns uuid
language plpgsql
immutable
security definer
set search_path = pg_catalog
as $$
begin
  return split_part(coalesce(p_name, ''), '/', 1)::uuid;
exception
  when invalid_text_representation then
    return null;
end;
$$;

revoke all on function public.backup_business_id(text) from public;
grant execute on function public.backup_business_id(text) to authenticated, service_role;

drop policy if exists "backups_owner_write" on storage.objects;
drop policy if exists "backups_owner_read" on storage.objects;
drop policy if exists "backups_owner_update" on storage.objects;
drop policy if exists "backups_owner_delete" on storage.objects;

create policy "backups_business_write"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'backups'
    and public.is_privileged(public.backup_business_id(name))
  );

create policy "backups_business_read"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'backups'
    and public.is_privileged(public.backup_business_id(name))
  );

create policy "backups_business_update"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'backups'
    and public.is_privileged(public.backup_business_id(name))
  )
  with check (
    bucket_id = 'backups'
    and public.is_privileged(public.backup_business_id(name))
  );

create policy "backups_business_delete"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'backups'
    and public.is_privileged(public.backup_business_id(name))
  );
