-- Mobile-money collections and void refunds keep their channel attribution.
--
-- add_sale_payment gains the mobile_money method (whitelist now includes it)
-- and an optional p_payment_channel_id, validated against the sale's business
-- (active mobile-money channel only). The 7-argument overload is dropped and
-- replaced by the 8-argument form with a default, so existing named-argument
-- callers keep working.
--
-- void_sale copies payment_channel_id onto refund rows, so a void reverses
-- the exact provider balance the original receipt credited. Body is otherwise
-- identical to 20261210000003_sale_authorization_and_integrity.sql.

drop function if exists public.add_sale_payment(uuid, numeric, text, text, text, text, text);

create function public.add_sale_payment(
  p_sale_id uuid, p_amount numeric, p_method text, p_received_by text,
  p_received_by_name text, p_notes text default null,
  p_idempotency_key text default null,
  p_payment_channel_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_sale public.sales;
  v_amount numeric;
  v_due numeric;
  v_business uuid;
  v_channel public.payment_channels;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  select * into v_sale from public.sales where id = p_sale_id for update;
  if not found then raise exception 'Sale not found' using errcode = 'P0002'; end if;
  v_business := v_sale.business_id;
  if v_business is not null and not public.is_member(v_business) then
    raise exception 'not a member of business %', v_business using errcode = '42501';
  end if;
  if not (
    public.has_business_permission(v_business, 'pos.credit')
    or public.has_business_permission(v_business, 'pos.sell')
  ) then
    raise exception 'Payment collection permission required' using errcode = '42501';
  end if;
  perform set_config('app.sale_payment_rpc', 'on', true);
  if v_sale.voided_at is not null then raise exception 'This sale was voided'; end if;
  if p_idempotency_key is not null and exists (
    select 1 from public.sale_payments
    where business_id is not distinct from v_business
      and idempotency_key = p_idempotency_key
  ) then
    return to_jsonb(v_sale);
  end if;
  if p_method not in ('cash', 'card', 'transfer', 'credit', 'mobile_money') then
    raise exception 'Unsupported payment method';
  end if;
  if p_payment_channel_id is not null then
    select * into v_channel
      from public.payment_channels
     where id = p_payment_channel_id
       and business_id is not distinct from v_business;
    if not found then
      raise exception 'Payment channel not found for this business' using errcode = 'P0002';
    end if;
    if p_method <> 'mobile_money' or v_channel.kind <> 'mobile_money' or not v_channel.active then
      raise exception 'Payment channel "%" is not an active mobile-money channel',
        v_channel.name using errcode = '22023';
    end if;
  end if;
  if coalesce(p_amount, 0) <= 0 or p_amount > coalesce(v_sale.amount_due, 0) then
    raise exception 'Payment must be greater than zero and no greater than the outstanding balance';
  end if;
  v_amount := p_amount;
  insert into public.sale_payments
    (sale_id, business_id, amount, payment_method, payment_channel_id, received_by,
     received_by_name, notes, idempotency_key)
  values
    (p_sale_id, v_business, v_amount, p_method, p_payment_channel_id, v_uid,
     p_received_by_name, p_notes, p_idempotency_key);
  v_due := greatest(0, coalesce(v_sale.total, 0) - coalesce(v_sale.amount_paid, 0) - v_amount);
  update public.sales
     set amount_paid = coalesce(amount_paid, 0) + v_amount,
         amount_due = v_due,
         payment_status = case when v_due = 0 then 'paid' else 'partial' end,
         document_type = case when v_due = 0 then 'receipt' else 'invoice' end
   where id = p_sale_id
   returning * into v_sale;
  return to_jsonb(v_sale);
end;
$$;
grant execute on function public.add_sale_payment(uuid, numeric, text, text, text, text, text, uuid)
  to authenticated;

-- void_sale: identical to the authoritative version, except refund rows copy
-- the original payment's channel so provider balances unwind exactly.
create or replace function public.void_sale(
  p_sale_id uuid, p_reason text default null, p_movements jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_sale public.sales;
  v_name text;
  v_json jsonb;
begin
  if v_uid is null then raise exception 'authentication required' using errcode = '42501'; end if;
  select * into v_sale from public.sales where id = p_sale_id for update;
  if not found then raise exception 'Sale not found' using errcode = 'P0002'; end if;
  if v_sale.voided_at is not null then raise exception 'This sale is already voided'; end if;
  if v_sale.business_id is not null and not public.is_member(v_sale.business_id) then
    raise exception 'not a member of this business' using errcode = '42501';
  end if;
  if not public.has_business_permission(v_sale.business_id, 'sales.void') then
    raise exception 'sales.void permission required' using errcode = '42501';
  end if;
  select coalesce(display_name, username, email, 'Employee')
    into v_name from public.user_profiles where id = v_uid;
  perform set_config('app.sale_void_rpc', 'on', true);
  perform set_config('app.stock_internal', 'on', true);
  update public.sales
     set voided_at = now(), voided_by = v_uid, voided_by_name = v_name,
         void_reason = nullif(btrim(coalesce(p_reason, '')), '')
   where id = p_sale_id
   returning * into v_sale;

  select coalesce(jsonb_agg(jsonb_build_object(
    'business_id', coalesce(m.business_id, v_sale.business_id),
    'branch_id', coalesce(m.branch_id, v_sale.branch_id),
    'item_id', m.item_id, 'qty_base', -m.qty_base,
    'unit_cost', m.unit_cost, 'source_type', 'sale_void',
    'source_id', p_sale_id::text, 'source_line', m.source_line,
    'occurred_at', now(), 'actor_id', v_uid::text, 'actor_name', v_name,
    'reason', 'Voided sale ' || v_sale.number || ' - stock returned',
    'reversal_of', m.id)), '[]'::jsonb)
    into v_json
    from public.stock_movements m
   where m.source_type = 'sale' and m.source_id = p_sale_id::text
     and m.item_id is not null
     and exists (select 1 from public.items i where i.id = m.item_id);
  perform public.post_stock_movements(v_json, true);

  if exists (select 1 from public.sale_payments where sale_id = v_sale.id and amount > 0) then
    insert into public.sale_payments
      (business_id, sale_id, amount, payment_method, payment_channel_id, received_by, received_by_name, notes)
    select v_sale.business_id, null, -abs(p.amount), p.payment_method, p.payment_channel_id, v_uid, v_name,
      'Void refund - sale ' || v_sale.number
      from public.sale_payments p
     where p.sale_id = v_sale.id and p.amount > 0;
  elsif coalesce(v_sale.amount_paid, 0) > 0 then
    insert into public.sale_payments
      (business_id, sale_id, amount, payment_method, received_by, received_by_name, notes)
    values
      (v_sale.business_id, null, -abs(v_sale.amount_paid),
       case when v_sale.payment_method = 'partial' then 'cash' else v_sale.payment_method end,
       v_uid, v_name, 'Void refund - sale ' || v_sale.number);
  end if;

  if v_sale.customer_id is not null
     and exists (select 1 from public.customers c where c.id = v_sale.customer_id) then
    update public.customers
       set total_spent = coalesce(total_spent, 0) - coalesce(v_sale.total, 0),
           loyalty_points = coalesce(loyalty_points, 0)
             - coalesce(v_sale.loyalty_earned, 0)
             + coalesce(v_sale.loyalty_redeemed, 0)
     where id = v_sale.customer_id;
    if coalesce(v_sale.loyalty_earned, 0) <> coalesce(v_sale.loyalty_redeemed, 0) then
      insert into public.loyalty_transactions
        (business_id, customer_id, sale_id, points, type, notes, created_by)
      values
        (v_sale.business_id, v_sale.customer_id, v_sale.id,
         coalesce(v_sale.loyalty_redeemed, 0) - coalesce(v_sale.loyalty_earned, 0),
         'adjust', 'Void of sale ' || v_sale.number, v_uid);
    end if;
  end if;
  return to_jsonb(v_sale);
end;
$$;
grant execute on function public.void_sale(uuid, text, jsonb) to authenticated;

notify pgrst, 'reload schema';

select
  to_regprocedure('public.add_sale_payment(uuid,numeric,text,text,text,text,text,uuid)') is not null
    as collection_channel_supported,
  pg_get_functiondef('public.void_sale(uuid,text,jsonb)'::regprocedure)
    like '%p.payment_channel_id%' as void_refunds_keep_channel;
