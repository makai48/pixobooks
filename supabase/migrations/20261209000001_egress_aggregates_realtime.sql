-- Egress pack: keep the live feed cheap and the reports small.
--
-- 1. Realtime publication for the tables the app patches live, so no screen
--    has to poll them.
-- 2. A window index for the sales list queries.
-- 3. A daily aggregate (per branch, per cashier) so a report reads a few KB
--    instead of the whole ledger, exposed through a tenant-filtered RPC.
--
-- Apply in the dashboard SQL editor. Safe to re-run: every step checks what
-- already exists. Nothing is dropped and no data is changed.
--
-- All objects are namespaced under `sales_daily_summary`. A `sales_daily`
-- object created by an earlier experiment is never read or modified.

-- ---------------------------------------------------------------------------
-- 1. Realtime for the small tables
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise notice 'supabase_realtime publication not found - skipped';
    return;
  end if;

  foreach t in array array['sales', 'held_tickets', 'items', 'notifications'] loop
    if to_regclass('public.' || t) is null then
      continue;
    end if;
    -- Realtime broadcasts rows to subscribers; without RLS that is every
    -- tenant's data. Never publish a table that does not enforce it.
    if not exists (
      select 1
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname = t and c.relrowsecurity
    ) then
      raise notice 'realtime skipped for public.% (RLS disabled)', t;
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
    raise notice 'realtime enabled for public.%', t;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 2. Index for the windowed sales reads (business + branch + newest first)
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.sales') is null then
    raise notice 'public.sales missing - index skipped';
    return;
  end if;
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'sales'
       and column_name in ('business_id', 'branch_id', 'created_at')
     group by table_name having count(*) = 3
  ) then
    raise notice 'sales lacks business_id/branch_id/created_at - index skipped';
    return;
  end if;
  execute 'create index if not exists sales_business_branch_created_idx'
       || ' on public.sales (business_id, branch_id, created_at desc)';
end $$;

-- ---------------------------------------------------------------------------
-- 3. Daily aggregate + tenant-filtered report RPC
-- ---------------------------------------------------------------------------
do $$
declare
  v_view constant text := 'sales_daily_summary';
  v_profit text;
  v_branch text;
  v_cashier text;
begin
  if to_regclass('public.sales') is null then
    raise notice 'public.sales missing - aggregate skipped';
    return;
  end if;
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'sales'
       and column_name in ('business_id', 'created_at', 'total')
     group by table_name having count(*) = 3
  ) then
    raise notice 'sales lacks business_id/created_at/total - aggregate skipped';
    return;
  end if;
  -- The zero-uuid sentinel below only works when the identity columns are uuid.
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'sales'
       and column_name in ('business_id', 'branch_id', 'cashier_id')
       and udt_name <> 'uuid'
  ) then
    raise notice 'sales identity columns are not uuid - aggregate skipped';
    return;
  end if;

  v_profit := case when exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'sales' and column_name = 'profit'
  ) then 'coalesce(sum(profit), 0)' else '0' end;

  v_branch := case when exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'sales' and column_name = 'branch_id'
  ) then 'coalesce(branch_id, ''00000000-0000-0000-0000-000000000000''::uuid)'
  else '''00000000-0000-0000-0000-000000000000''::uuid' end;

  v_cashier := case when exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'sales' and column_name = 'cashier_id'
  ) then 'coalesce(cashier_id, ''00000000-0000-0000-0000-000000000000''::uuid)'
  else '''00000000-0000-0000-0000-000000000000''::uuid' end;

  if to_regclass('public.' || v_view) is null then
    execute format($mv$
      create materialized view public.%I as
      select business_id,
             %s as branch_id,
             (created_at at time zone 'utc')::date as day,
             %s as cashier_id,
             count(*)::bigint as sales_count,
             coalesce(sum(total), 0)::numeric as revenue,
             (%s)::numeric as profit
        from public.sales
       group by 1, 2, 3, 4
    $mv$, v_view, v_branch, v_cashier, v_profit);

    execute format(
      'create unique index if not exists %I on public.%I (business_id, branch_id, day, cashier_id)',
      v_view || '_key', v_view);
    execute format(
      'create index if not exists %I on public.%I (day)',
      v_view || '_day_idx', v_view);
    raise notice 'created public.%', v_view;
  end if;

  -- Revoke immediately, not only in the next block: if the script stops
  -- between them, the cross-tenant aggregate must never stay readable.
  execute format('revoke all on public.%I from public, anon, authenticated', v_view);
end $$;

do $$
declare
  v_view constant text := 'sales_daily_summary';
  v_has_unique boolean;
