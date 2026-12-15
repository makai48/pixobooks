-- Mobile-money checkout: commit_sale_authoritative accepts the mobile_money
-- tender with a validated provider channel, and client-invoice payments
-- can be attributed to a mobile-money channel (and counted in its balance).
--
-- commit_sale_authoritative below is byte-identical to
-- 20261210000003_sale_authorization_and_integrity.sql except:
--   * the payment-method whitelist gains 'mobile_money';
--   * a payment_channel_id on the payment payload is validated (active
--     mobile-money channel of the sale's business, mobile tender only);
--   * the payment row's method/channel are forced server-side so the
--     channel balance derivation always matches the sale tender.
--
-- Apply after 20261215000003 and 20261215000004. Idempotent: safe to re-run.


-- Client-invoice payments: channel attribution + method constraint.
alter table public.client_invoice_payments
  add column if not exists payment_channel_id uuid
    references public.payment_channels(id) on delete set null;

create index if not exists client_invoice_payments_channel_idx
  on public.client_invoice_payments (payment_channel_id)
  where payment_channel_id is not null;

do $$
declare
  r record;
begin
  for r in
    select conname
      from pg_constraint
     where conrelid = 'public.client_invoice_payments'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) like '%payment_method%'
  loop
    execute format('alter table public.client_invoice_payments drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.client_invoice_payments
  add constraint client_invoice_payments_payment_method_check
  check (payment_method in ('cash', 'card', 'transfer', 'credit', 'partial', 'mobile_money'));

create or replace function public.commit_sale_authoritative(
  p_sale jsonb,
  p_payment jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_business uuid := nullif(p_sale->>'business_id', '')::uuid;
  v_existing public.sales;
  v_row public.sales;
  v_moves jsonb;
  v_customer uuid := nullif(p_sale->>'customer_id', '')::uuid;
  v_customer_points numeric := 0;
  v_customer_business uuid;
  v_settings public.shop_settings;
  v_loyalty jsonb;
  v_lines jsonb := coalesce(p_sale->'lines', '[]'::jsonb);
  v_line jsonb;
  v_item public.items;
  v_qty numeric;
  v_unit_price numeric;
  v_discount_pct numeric;
  v_subtotal numeric := 0;
  v_line_discount numeric := 0;
  v_after_line numeric;
  v_order_pct numeric := coalesce(nullif(p_sale->>'order_discount_pct', '')::numeric, 0);
  v_order_value numeric;
  v_redeemed integer := coalesce(nullif(p_sale->>'loyalty_redeemed', '')::integer, 0);
  v_earned integer := 0;
  v_points_per numeric;
  v_value_per_point numeric;
  v_tax_rate numeric;
  v_loyalty_value numeric;
  v_taxable numeric;
  v_tax numeric;
  v_total numeric;
  v_tolerance numeric;
  v_method text := coalesce(nullif(p_sale->>'payment_method', ''), 'cash');
  v_paid numeric;
  v_due numeric;
  v_status text;
  v_doc_type text;
  v_cashier_name text;
  v_payload jsonb;
  v_payment jsonb;
  v_member_count integer := 0;
  v_channel_id uuid;
  v_channel public.payment_channels;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_business is null then
    select count(*) into v_member_count
      from public.business_members
     where user_id = v_uid;
    if v_member_count > 1 then
      raise exception 'business_id is required for multi-business accounts'
        using errcode = '42501';
    elsif v_member_count = 1 then
      select business_id into v_business
        from public.business_members
       where user_id = v_uid
       order by created_at
       limit 1;
    end if;
  end if;
  if v_business is not null and not public.is_member(v_business) then
    raise exception 'not a member of business %', v_business using errcode = '42501';
  end if;
  if not public.has_business_permission(v_business, 'pos.sell') then
    raise exception 'pos.sell permission required' using errcode = '42501';
  end if;
  if jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then
    raise exception 'Sale must contain at least one line' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(coalesce(v_business::text, 'main'), 0));
  select * into v_existing
    from public.sales
   where number = p_sale->>'number'
     and (v_business is null or business_id = v_business)
   limit 1;
  if found then
    if abs(coalesce(v_existing.total, 0) - coalesce(nullif(p_sale->>'total', '')::numeric, 0)) <= 0.01
       and to_jsonb(v_existing.lines) = coalesce(p_sale->'lines', '[]'::jsonb)
       and v_existing.customer_id is not distinct from v_customer
       and v_existing.payment_method = v_method then
      return jsonb_build_object('sale', to_jsonb(v_existing), 'duplicate', true);
    end if;
    raise exception 'Sale document conflict: number already belongs to a different sale'
      using errcode = '23505';
  end if;

  select * into v_settings
    from public.shop_settings
   where (v_business is not null and business_id = v_business)
      or (v_business is null and id = 'main')
   for update;
  if not found then raise exception 'Shop settings not found'; end if;

  select coalesce(display_name, username, email, 'Employee')
    into v_cashier_name
    from public.user_profiles
   where id = v_uid;
  v_cashier_name := coalesce(v_cashier_name, 'Employee');

  v_tax_rate := greatest(0, least(100, coalesce(v_settings.tax_rate, 0)));
  v_loyalty := coalesce(v_settings.loyalty, '{}'::jsonb);
  v_points_per := coalesce(nullif(v_loyalty->>'pointsPerDollar', '')::numeric, 1);
  v_value_per_point := coalesce(nullif(v_loyalty->>'dollarPerPoint', '')::numeric, 0.02);
  if coalesce((v_loyalty->>'enabled')::boolean, true) = false then
    v_points_per := 0;
    v_value_per_point := 0;
    if v_redeemed <> 0 or coalesce(nullif(p_sale->>'loyalty_earned', '')::integer, 0) <> 0 then
      raise exception 'Loyalty is disabled for this business';
    end if;
  end if;
  if v_order_pct < 0 or v_order_pct > 100 then
    raise exception 'Order discount percentage must be between 0 and 100';
  end if;
  if v_redeemed < 0 then raise exception 'Loyalty redemption cannot be negative'; end if;

  for v_line in select value from jsonb_array_elements(v_lines) loop
    select * into v_item
      from public.items
     where id = nullif(coalesce(v_line->>'itemId', v_line->>'item_id'), '')::uuid;
    if not found then raise exception 'Sale contains a missing inventory item'; end if;
    if v_business is not null and v_item.business_id is distinct from v_business then
      raise exception 'Sale item belongs to another business' using errcode = '42501';
    end if;
    v_qty := coalesce(nullif(v_line->>'qty', '')::numeric, 0);
    v_unit_price := coalesce(nullif(v_line->>'unitPrice', '')::numeric, -1);
    v_discount_pct := coalesce(nullif(v_line->>'discountPct', '')::numeric, 0);
    if v_qty <= 0 or v_unit_price < 0 or v_discount_pct < 0 or v_discount_pct > 100 then
      raise exception 'Sale line has an invalid quantity, price or discount';
    end if;
    v_subtotal := v_subtotal + (v_qty * v_unit_price);
    v_line_discount := v_line_discount
      + (v_qty * v_unit_price * v_discount_pct / 100);
  end loop;

  v_after_line := greatest(0, v_subtotal - v_line_discount);
  v_order_value := v_after_line * v_order_pct / 100;
  v_loyalty_value := v_redeemed * greatest(0, v_value_per_point);
  v_taxable := greatest(0, v_after_line - v_order_value - v_loyalty_value);
  v_tax := v_taxable * v_tax_rate / 100;
  v_total := v_taxable + v_tax;
  v_tolerance := greatest(0.005, power(10, -greatest(0, least(4, coalesce(v_settings.decimal_places, 2)))) / 2);

  if abs(coalesce(nullif(p_sale->>'subtotal', '')::numeric, 0) - v_subtotal) > v_tolerance
     or abs(coalesce(nullif(p_sale->>'line_discount_total', '')::numeric, 0) - v_line_discount) > v_tolerance
     or abs(coalesce(nullif(p_sale->>'order_discount_value', '')::numeric, 0) - v_order_value) > v_tolerance
     or abs(coalesce(nullif(p_sale->>'tax', '')::numeric, 0) - v_tax) > v_tolerance
     or abs(coalesce(nullif(p_sale->>'total', '')::numeric, 0) - v_total) > v_tolerance then
    raise exception 'Sale totals do not match the server calculation' using errcode = '22003';
  end if;

  if v_customer is not null then
    select coalesce(loyalty_points, 0), business_id
      into v_customer_points, v_customer_business
      from public.customers
     where id = v_customer
     for update;
    if not found then raise exception 'Customer not found'; end if;
    if v_business is not null and v_customer_business is distinct from v_business then
      raise exception 'Customer belongs to another business' using errcode = '42501';
    end if;
    if v_redeemed > v_customer_points then
      raise exception 'Not enough loyalty points' using errcode = '22003';
    end if;
  end if;

  if v_customer is not null and v_points_per > 0 then
    v_earned := floor(v_total * v_points_per);
  end if;
  if v_earned <> coalesce(nullif(p_sale->>'loyalty_earned', '')::integer, 0) then
    raise exception 'Loyalty earned does not match the server calculation' using errcode = '22003';
  end if;
  if v_redeemed > 0 and v_loyalty_value > v_after_line - v_order_value + v_tolerance then
    raise exception 'Loyalty redemption exceeds the payable basket value' using errcode = '22003';
  end if;

  if v_method not in ('cash', 'card', 'transfer', 'credit', 'partial', 'mobile_money') then
    raise exception 'Unsupported payment method';
  end if;
  if p_payment is not null and p_payment <> 'null'::jsonb then
    v_channel_id := nullif(p_payment->>'payment_channel_id', '')::uuid;
  end if;
  if v_channel_id is not null then
    if v_method <> 'mobile_money' then
      raise exception 'A payment channel can only be attributed to a mobile money payment'
        using errcode = '22023';
    end if;
    select * into v_channel
      from public.payment_channels
     where id = v_channel_id
       and business_id is not distinct from v_business;
    if not found then
      raise exception 'Payment channel not found for this business' using errcode = 'P0002';
    end if;
    if v_channel.kind <> 'mobile_money' or not v_channel.active then
      raise exception 'Payment channel "%" is not an active mobile-money channel',
        v_channel.name using errcode = '22023';
    end if;
  end if;
  if v_method = 'credit' then
    v_paid := 0;
    v_status := 'credit';
    v_doc_type := 'invoice';
  elsif v_method = 'partial' then
    v_paid := coalesce(nullif(p_sale->>'amount_paid', '')::numeric, -1);
    if v_paid < 0 or v_paid > v_total then raise exception 'Invalid partial payment amount'; end if;
    v_due := v_total - v_paid;
    v_status := case when v_due <= v_tolerance then 'paid' else 'partial' end;
    v_doc_type := case when v_due <= v_tolerance then 'receipt' else 'invoice' end;
  else
    v_paid := v_total;
    v_status := 'paid';
    v_doc_type := 'receipt';
  end if;
  v_due := greatest(0, v_total - v_paid);

  if abs(coalesce(nullif(p_sale->>'amount_due', '')::numeric, 0) - v_due) > v_tolerance
     or p_sale->>'payment_status' is distinct from v_status
     or p_sale->>'document_type' is distinct from v_doc_type then
    raise exception 'Sale payment state does not match the server calculation' using errcode = '22003';
  end if;
  if p_payment is not null and p_payment <> 'null'::jsonb then
    if abs(coalesce(nullif(p_payment->>'amount', '')::numeric, 0) - v_paid) > v_tolerance then
      raise exception 'Sale payment amount does not match the server calculation' using errcode = '22003';
    end if;
  elsif v_paid > 0 then
    raise exception 'A paid sale requires a payment row';
  end if;

  v_payload := p_sale || jsonb_build_object(
    'business_id', v_business,
    'cashier_id', v_uid,
    'cashier_name', v_cashier_name,
    'subtotal', v_subtotal,
    'line_discount_total', v_line_discount,
    'order_discount_value', v_order_value,
    'tax', v_tax,
    'total', v_total,
    'amount_paid', v_paid,
    'amount_due', v_due,
    'payment_status', v_status,
    'document_type', v_doc_type,
    'loyalty_earned', v_earned,
    'loyalty_redeemed', v_redeemed
  );
  insert into public.sales
  select * from jsonb_populate_record(
    null::public.sales,
    v_payload || jsonb_build_object(
      'created_at', coalesce(nullif(v_payload->>'created_at', '')::timestamptz, now()),
      'updated_at', coalesce(nullif(v_payload->>'updated_at', '')::timestamptz, now())
    )
  )
  returning * into v_row;

  if p_payment is not null and p_payment <> 'null'::jsonb then
    v_payment := p_payment || jsonb_build_object(
      'sale_id', v_row.id,
      'business_id', v_business,
      'amount', v_paid,
      'payment_method', case when v_method = 'partial' then 'cash' else v_method end,
      'payment_channel_id', v_channel_id,
      'received_by', v_uid,
      'received_by_name', v_cashier_name
    );
    insert into public.sale_payments
    select * from jsonb_populate_record(null::public.sale_payments, v_payment);
  end if;

  v_moves := public.build_sale_movements_authoritative(
    v_payload, v_row.id, v_business, v_uid::text, v_cashier_name
  );
  perform set_config('app.commit_sale_rpc', 'on', true);
  perform set_config('app.stock_internal', 'on', true);
  perform public.post_stock_movements(v_moves, true);

  if v_customer is not null then
    update public.customers
       set total_spent = coalesce(total_spent, 0) + v_total,
           loyalty_points = coalesce(loyalty_points, 0) + v_earned - v_redeemed
     where id = v_customer;
    if v_earned <> 0 then
      insert into public.loyalty_transactions
        (business_id, customer_id, sale_id, points, type, notes, created_by)
      values
        (v_business, v_customer, v_row.id, v_earned, 'earn',
         'Earned from sale ' || v_row.number, v_uid);
    end if;
    if v_redeemed <> 0 then
      insert into public.loyalty_transactions
        (business_id, customer_id, sale_id, points, type, notes, created_by)
      values
        (v_business, v_customer, v_row.id, -v_redeemed, 'redeem',
         'Redeemed on sale ' || v_row.number, v_uid);
    end if;
  end if;

  update public.shop_settings
     set invoice = jsonb_set(
       coalesce(invoice, '{}'::jsonb), '{nextNumber}',
       to_jsonb(coalesce((invoice->>'nextNumber')::integer, 0) + 1), true
     ),
         updated_at = now()
   where (v_business is not null and business_id = v_business)
      or (v_business is null and id = 'main');

  insert into public.attendance
    (business_id, employee_id, employee_name, date, status, hours, notes)
  select v_business, v_uid, v_cashier_name, current_date, 'present', 8,
    'Auto-logged via sale ' || v_row.number
  where not exists (
    select 1 from public.attendance
    where employee_id = v_uid and date = current_date
  );

  return jsonb_build_object('sale', to_jsonb(v_row), 'duplicate', false);
end;
$$;
grant execute on function public.commit_sale_authoritative(jsonb, jsonb) to authenticated;

create or replace function public.payment_channel_balance(p_channel_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(c.opening_balance, 0)
       + case
           when c.kind = 'cash' then
             coalesce((
               select sum(sp.amount)
                 from public.sale_payments sp
                where sp.business_id is not distinct from c.business_id
                  and lower(btrim(coalesce(sp.payment_method, ''))) = 'cash'
             ), 0)
             + coalesce((
               select sum(s.amount_paid)
                 from public.sales s
                where s.business_id is not distinct from c.business_id
                  and lower(btrim(coalesce(s.payment_method, ''))) in ('cash', 'partial')
                  and s.voided_at is null
                  and not exists (
                    select 1 from public.sale_payments sp
                     where sp.sale_id = s.id
                  )
             ), 0)
             - coalesce((
               select sum(e.amount)
                 from public.expenses e
                where e.business_id is not distinct from c.business_id
                  and lower(btrim(coalesce(e.payment_method, ''))) = 'cash'
             ), 0)
             - coalesce((
               select sum(d.amount)
                 from public.bank_deposits d
                where d.business_id is not distinct from c.business_id
             ), 0)
           when c.kind = 'bank' then
             coalesce((
               select sum(d.amount)
                 from public.bank_deposits d
                where d.business_id is not distinct from c.business_id
             ), 0)
             + coalesce((
               select sum(sp.amount)
                 from public.sale_payments sp
                where sp.business_id is not distinct from c.business_id
                  and lower(btrim(coalesce(sp.payment_method, ''))) in ('card', 'transfer', 'bank')
             ), 0)
             + coalesce((
               select sum(s.amount_paid)
                 from public.sales s
                where s.business_id is not distinct from c.business_id
                  and lower(btrim(coalesce(s.payment_method, ''))) in ('card', 'transfer', 'bank')
                  and s.voided_at is null
                  and not exists (
                    select 1 from public.sale_payments sp
                     where sp.sale_id = s.id
                  )
             ), 0)
             - coalesce((
               select sum(e.amount)
                 from public.expenses e
                where e.business_id is not distinct from c.business_id
                  and lower(btrim(coalesce(e.payment_method, ''))) in ('card', 'transfer', 'bank')
             ), 0)
           when c.kind = 'mobile_money' then
             -- Explicitly attributed receipts belong to this channel alone.
             coalesce((
               select sum(sp.amount)
                 from public.sale_payments sp
                where sp.payment_channel_id = c.id
             ), 0)
              -- Client-invoice mobile receipts attributed to this channel.
              + coalesce((
                select sum(cip.amount)
                  from public.client_invoice_payments cip
                 where cip.payment_channel_id = c.id
                   and not coalesce(cip.cancelled, false)
              ), 0)
             -- Unattributed legacy mobile receipts pool only in generic MoMo.
             + case when c.code = 'mobile_money' then coalesce((
               select sum(sp.amount)
                 from public.sale_payments sp
                where sp.business_id is not distinct from c.business_id
                  and sp.payment_channel_id is null
                  and lower(btrim(coalesce(sp.payment_method, ''))) in ('mobile_money', 'momo')
             ), 0) else 0 end
              + case when c.code = 'mobile_money' then coalesce((
                select sum(cip.amount)
                  from public.client_invoice_payments cip
                 where cip.business_id is not distinct from c.business_id
                   and cip.payment_channel_id is null
                   and not coalesce(cip.cancelled, false)
                   and lower(btrim(coalesce(cip.payment_method, ''))) in ('mobile_money', 'momo')
              ), 0) else 0 end
             + case when c.code = 'mobile_money' then coalesce((
               select sum(s.amount_paid)
                 from public.sales s
                where s.business_id is not distinct from c.business_id
                  and lower(btrim(coalesce(s.payment_method, ''))) in ('mobile_money', 'momo')
                  and s.voided_at is null
                  and not exists (
                    select 1 from public.sale_payments sp
                     where sp.sale_id = s.id
                  )
             ), 0) else 0 end
             - coalesce((
               select sum(e.amount)
                 from public.expenses e
                where e.payment_channel_id = c.id
             ), 0)
             - case when c.code = 'mobile_money' then coalesce((
               select sum(e.amount)
                 from public.expenses e
                where e.business_id is not distinct from c.business_id
                  and e.payment_channel_id is null
                  and lower(btrim(coalesce(e.payment_method, ''))) in ('mobile_money', 'momo')
             ), 0) else 0 end
           else 0
         end
       + coalesce((select sum(e.amount) from public.payment_channel_entries e
                    where e.channel_id = c.id), 0)
    from public.payment_channels c
   where c.id = p_channel_id;
$$;

notify pgrst, 'reload schema';

select
  pg_get_functiondef('public.commit_sale_authoritative(jsonb,jsonb)'::regprocedure)
    like '%mobile_money%' as checkout_accepts_mobile_money,
  pg_get_functiondef('public.payment_channel_balance(uuid)'::regprocedure)
    like '%client_invoice_payments%' as client_payments_in_balance;
