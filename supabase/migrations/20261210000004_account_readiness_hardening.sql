-- Final Tier-A account readiness enforcement.
--
-- The browser may route a user to /change-password, but only the database can
-- make that gate authoritative for every RPC and RLS policy.

create or replace function public.account_is_ready()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.user_profiles p
    where p.id = auth.uid()
      and coalesce(p.active, true)
      and lower(coalesce(p.approval_status::text, 'approved')) = 'approved'
      and coalesce(p.must_change_password, false) = false
      and (
        p.temp_password_expires_at is null
        or p.temp_password_expires_at > now()
      )
  );
$$;

revoke all on function public.account_is_ready() from public, anon;
grant execute on function public.account_is_ready() to authenticated;

create or replace function public.assert_account_ready()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if not public.account_is_ready() then
    raise exception 'Account setup is not complete. Set a permanent password or wait for workspace approval.'
      using errcode = '42501';
  end if;
end;
$$;

revoke all on function public.assert_account_ready() from public, anon;
grant execute on function public.assert_account_ready() to authenticated;

create or replace function public.has_business_permission(
  p_business_id uuid,
  p_permission text
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.account_is_ready() then return false; end if;
  return exists (
    select 1
    from public.business_members bm
    where bm.user_id = auth.uid()
      and (p_business_id is null or bm.business_id = p_business_id)
      and bm.role in ('owner', 'admin', 'manager')
  )
  or (
    p_permission is not null
    and p_permission = any(public.profile_permission_list(auth.uid()))
    and (p_business_id is null or public.is_member(p_business_id))
  )
  or (
    p_business_id is null
    and exists (
      select 1
      from public.user_profiles legacy
      where legacy.id = auth.uid()
        and lower(coalesce(legacy.role::text, '')) in ('owner', 'admin', 'manager')
    )
  );
end;
$$;

grant execute on function public.has_business_permission(uuid, text) to authenticated;
