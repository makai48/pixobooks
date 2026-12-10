-- Sale authorization and integrity hardening.
--
-- This migration closes the gap between the UI permission model and the
-- database, then makes the authoritative checkout RPC derive its accounting
-- fields inside the transaction. Existing valid offline sale snapshots remain
-- valid; the server validates their aggregates instead of replacing their
-- unit prices.

create or replace function public.has_business_permission(
  p_business_id uuid,
  p_permission text
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.business_members bm
    where bm.user_id = auth.uid()
      and (p_business_id is null or bm.business_id = p_business_id)
      and bm.role in ('owner', 'admin', 'manager')
  )
  or (
    p_business_id is null
    and exists (
      select 1
      from public.user_profiles legacy
      where legacy.id = auth.uid()
        and lower(coalesce(legacy.role::text, '')) in ('owner', 'admin', 'manager')
    )
  )
  or (
    auth.uid() is not null
    and p_permission is not null
    and p_permission = any(public.profile_permission_list(auth.uid()))
    and (
      p_business_id is null
      or public.is_member(p_business_id)
    )
  );
$$;

revoke all on function public.has_business_permission(uuid, text) from public, anon;
grant execute on function public.has_business_permission(uuid, text) to authenticated;

-- Direct table writes are not a sale API. Checkout, payment collection and
-- voids use SECURITY DEFINER RPCs, which remain able to write as the owner.
revoke insert, update, delete on public.sales, public.sale_payments
  from anon, authenticated;

-- Replace member-wide DML policies with action-specific policies. Reads are
-- restricted too, while a cashier may still read their own sales for POS
-- receipts and attendance.
drop policy if exists sales_tenant_read on public.sales;
drop policy if exists sales_tenant_insert on public.sales;
drop policy if exists sales_tenant_update on public.sales;
drop policy if exists sales_tenant_delete on public.sales;
create policy sales_permission_read on public.sales
  for select to authenticated
  using (
    public.is_member(business_id)
    and (
      public.has_business_permission(business_id, 'sales.view')
      or (
        cashier_id = auth.uid()
        and public.has_business_permission(business_id, 'pos.sell')
      )
    )
  );

drop policy if exists sale_payments_tenant_read on public.sale_payments;
drop policy if exists sale_payments_tenant_insert on public.sale_payments;
drop policy if exists sale_payments_tenant_update on public.sale_payments;
drop policy if exists sale_payments_tenant_delete on public.sale_payments;
create policy sale_payments_permission_read on public.sale_payments
  for select to authenticated
  using (
    public.is_member(business_id)
    and (
      public.has_business_permission(business_id, 'sales.view')
      or (
        public.has_business_permission(business_id, 'pos.sell')
        and exists (
          select 1
          from public.sales s
          where s.id = sale_payments.sale_id
            and s.cashier_id = auth.uid()
        )
      )
    )
  );

drop policy if exists items_tenant_insert on public.items;
drop policy if exists items_tenant_update on public.items;
drop policy if exists items_tenant_delete on public.items;
drop policy if exists items_tenant_read on public.items;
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

drop policy if exists purchase_orders_tenant_read on public.purchase_orders;
drop policy if exists purchase_orders_tenant_insert on public.purchase_orders;
drop policy if exists purchase_orders_tenant_update on public.purchase_orders;
drop policy if exists purchase_orders_tenant_delete on public.purchase_orders;
create policy purchase_orders_permission_read on public.purchase_orders
  for select to authenticated
  using (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'po.view')
  );
create policy purchase_orders_permission_insert on public.purchase_orders
  for insert to authenticated
  with check (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'po.manage')
  );
create policy purchase_orders_permission_update on public.purchase_orders
  for update to authenticated
  using (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'po.manage')
  )
  with check (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'po.manage')
  );
create policy purchase_orders_permission_delete on public.purchase_orders
  for delete to authenticated
  using (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'po.delete')
  );

