-- Notification convergence repair.
--
-- Root cause fixed here: migration 13's apply-time sweep invoked the evaluator
-- as SQL-editor postgres, but the evaluator only processed businesses visible
-- to auth.uid(). It therefore swept zero businesses. This migration adds a
-- transaction-local migration flag, performs the sweep for every business,
-- removes the read/dismissed guard from both cleanup helpers, and redeclares
-- create_notification with update-in-place conflict handling.
--
-- Result: one current live row per notification kind; all older rows of that
-- kind are dismissed regardless of read state. A changed count updates the
-- existing bucket row rather than creating a second list entry.

create or replace function public.dismiss_notifications_for(p_business uuid, p_prefix text)
returns integer language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  update public.notifications set dismissed_at = now()
   where business_id = p_business
     and left(dedupe_key, length(p_prefix)) = p_prefix;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create or replace function public.dismiss_notifications_except(p_business uuid, p_prefix text, p_keep_key text)
returns integer language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  update public.notifications set dismissed_at = now()
   where business_id = p_business
     and left(dedupe_key, length(p_prefix)) = p_prefix
     and dedupe_key <> p_keep_key;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.dismiss_notifications_for(uuid, text) from public, anon;
revoke all on function public.dismiss_notifications_except(uuid, text, text) from public, anon;
grant execute on function public.dismiss_notifications_for(uuid, text) to authenticated, service_role;
grant execute on function public.dismiss_notifications_except(uuid, text, text) to authenticated, service_role;

