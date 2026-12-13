-- Repair table privileges for public.expenses.
--
-- Symptom: recording a Salary expense (or any expense) fails with
--   permission denied for table expenses (42501)
--   hint: Grant the required privileges ... GRANT SELECT, INSERT ON public.expenses TO anon
--
-- Two causes produce that message:
--   1. The request ran WITHOUT a signed-in session, so PostgREST used the
--      `anon` role. Granting anon would be useless - the tenant RLS policies
--      are `to authenticated` only, so anon still reads/writes nothing - and
--      unsafe, because it would widen the surface of the public key.
--   2. The `expenses` table lost its table privileges for `authenticated`
--      (a fresh or restored database that did not inherit Supabase's default
--      privileges). That is the case this migration repairs.
--
-- The client also refuses to write without a session and turns this exact
-- hint into "Your session has expired" (`src/lib/writeSession.ts`), so this
-- migration and the client fix cover both causes.
--
-- This migration grants the authenticated role the CRUD privileges the app
-- already assumes, removes direct anon table access, and re-asserts the
-- membership + branch RLS policies from 20251006000012_tenant_rls.sql so the
-- grants cannot become a bypass around business membership or branch scope.
--
-- It deliberately does NOT grant CRUD on every tenant table: some tables
-- (sales, stock_movements, ...) are written only through RPCs and granting
-- direct DML could open a path around them. Only tables the client writes
-- directly get this treatment (items, expenses).
--
-- Idempotent: safe to re-run.

do $$
declare
  v_has_branch boolean;
  v_read_pred text;
begin
  if to_regclass('public.expenses') is null then
    raise exception 'public.expenses does not exist; refusing to guess the schema'
      using errcode = '42P01';
  end if;

  grant usage on schema public to authenticated;

  grant select, insert, update, delete on public.expenses
    to authenticated, service_role;

  revoke select, insert, update, delete, truncate
    on public.expenses from anon;

  alter table public.expenses enable row level security;

  select exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'expenses'
      and column_name = 'branch_id'
  ) into v_has_branch;

  if v_has_branch then
    v_read_pred := 'public.is_member(business_id) and '
      || '(public.is_privileged(business_id) or branch_id is null '
      || 'or branch_id = public.member_branch(business_id))';
  else
    v_read_pred := 'public.is_member(business_id)';
  end if;

  drop policy if exists expenses_tenant_read on public.expenses;
  drop policy if exists expenses_tenant_insert on public.expenses;
  drop policy if exists expenses_tenant_update on public.expenses;
  drop policy if exists expenses_tenant_delete on public.expenses;

  execute format(
    'create policy expenses_tenant_read on public.expenses for select to authenticated using (%s)',
    v_read_pred
  );
  execute format(
    'create policy expenses_tenant_insert on public.expenses for insert to authenticated '
    || 'with check (public.is_member(business_id))'
  );
  execute format(
    'create policy expenses_tenant_update on public.expenses for update to authenticated '
    || 'using (%s) with check (public.is_member(business_id))',
    v_read_pred
  );
  execute format(
    'create policy expenses_tenant_delete on public.expenses for delete to authenticated '
    || 'using (public.is_member(business_id))'
  );
end $$;

notify pgrst, 'reload schema';

-- Proof row:
--   authenticated_*  must be true (the grant this migration repairs)
--   anon_*           must be false (never grant the public key a write)
--   rls_enabled      must be true
--   anon_privileged_tables lists any other public table where anon still holds
--   a write privilege. That is diagnostic only - it is not changed here,
--   because a table may be server-managed and some are not ours to alter.
select
  has_table_privilege('authenticated', 'public.expenses', 'SELECT') as authenticated_select,
  has_table_privilege('authenticated', 'public.expenses', 'INSERT') as authenticated_insert,
  has_table_privilege('authenticated', 'public.expenses', 'UPDATE') as authenticated_update,
  has_table_privilege('authenticated', 'public.expenses', 'DELETE') as authenticated_delete,
  has_table_privilege('anon', 'public.expenses', 'SELECT') as anon_select,
  has_table_privilege('anon', 'public.expenses', 'INSERT') as anon_insert,
  has_table_privilege('anon', 'public.expenses', 'UPDATE') as anon_update,
  (
    select relrowsecurity
      from pg_class
     where oid = 'public.expenses'::regclass
  ) as rls_enabled,
  (
    select count(*)
      from pg_policies
     where schemaname = 'public' and tablename = 'expenses'
  ) as policy_count,
  (
    select coalesce(jsonb_agg(c.relname order by c.relname), '[]'::jsonb)
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relkind = 'r'
       and (
         has_table_privilege('anon', c.oid, 'INSERT')
         or has_table_privilege('anon', c.oid, 'UPDATE')
         or has_table_privilege('anon', c.oid, 'DELETE')
       )
  ) as anon_privileged_tables;