drop policy if exists held_tickets_tenant_read on public.held_tickets;
drop policy if exists held_tickets_tenant_insert on public.held_tickets;
drop policy if exists held_tickets_tenant_update on public.held_tickets;
drop policy if exists held_tickets_tenant_delete on public.held_tickets;
create policy held_tickets_permission_read on public.held_tickets
  for select to authenticated
  using (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'pos.hold')
  );
create policy held_tickets_permission_insert on public.held_tickets
  for insert to authenticated
  with check (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'pos.hold')
  );
create policy held_tickets_permission_update on public.held_tickets
  for update to authenticated
  using (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'pos.hold')
  )
  with check (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'pos.hold')
  );
create policy held_tickets_permission_delete on public.held_tickets
  for delete to authenticated
  using (
    public.is_member(business_id)
    and public.has_business_permission(business_id, 'pos.hold')
  );

-- Inventory ledger rows are written by stock RPCs, not by PostgREST.
drop policy if exists stock_adjustments_tenant_read on public.stock_adjustments;
drop policy if exists stock_adjustments_tenant_insert on public.stock_adjustments;
drop policy if exists stock_adjustments_tenant_update on public.stock_adjustments;
drop policy if exists stock_adjustments_tenant_delete on public.stock_adjustments;
create policy stock_adjustments_permission_read on public.stock_adjustments
  for select to authenticated
  using (
    public.is_member(business_id)
    and (
      public.has_business_permission(business_id, 'inventory.view')
      or public.has_business_permission(business_id, 'inventory.adjust')
      or public.has_business_permission(business_id, 'inventory.import')
    )
  );
revoke insert, update, delete on public.stock_adjustments from anon, authenticated;

-- Security-definer inventory/receiving RPCs bypass table RLS, so their
-- transaction-local paths get an explicit permission trigger as well.
create or replace function public.guard_stock_adjustment_permission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not (
    public.has_business_permission(new.business_id, 'inventory.adjust')
    or public.has_business_permission(new.business_id, 'inventory.edit')
    or public.has_business_permission(new.business_id, 'inventory.import')
  ) then
    raise exception 'inventory.adjust permission required' using errcode = '42501';
  end if;
  return new;
end;
$$;
drop trigger if exists stock_adjustment_permission_guard on public.stock_adjustments;
create trigger stock_adjustment_permission_guard
before insert on public.stock_adjustments
for each row execute function public.guard_stock_adjustment_permission();

create or replace function public.guard_purchase_order_receive_permission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(current_setting('app.receive_po_rpc', true), '') = 'on'
     and not public.has_business_permission(new.business_id, 'po.receive') then
    raise exception 'po.receive permission required' using errcode = '42501';
  end if;
  return new;
end;
$$;
drop trigger if exists purchase_order_receive_permission_guard on public.purchase_orders;
create trigger purchase_order_receive_permission_guard
before update on public.purchase_orders
for each row execute function public.guard_purchase_order_receive_permission();

create or replace function public.guard_purchase_order_receipt_integrity()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(current_setting('app.receive_po_rpc', true), '') = 'on' then
    return new;
  end if;
  if old.status = 'received'
     or new.status = 'received'
     or exists (
       select 1
       from jsonb_array_elements(coalesce(old.lines, '[]'::jsonb)) line
       where greatest(
         coalesce(nullif(line->>'receivedBaseQty', '')::numeric, 0),
         coalesce(nullif(line->>'receivedEnteredQty', '')::numeric, 0),
         coalesce(nullif(line->>'receivedQty', '')::numeric, 0)
       ) > 0
     )
     or exists (
       select 1
       from jsonb_array_elements(coalesce(new.lines, '[]'::jsonb)) line
       where greatest(
         coalesce(nullif(line->>'receivedBaseQty', '')::numeric, 0),
         coalesce(nullif(line->>'receivedEnteredQty', '')::numeric, 0),
         coalesce(nullif(line->>'receivedQty', '')::numeric, 0)
       ) > 0
     ) then
    raise exception 'Received purchase orders are locked; use the receiving flow'
      using errcode = '55000';
  end if;
  return new;