create or replace function public.create_notification(
  p_business_id uuid,
  p_kind text,
  p_title text,
  p_body text default '',
  p_link text default null,
  p_meta jsonb default '{}'::jsonb,
  p_dedupe_key text default null,
  p_severity text default null,
  p_source text default 'system'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_engine boolean := coalesce(current_setting('pixo.notification_engine', true), '') = '1';
  v_kind_row public.notification_kinds%rowtype;
  v_policy public.notification_policies%rowtype;
  v_severity text;
  v_key text;
  v_inserted integer := 0;
  v_mine integer := 0;
begin
  if not v_service and not v_engine then
    if v_caller is null then
      raise exception 'Not authenticated';
    end if;
    if not public.is_member(p_business_id) then
      raise exception 'Not a member of this workspace';
    end if;
  end if;

  if p_business_id is null then
    raise exception 'A business is required';
  end if;

  select * into v_kind_row
    from public.notification_kinds
   where kind = p_kind;
  if not found then
    raise exception 'Unknown notification kind: %', p_kind;
  end if;
  if not v_kind_row.enabled then
    return jsonb_build_object('created', 0, 'kind', p_kind, 'reason', 'disabled');
  end if;

  select * into v_policy
    from public.notification_policies
   where business_id = p_business_id and kind = p_kind;
  if not found then
    return jsonb_build_object('created', 0, 'kind', p_kind, 'reason', 'no_policy');
  end if;
  if not v_policy.enabled then
    return jsonb_build_object('created', 0, 'kind', p_kind, 'reason', 'policy_off');
  end if;

  v_severity := coalesce(p_severity, v_kind_row.severity);
  v_key := coalesce(nullif(trim(p_dedupe_key), ''), p_kind);

  if not v_service and not v_engine and not public.is_privileged(p_business_id) then
    if not exists (
      select 1
        from public.notification_recipients_for(p_business_id, p_kind) r
       where r.user_id = v_caller
    ) then
      raise exception 'Your role cannot raise % notifications', p_kind;
    end if;
  end if;

  insert into public.notifications (
    business_id, user_id, kind, severity, title, body,
    link, meta, dedupe_key, source
  )
  select
    p_business_id, r.user_id, p_kind, v_severity, p_title,
    coalesce(p_body, ''), p_link, coalesce(p_meta, '{}'::jsonb), v_key, p_source
  from public.notification_recipients_for(p_business_id, p_kind) r
  on conflict (business_id, user_id, dedupe_key) do update
    set title = excluded.title,
        body = excluded.body,
        link = excluded.link,
        meta = excluded.meta,
        severity = excluded.severity,
        source = excluded.source,
        created_at = now(),
        read_at = null,
        dismissed_at = null
    where (notifications.title, notifications.body, notifications.link,
           notifications.meta, notifications.severity)
          is distinct from
          (excluded.title, excluded.body, excluded.link,
           excluded.meta, excluded.severity);

  get diagnostics v_inserted = row_count;

  select count(*) into v_mine
    from public.notifications
   where business_id = p_business_id
     and user_id = v_caller
     and dedupe_key = v_key
     and read_at is null
     and dismissed_at is null;

  return jsonb_build_object(
    'created', v_inserted,
    'kind', p_kind,
    'dedupe_key', v_key,
    'mine', v_mine
  );
end;
$$;

create or replace function public.evaluate_notification_rules(p_business_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business uuid;
  v_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_migration boolean := coalesce(current_setting('pixo.notification_migration', true), '') = '1';
  v_total integer := 0;
  v_tz text := 'UTC';
  v_today date;
  v_month text;
  v_month_start date;
  v_now_ts timestamptz := now();
  v_count integer;
  v_names text;
  v_num numeric;
  v_num2 numeric;
  v_last_date date;
  v_closing time;
  v_setting public.notification_settings%rowtype;
begin
  -- The engine flag lets create_notification() skip the "you may only raise
  -- what you receive" check: the caller already proved membership below.
  perform set_config('pixo.notification_engine', '1', true);

  for v_business in
    select b.id
      from public.businesses b
     where (p_business_id is null or b.id = p_business_id)
       and (v_service or v_migration or public.is_member(b.id))
  loop
    v_count := 0;

    -- Shop timezone drives every date boundary in the rules.
    begin
      select coalesce(ss.timezone, 'UTC') into v_tz
        from public.shop_settings ss
       where ss.business_id = v_business
       limit 1;
    exception when others then
      v_tz := null;
    end;
    if v_tz is null then
      begin
        select coalesce(ss.timezone, 'UTC') into v_tz
          from public.shop_settings ss
         where ss.id = 'main'
         limit 1;
      exception when others then
        v_tz := 'UTC';
      end;
    end if;
    if v_tz is null then
      v_tz := 'UTC';
    end if;

    v_today := (v_now_ts at time zone v_tz)::date;
    v_month := to_char(v_today, 'YYYY-MM');
    v_month_start := date_trunc('month', v_now_ts at time zone v_tz)::date;

    select * into v_setting
      from public.notification_settings
     where business_id = v_business;
    v_closing := coalesce(v_setting.closing_reminder_time, '19:00'::time);

    ------------------------------------------------------------------
    -- Low stock
    ------------------------------------------------------------------
    begin
      select count(*), coalesce(string_agg(i.name, ', ' order by i.stock asc), '')
        into v_count, v_names
        from public.items i
       where i.business_id = v_business
         and (
           i.item_type in ('material', 'intermediate', 'ready')
           or (i.item_type is null and coalesce(i.is_material, false))
         )
         and coalesce(i.stock, 0) <= coalesce(i.low_stock_threshold, 10);

      if v_count > 0 then
        perform public.create_notification(
          v_business, 'stock.low',
          format('%s product%s at or below the reorder level', v_count, case when v_count = 1 then '' else 's' end),
          left(v_names, 300),
          '/inventory',
          jsonb_build_object('count', v_count),
          'stock.low:' || v_today::text,
          'warning'
        );
        perform public.dismiss_notifications_except(v_business, 'stock.low:', 'stock.low:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'stock.low:');
      end if;
    exception when others then
      null;
    end;

    ------------------------------------------------------------------
    -- Stock take overdue
    ------------------------------------------------------------------
    begin
      select max(sa.adjustment_date) into v_last_date
        from public.stock_adjustments sa
       where sa.business_id = v_business
         and sa.adjustment_type = 'stocktake';

      if v_last_date is null or v_last_date < (v_today - 7) then
        perform public.create_notification(
          v_business, 'stock.take.due',
          'Stock take due',
          case when v_last_date is null
               then 'No stock take has been recorded yet. Count the shelves to keep the ledger honest.'
               else 'The last stock take was on ' || v_last_date::text || '. Count the shelves to keep the ledger honest.'
          end,
          '/stock-taking',
          jsonb_build_object('last_stock_take', v_last_date),
          'stock.take.due:' || v_today::text
        );
        perform public.dismiss_notifications_except(v_business, 'stock.take.due:', 'stock.take.due:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'stock.take.due:');
      end if;
    exception when others then
      null;
    end;

    ------------------------------------------------------------------
    -- Purchase orders in flight / overdue / stale drafts
    ------------------------------------------------------------------
    begin
      select count(*) into v_count
        from public.purchase_orders po
       where po.business_id = v_business
         and po.status = 'ordered';

      if v_count > 0 then
        perform public.create_notification(
          v_business, 'po.progress',
          format('%s purchase order%s awaiting delivery', v_count, case when v_count = 1 then '' else 's' end),
          'Follow up with the supplier so the shelf is restocked before the next selling day.',
          '/purchase-orders',
          jsonb_build_object('count', v_count),
          'po.progress:' || v_today::text
        );
        perform public.dismiss_notifications_except(v_business, 'po.progress:', 'po.progress:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'po.progress:');
      end if;

      select count(*), coalesce(string_agg(po.number || ' (' || po.vendor || ')', ', '), '')
        into v_count, v_names
        from public.purchase_orders po
       where po.business_id = v_business
         and po.status = 'ordered'
         and po.expected_date is not null
         and po.expected_date < v_today;

      if v_count > 0 then
        perform public.create_notification(
          v_business, 'po.overdue',
          format('%s purchase order%s past the expected date', v_count, case when v_count = 1 then '' else 's' end),
          left(v_names, 300),
          '/purchase-orders',
          jsonb_build_object('count', v_count),
          'po.overdue:' || v_today::text,
          'critical'
        );
        perform public.dismiss_notifications_except(v_business, 'po.overdue:', 'po.overdue:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'po.overdue:');
      end if;

      select count(*) into v_count
        from public.purchase_orders po
       where po.business_id = v_business
         and po.status = 'draft'
         and po.created_at < v_now_ts - interval '3 days';

      if v_count > 0 then
        perform public.create_notification(
          v_business, 'po.draft.stale',
          format('%s purchase order%s still in draft', v_count, case when v_count = 1 then '' else 's' end),
          'Send the order or remove the draft so stock planning stays accurate.',
          '/purchase-orders',
          jsonb_build_object('count', v_count),
          'po.draft.stale:' || v_today::text
        );
        perform public.dismiss_notifications_except(v_business, 'po.draft.stale:', 'po.draft.stale:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'po.draft.stale:');
      end if;
    exception when others then
      null;
    end;

    ------------------------------------------------------------------
    -- Monthly peak sales + top customer
    ------------------------------------------------------------------
    begin
      with monthly as (
        select to_char(date_trunc('month', s.created_at at time zone v_tz), 'YYYY-MM') as mth,
               sum(coalesce(s.total, 0)) as revenue
          from public.sales s
         where s.business_id = v_business
           and s.voided_at is null
         group by 1
      )
      select
        (select revenue from monthly where mth = v_month),
        (select max(revenue) from monthly where mth < v_month)
        into v_num, v_num2;

      if v_num is not null and v_num2 is not null and v_num > v_num2 then
        perform public.create_notification(
          v_business, 'sales.peak.month',
          'A new record month',
          'This month is the best trading month so far. Keep the winning products in stock.',
          '/statistics',
          jsonb_build_object('revenue', round(v_num, 2)),
          'sales.peak.month:' || v_month
        );
        perform public.dismiss_notifications_except(v_business, 'sales.peak.month:', 'sales.peak.month:' || v_month);
      end if;

      select c.name, sum(coalesce(s.total, 0))
        into v_names, v_num
        from public.sales s
        join public.customers c on c.id = s.customer_id
       where s.business_id = v_business
         and s.voided_at is null
         and s.customer_id is not null
         and date_trunc('month', s.created_at at time zone v_tz) = v_month_start::timestamp
       group by c.name
       order by 2 desc
       limit 1;

      if v_names is not null then
        perform public.create_notification(
          v_business, 'sales.top.customer',
          'Top customer this month',
          v_names || ' is bringing in the most revenue this month.',
          '/customers',
          jsonb_build_object('customer', v_names, 'revenue', round(v_num, 2)),
          'sales.top.customer:' || v_month
        );
        perform public.dismiss_notifications_except(v_business, 'sales.top.customer:', 'sales.top.customer:' || v_month);
      end if;
    exception when others then
      null;
    end;

    ------------------------------------------------------------------
    -- Daily closing + closing variance
    ------------------------------------------------------------------
    begin
      if (v_now_ts at time zone v_tz)::time >= v_closing then
        select count(*) into v_count
          from public.daily_balancing db
         where db.business_id = v_business
           and db.balance_date = v_today;

        if v_count = 0 then
          perform public.create_notification(
            v_business, 'closing.due',
            'Close the day',
            'The till for ' || v_today::text || ' has not been balanced yet. Count the cash and record the closing balance.',
            '/financial-statements',
            jsonb_build_object('date', v_today::text),
            'closing.due:' || v_today::text
          );
          perform public.dismiss_notifications_except(v_business, 'closing.due:', 'closing.due:' || v_today::text);
        else
          perform public.dismiss_notifications_for(v_business, 'closing.due:');
        end if;
      end if;

      select count(*), coalesce(sum(abs(coalesce(db.variance, 0))), 0)
        into v_count, v_num
        from public.daily_balancing db
       where db.business_id = v_business
         and db.balance_date = v_today
         and db.variance is not null
         and abs(db.variance) > 0.01;

      if v_count > 0 then
        perform public.create_notification(
          v_business, 'closing.variance',
          format('%s cash variance on today''s closing', v_count),
          'The counted cash does not match the ledger. Review the till before the next trading day.',
          '/financial-statements',
          jsonb_build_object('count', v_count, 'amount', round(v_num, 2)),
          'closing.variance:' || v_today::text,
          'critical'
        );
        perform public.dismiss_notifications_except(v_business, 'closing.variance:', 'closing.variance:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'closing.variance:');
      end if;
    exception when others then
      null;
    end;

    ------------------------------------------------------------------
    -- Drawings exceeding expenses (month to date)
    ------------------------------------------------------------------
    begin
      select
        coalesce(sum(case when e.category = 'Drawings' then e.amount else 0 end), 0),
        coalesce(sum(case when e.category <> 'Drawings' then e.amount else 0 end), 0)
        into v_num, v_num2
        from public.expenses e
       where e.business_id = v_business
         and e.expense_date >= v_month_start;

      if v_num > v_num2 and v_num > 0 then
        perform public.create_notification(
          v_business, 'drawings.exceed.expenses',
          'Drawings exceed expenses this month',
          format('Drawings total %s while recorded expenses are %s. Confirm every withdrawal was authorised.', round(v_num, 2), round(v_num2, 2)),
          '/expenses',
          jsonb_build_object('drawings', round(v_num, 2), 'expenses', round(v_num2, 2)),
          'drawings.exceed.expenses:' || v_month,
          'critical'
        );
        perform public.dismiss_notifications_except(v_business, 'drawings.exceed.expenses:', 'drawings.exceed.expenses:' || v_month);
      else
        perform public.dismiss_notifications_for(v_business, 'drawings.exceed.expenses:');
      end if;
    exception when others then
      null;
    end;

    ------------------------------------------------------------------
    -- Client invoices overdue
    ------------------------------------------------------------------
    begin
      select count(*), coalesce(sum(coalesce(ci.amount_due, 0)), 0)
        into v_count, v_num
        from public.client_invoices ci
       where ci.business_id = v_business
         and ci.status <> 'cancelled'
         and coalesce(ci.amount_due, 0) > 0
         and ci.due_date is not null
         and ci.due_date < v_today;

      if v_count > 0 then
        perform public.create_notification(
          v_business, 'client.invoice.overdue',
          format('%s client invoice%s past due', v_count, case when v_count = 1 then '' else 's' end),
          format('%s is outstanding and needs chasing.', round(v_num, 2)),
          '/client-billing',
          jsonb_build_object('count', v_count, 'amount', round(v_num, 2)),
          'client.invoice.overdue:' || v_today::text
        );
        perform public.dismiss_notifications_except(v_business, 'client.invoice.overdue:', 'client.invoice.overdue:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'client.invoice.overdue:');
      end if;
    exception when others then
      null;
    end;

    ------------------------------------------------------------------
    -- Quotes waiting for a decision
    ------------------------------------------------------------------
    begin
      select count(*) into v_count
        from public.quotes q
       where q.business_id = v_business
         and q.status in ('draft', 'sent')
         and q.created_at < v_now_ts - interval '7 days';

      if v_count > 0 then
        perform public.create_notification(
          v_business, 'quote.stale',
          format('%s quote%s waiting for an answer', v_count, case when v_count = 1 then '' else 's' end),
          'Follow up with the customer so the quote turns into an order.',
          '/quotes',
          jsonb_build_object('count', v_count),
          'quote.stale:' || v_today::text
        );
        perform public.dismiss_notifications_except(v_business, 'quote.stale:', 'quote.stale:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'quote.stale:');
      end if;
    exception when others then
      null;
    end;

    ------------------------------------------------------------------
    -- Team: approvals waiting + attendance
    ------------------------------------------------------------------
    begin
      select count(*) into v_count
        from public.account_approval_requests ar
       where ar.business_id = v_business
         and ar.status in ('pending', 'pending_first_login', 'pending_approval');

      if v_count > 0 then
        perform public.create_notification(
          v_business, 'staff.approval.pending',
          format('%s account request%s waiting', v_count, case when v_count = 1 then '' else 's' end),
          'Approve or decline the pending account so the team can get to work.',
          '/account-approvals',
          jsonb_build_object('count', v_count),
          'staff.approval.pending:' || v_today::text
        );
        perform public.dismiss_notifications_except(v_business, 'staff.approval.pending:', 'staff.approval.pending:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'staff.approval.pending:');
      end if;
    exception when others then
      null;
    end;

    begin
      select count(*) into v_count
        from public.attendance a
       where a.business_id = v_business
         and a.date = v_today;

      select count(*) into v_num2
        from public.business_members bm
        join public.user_profiles up on up.id = bm.user_id
       where bm.business_id = v_business
         and coalesce(up.active, true);

      if coalesce(v_num2, 0) > coalesce(v_count, 0) then
        perform public.create_notification(
          v_business, 'attendance.missing',
          'Attendance not marked',
          format('%s team member(s) have no attendance record today.', coalesce(v_num2, 0) - coalesce(v_count, 0)),
          '/employees',
          jsonb_build_object('missing', coalesce(v_num2, 0) - coalesce(v_count, 0)),
          'attendance.missing:' || v_today::text
        );
        perform public.dismiss_notifications_except(v_business, 'attendance.missing:', 'attendance.missing:' || v_today::text);
      else
        perform public.dismiss_notifications_for(v_business, 'attendance.missing:');
      end if;
    exception when others then
      null;
    end;

    v_total := v_total + 1;
  end loop;

  return v_total;
end;
$$;

grant execute on function public.create_notification(uuid, text, text, text, text, jsonb, text, text, text) to authenticated, service_role;
grant execute on function public.evaluate_notification_rules(uuid) to authenticated, service_role;
notify pgrst, 'reload schema';

do $$
begin
  perform set_config('pixo.notification_migration', '1', true);
  perform public.evaluate_notification_rules(null);
exception when others then
  raise exception 'notification migration sweep failed: %', sqlerrm;
end $$;

select
  to_regprocedure('public.create_notification(uuid, text, text, text, text, jsonb, text, text, text)') is not null as create_ready,
  to_regprocedure('public.dismiss_notifications_for(uuid, text)') is not null as dismiss_ready,
  to_regprocedure('public.dismiss_notifications_except(uuid, text, text)') is not null as supersede_ready,
  to_regprocedure('public.evaluate_notification_rules(uuid)') is not null as evaluator_ready;
