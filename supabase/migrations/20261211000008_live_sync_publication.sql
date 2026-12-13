-- Live sync repair: make the Realtime publication complete and prove it.
--
-- `20261209000001_egress_aggregates_realtime.sql` adds sales / held_tickets /
-- items / notifications to the publication only when each table already has
-- RLS enabled. If the publication was created before the tables existed, or a
-- table had RLS off at the time, that step silently skipped it and the app's
-- realtime channel never received a row - `__realtimeStatus` stays
-- SUBSCRIBED while nothing arrives. This migration adds what is missing,
-- enables RLS where it is off (the policies already exist in this schema; a
-- table with RLS off and permissive policies is wide open), and prints the
-- publication state so the verdict is evidence, not a guess.
--
-- Safe to re-run. Nothing is dropped and no rows are changed.

-- 1. RLS must be on for Realtime to scope rows per tenant.
do $$
declare
  t text;
begin
  foreach t in array array['sales', 'held_tickets', 'items', 'notifications'] loop
    if to_regclass('public.' || t) is null then
      raise notice 'live-sync: public.% missing - skipped', t;
      continue;
    end if;
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- 2. Publish the four tables the app patches live.
do $$
declare
  t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise notice 'live-sync: supabase_realtime publication not found - skipped';
    return;
  end if;

  foreach t in array array['sales', 'held_tickets', 'items', 'notifications'] loop
    if to_regclass('public.' || t) is null then
      continue;
    end if;
    if exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = t
    ) then
      continue;
    end if;
    execute format('alter publication supabase_realtime add table public.%I', t);
    raise notice 'live-sync: realtime enabled for public.%', t;
  end loop;
end $$;

-- 3. DELETE events carry only the primary key unless the replica identity is
--    FULL, so set it on the four tables. This is the price of delete patches;
--    rows are small and RLS still scopes what each client receives.
do $$
declare
  t text;
begin
  foreach t in array array['sales', 'held_tickets', 'items', 'notifications'] loop
    if to_regclass('public.' || t) is null then
      continue;
    end if;
    execute format('alter table public.%I replica identity full', t);
  end loop;
end $$;

notify pgrst, 'reload schema';

-- Verdict: realtime_tables must be 4 and every rls_* flag true.
select
  (select count(*) from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename in ('sales', 'held_tickets', 'items', 'notifications'))
    as realtime_tables,
  (select relrowsecurity from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'sales') as sales_rls,
  (select relrowsecurity from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'items') as items_rls,
  (select relreplident from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'sales') as sales_replica_identity;