end;
$$;
drop trigger if exists purchase_order_receipt_integrity_guard on public.purchase_orders;
create trigger purchase_order_receipt_integrity_guard
before update on public.purchase_orders
for each row execute function public.guard_purchase_order_receipt_integrity();

create or replace function public.guard_purchase_order_delete_integrity()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.status = 'received'
     or exists (
       select 1
       from jsonb_array_elements(coalesce(old.lines, '[]'::jsonb)) line
       where greatest(
         coalesce(nullif(line->>'receivedBaseQty', '')::numeric, 0),
         coalesce(nullif(line->>'receivedEnteredQty', '')::numeric, 0),
         coalesce(nullif(line->>'receivedQty', '')::numeric, 0)
       ) > 0
     ) then
    raise exception 'Received purchase orders cannot be deleted; reverse the receipt first'
      using errcode = '55000';
  end if;
  return old;
end;
$$;
drop trigger if exists purchase_order_delete_integrity_guard on public.purchase_orders;
create trigger purchase_order_delete_integrity_guard
before delete on public.purchase_orders
for each row execute function public.guard_purchase_order_delete_integrity();

create or replace function public.guard_receive_cost_permission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(current_setting('app.receive_po_rpc', true), '') = 'on'
     and not public.has_business_permission(new.business_id, 'po.receive') then
    raise exception 'po.receive permission required' using errcode = '42501';
  end if;
  return new;
end;
$$;
drop trigger if exists receive_cost_permission_guard on public.items;
create trigger receive_cost_permission_guard
before update on public.items
for each row execute function public.guard_receive_cost_permission();

-- Legacy client RPC: the current app uses commit_sale_authoritative, so the
-- older browser-supplied movement path is closed rather than left permissive.
revoke all on function public.commit_sale(jsonb, jsonb, jsonb)
  from public, anon, authenticated;

-- Payment collection must also pass through the permission model.
create or replace function public.add_sale_payment(
  p_sale_id uuid, p_amount numeric, p_method text, p_received_by text,
  p_received_by_name text, p_notes text default null,
  p_idempotency_key text default null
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
  if v_sale.voided_at is not null then raise exception 'This sale was voided'; end if;
  if p_idempotency_key is not null and exists (
    select 1 from public.sale_payments
    where business_id is not distinct from v_business
      and idempotency_key = p_idempotency_key
  ) then
    return to_jsonb(v_sale);
  end if;
  if p_method not in ('cash', 'card', 'transfer', 'credit') then
    raise exception 'Unsupported payment method';
  end if;
  if coalesce(p_amount, 0) <= 0 or p_amount > coalesce(v_sale.amount_due, 0) then
    raise exception 'Payment must be greater than zero and no greater than the outstanding balance';
  end if;
  v_amount := p_amount;
  insert into public.sale_payments
    (sale_id, business_id, amount, payment_method, received_by,
     received_by_name, notes, idempotency_key)
  values
    (p_sale_id, v_business, v_amount, p_method, v_uid,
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
grant execute on function public.add_sale_payment(uuid, numeric, text, text, text, text, text)
  to authenticated;

-- Authoritative sale writer. Totals, tax, payment state, loyalty earned and
-- cashier identity are derived here. Submitted line prices remain snapshots so
-- offline checkout does not change price when the catalog changes before sync.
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

  if v_method not in ('cash', 'card', 'transfer', 'credit', 'partial') then
    raise exception 'Unsupported payment method';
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

-- Reuse the guarded permission helper for voids as well.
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
      (business_id, sale_id, amount, payment_method, received_by, received_by_name, notes)
    select v_sale.business_id, null, -abs(p.amount), p.payment_method, v_uid, v_name,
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
