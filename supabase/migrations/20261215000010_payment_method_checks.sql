-- Payment-method CHECK constraints predate the mobile_money tender.
--
-- The deployed `sales` table carries a `sales_payment_method_check`
-- constraint (created outside these migrations - no file in this repo
-- defines it) listing only cash/card/transfer/credit/partial, so every
-- mobile-money checkout failed with 23514 at the sales insert. The same
-- drift pattern can sit on sale_payments and expenses, which the mobile
-- tender and the expense Mobile Money method write to next.
--
-- This drops every CHECK constraint whose definition references
-- payment_method on sales / sale_payments / expenses (matched by
-- definition, not name, so drifted names are caught too), then re-adds
-- each with mobile_money included. Legacy 'momo' stays allowed so any
-- pre-existing rows still validate. purchase_orders.payment_method is
-- descriptive (it holds channel codes like 'mtn_momo' or 'mixed' from
-- settlement), so its drifted check is dropped without replacement.
--
-- Safe to re-run. Apply after 20261215000005.

do $$
declare
  r record;
begin
  for r in
    select conrelid::regclass::text as tbl, conname
      from pg_constraint
     where contype = 'c'
       and conrelid in (
         'public.sales'::regclass,
         'public.sale_payments'::regclass,
         'public.expenses'::regclass,
         'public.purchase_orders'::regclass
       )
       and pg_get_constraintdef(oid) like '%payment_method%'
  loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end $$;

alter table public.sales
  add constraint sales_payment_method_check
  check (payment_method in ('cash', 'card', 'transfer', 'credit', 'partial', 'mobile_money', 'momo'));

alter table public.sale_payments
  add constraint sale_payments_payment_method_check
  check (payment_method in ('cash', 'card', 'transfer', 'credit', 'partial', 'mobile_money', 'momo'));

alter table public.expenses
  add constraint expenses_payment_method_check
  check (payment_method in ('cash', 'card', 'transfer', 'credit', 'partial', 'mobile_money', 'momo'));

notify pgrst, 'reload schema';

select
  conrelid::regclass::text as table_name,
  conname,
  pg_get_constraintdef(oid) as definition
from pg_constraint
where contype = 'c'
  and conrelid in (
    'public.sales'::regclass,
    'public.sale_payments'::regclass,
    'public.expenses'::regclass
  )
  and pg_get_constraintdef(oid) like '%payment_method%'
order by table_name, conname;
