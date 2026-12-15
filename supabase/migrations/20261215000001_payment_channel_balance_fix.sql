-- Correct payment-channel available balances.
--
-- The original derivation understated two channels:
--   * Bank ignored card/transfer sale receipts (and card/transfer expenses),
--     counting only cash banked from the till.
--   * Mobile Money counted only its opening balance and supplier-payment
--     entries, ignoring mobile-money receipts and expenses.
-- Payment methods are also matched case-insensitively, matching the client
-- cash ledger. Cash behaviour is unchanged apart from that casing fix:
-- cash receipts, less cash expenses, less cash banked to the bank.
--
-- This replaces only public.payment_channel_balance(uuid). No data is changed.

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
             coalesce((
               select sum(sp.amount)
                 from public.sale_payments sp
                where sp.business_id is not distinct from c.business_id
                  and lower(btrim(coalesce(sp.payment_method, ''))) in ('mobile_money', 'momo')
             ), 0)
             + coalesce((
               select sum(s.amount_paid)
                 from public.sales s
                where s.business_id is not distinct from c.business_id
                  and lower(btrim(coalesce(s.payment_method, ''))) in ('mobile_money', 'momo')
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
                  and lower(btrim(coalesce(e.payment_method, ''))) in ('mobile_money', 'momo')
             ), 0)
           else 0
         end
       + coalesce((select sum(e.amount) from public.payment_channel_entries e
                    where e.channel_id = c.id), 0)
    from public.payment_channels c
   where c.id = p_channel_id;
$$;

revoke all on function public.payment_channel_balance(uuid) from public, anon, authenticated;

notify pgrst, 'reload schema';

select
  pg_get_functiondef('public.payment_channel_balance(uuid)'::regprocedure)
    like '%mobile_money%' as mobile_money_counted,
  pg_get_functiondef('public.payment_channel_balance(uuid)'::regprocedure)
    like '%''card'', ''transfer'', ''bank''%' as bank_receipts_counted;
