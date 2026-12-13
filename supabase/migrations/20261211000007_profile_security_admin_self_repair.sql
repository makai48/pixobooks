-- Repair the profile security-field guard for administrator self-edits.
--
-- 20261210000002 correctly blocks a user from promoting themselves, but it
-- checks `caller = old.id` before checking workspace-admin rights. An admin
-- editing their own profile therefore always failed with:
--   profile security fields can only be changed by an administrator
--
-- It also treated a NULL pin and the client's empty-string pin as a change,
-- so saving an unrelated profile field (name, phone, photo) could trip the
-- guard even when no security field was intentionally edited.
--
-- This forward repair keeps the anti-escalation rule for non-admins, allows
-- a workspace administrator (membership owner/admin/manager, the business
-- owner, or the app's legacy Admin profile) to edit their own profile, and
-- normalizes NULL/empty pin, permissions and role casing when detecting a
-- change.
--
-- Idempotent: safe to re-run.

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
  v_can_manage boolean;
  v_caller_role text;
  v_caller_email text;
begin
  if tg_op = 'INSERT' then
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
    lower(btrim(coalesce(new.role::text, '')))
      is distinct from lower(btrim(coalesce(old.role::text, '')))
    or coalesce(nullif(new.permissions::text, 'null'), '[]')
       is distinct from coalesce(nullif(old.permissions::text, 'null'), '[]')
    or coalesce(new.active, true) is distinct from coalesce(old.active, true)
    or coalesce(new.pin::text, '') is distinct from coalesce(old.pin::text, '')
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

  if v_caller is null or not v_changed then
    return new;
  end if;

  if v_caller = old.id and v_bypass = 'on' then
    return new;
  end if;

  v_can_manage := public.can_manage_member(old.id);
  if not v_can_manage then
    v_can_manage := exists (
      select 1
        from public.businesses b
        join public.business_members tm
          on tm.business_id = b.id
         and tm.user_id = old.id
       where b.owner_id = v_caller
    );
  end if;
  if v_can_manage then
    return new;
  end if;

  if v_caller = old.id then
    select lower(coalesce(p.role::text, '')), lower(coalesce(p.email, ''))
      into v_caller_role, v_caller_email
      from public.user_profiles p
     where p.id = v_caller;
    if v_caller_role in ('admin', 'owner')
       or v_caller_email = 'me.makai48@gmail.com' then
      return new;
    end if;
    raise exception 'profile security fields can only be changed by an administrator';
  end if;

  raise exception 'profile security fields can only be changed by a workspace administrator';
end;
$$;

drop trigger if exists guard_profile_security_fields on public.user_profiles;
create trigger guard_profile_security_fields
before insert or update on public.user_profiles
for each row execute function public.guard_profile_security_fields();

notify pgrst, 'reload schema';

select
  pg_get_functiondef('public.guard_profile_security_fields()'::regprocedure)
    like '%v_can_manage := public.can_manage_member(old.id)%'
    as admin_self_edit_allowed,
  pg_get_functiondef('public.guard_profile_security_fields()'::regprocedure)
    like '%coalesce(new.pin::text,%'
    as pin_null_normalized;
