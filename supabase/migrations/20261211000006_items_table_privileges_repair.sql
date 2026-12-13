-- Repair table privileges for public.items.
--
-- Item saves run as the signed-in user and therefore need table privileges
-- for the `authenticated` role in addition to the RLS policies. A missing
-- UPDATE/SELECT grant surfaces as:
--   permission denied for table items (42501)
-- with a hint naming the current role.
--
-- This migration grants the authenticated role the CRUD privileges the app
-- already assumes, removes direct anon table access, and re-asserts the
-- permission-scoped RLS policies from 20261210000003 so the grants cannot
-- become a bypass around inventory permissions or business membership.
--
-- Idempotent: safe to re-run.

do $$
begin
  if to_regclass('public.items') is null then
    raise exception 'public.items does not exist; refusing to guess the schema'
      using errcode = '42P01';
  end if;

  grant usage on schema public to authenticated;
  grant select, insert, update, delete on public.items
    to authenticated, service_role;

  revoke select, insert, update, delete, truncate
    on public.items from anon;

  alter table public.items enable row level security;

  drop policy if exists items_permission_read on public.items;
  drop policy if exists items_permission_insert on public.items;
  drop policy if exists items_permission_update on public.items;
  drop policy if exists items_permission_delete on public.items;

  create policy items_permission_read on public.items
    for select to authenticated
    using (
      public.is_member(business_id)
      and (
        public.has_business_permission(business_id, 'inventory.view')
        or public.has_business_permission(business_id, 'pos.sell')
      )
    );

  create policy items_permission_insert on public.items
    for insert to authenticated
    with check (
      public.is_member(business_id)
      and (
        public.has_business_permission(business_id, 'inventory.edit')
        or public.has_business_permission(business_id, 'inventory.import')
      )
    );

  create policy items_permission_update on public.items
    for update to authenticated
    using (
      public.is_member(business_id)
      and (
        public.has_business_permission(business_id, 'inventory.edit')
        or public.has_business_permission(business_id, 'inventory.import')
      )
    )
    with check (
      public.is_member(business_id)
      and (
        public.has_business_permission(business_id, 'inventory.edit')
        or public.has_business_permission(business_id, 'inventory.import')
      )
    );

  create policy items_permission_delete on public.items
    for delete to authenticated
    using (
      public.is_member(business_id)
      and public.has_business_permission(business_id, 'inventory.delete')
    );
end $$;

notify pgrst, 'reload schema';

select
  has_table_privilege('authenticated', 'public.items', 'SELECT') as authenticated_select,
  has_table_privilege('authenticated', 'public.items', 'INSERT') as authenticated_insert,
  has_table_privilege('authenticated', 'public.items', 'UPDATE') as authenticated_update,
  has_table_privilege('authenticated', 'public.items', 'DELETE') as authenticated_delete,
  has_table_privilege('anon', 'public.items', 'UPDATE') as anon_update,
  (
    select relrowsecurity
      from pg_class
     where oid = 'public.items'::regclass
  ) as rls_enabled;