begin
  if to_regclass('public.' || v_view) is null then
    return;
  end if;
  -- Accept only an object that really is the aggregate: a materialized view
  -- carrying all seven columns. A foreign view or table is left untouched.
  if not exists (
    select 1
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname = v_view
       and c.relkind = 'm'
       and a.attname in ('business_id', 'branch_id', 'day', 'cashier_id',
                        'sales_count', 'revenue', 'profit')
       and a.attnum > 0
       and not a.attisdropped
     group by c.oid
    having count(*) = 7
  ) then
    raise notice 'public.% is not the expected aggregate - left untouched', v_view;
    return;
  end if;

  -- The view is never exposed directly: a materialized view cannot carry RLS,
  -- so cross-tenant rows would leak. Only the RPC below may read it.
  execute format('revoke all on public.%I from public, anon, authenticated', v_view);

  -- A pre-existing matview may lack the unique index a concurrent refresh
  -- needs. Create it when possible (it also rejects duplicate rows).
  begin
    execute format(
      'create unique index if not exists %I on public.%I (business_id, branch_id, day, cashier_id)',
      v_view || '_key', v_view);
  exception when others then
    raise notice 'unique index on public.% not created: %', v_view, sqlerrm;
  end;
  -- A usable unique index (full, immediate, not partial, not expression-based)
  -- is what a concurrent refresh needs. Checking a NAME would trust a
  -- pre-existing non-unique index that happens to carry it.
  v_has_unique := exists (
    select 1
      from pg_index i
      join pg_class t on t.oid = i.indrelid
      join pg_namespace n on n.oid = t.relnamespace
     where n.nspname = 'public'
       and t.relname = v_view
       and i.indisunique
       and i.indimmediate
       and i.indpred is null
       and i.indexprs is null
  );

  if to_regclass('public.business_members') is null then
    raise notice 'business_members missing - report RPC skipped';
  else
    begin
      execute format($fn$
        create or replace function public.sales_daily_summary_report(p_from date, p_to date)
        returns table (
          branch_id uuid, day date, cashier_id uuid,
          sales_count bigint, revenue numeric, profit numeric
        )
        language sql
        security definer
        set search_path = pg_catalog, public
        as $body$
          select d.branch_id, d.day, d.cashier_id, d.sales_count, d.revenue, d.profit
            from public.%I d
           -- Bounded: one year at most, whatever the caller sends.
           where d.day between greatest(p_from, p_to - 366) and p_to
             and public.is_member(d.business_id)
             -- Same visibility as the sales RLS policy: privileged roles see
             -- every branch, staff only their own (and unassigned rows).
             and (
               public.is_privileged(d.business_id)
               or d.branch_id = '00000000-0000-0000-0000-000000000000'::uuid
               or d.branch_id = public.member_branch(d.business_id)
             )
           order by d.day desc, d.cashier_id
        $body$
      $fn$, v_view);

      execute 'revoke all on function public.sales_daily_summary_report(date, date) from public, anon';
      execute 'grant execute on function public.sales_daily_summary_report(date, date) to authenticated';
    exception when others then
      raise notice 'report RPC not created: %', sqlerrm;
    end;
  end if;

  begin
    execute format($fn$
      create or replace function public.refresh_sales_daily_summary()
      returns void
      language plpgsql
      security definer
      set search_path = pg_catalog, public
      as $body$
      begin
        if to_regclass('public.%I') is not null then
          if %L then
            refresh materialized view concurrently public.%I;
          else
            refresh materialized view public.%I;
          end if;
        end if;
      end
      $body$
    $fn$, v_view, v_has_unique, v_view, v_view);

    execute 'revoke all on function public.refresh_sales_daily_summary() from public, anon, authenticated';
    execute 'grant execute on function public.refresh_sales_daily_summary() to service_role';
  exception when others then
    raise notice 'refresh function not created: %', sqlerrm;
  end;
end $$;

-- Refresh every five minutes when pg_cron is available (the notification stack
-- already uses it). Without it, call public.refresh_sales_daily_summary()
-- manually or from an edge function.
do $$
declare
  v_job constant text := 'sales-daily-summary-refresh';
begin
  if to_regclass('cron.job') is null then
    raise notice 'pg_cron not installed - call public.refresh_sales_daily_summary() manually';
    return;
  end if;
  if not exists (select 1 from cron.job where jobname = v_job) then
    perform cron.schedule(v_job, '*/5 * * * *', 'select public.refresh_sales_daily_summary()');
    raise notice 'scheduled % every 5 minutes', v_job;
  end if;
end $$;

notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Verdict: realtime_tables should be 4, the rest true.
-- ---------------------------------------------------------------------------
select
  (select count(*) from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename in ('sales', 'held_tickets', 'items', 'notifications'))
    as realtime_tables,
  exists (select 1 from pg_indexes
           where schemaname = 'public'
             and indexname = 'sales_business_branch_created_idx') as window_index,
  to_regclass('public.sales_daily_summary') is not null as daily_view,
  to_regprocedure('public.sales_daily_summary_report(date,date)') is not null as report_rpc;
