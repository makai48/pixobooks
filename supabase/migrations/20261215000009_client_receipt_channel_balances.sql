-- Client-invoice receipts count in the cash and bank channel balances.
--
-- 20261215000005 already counts client-invoice mobile receipts (attributed
-- per provider, unattributed pooled in the generic channel). Cash and bank
-- receipts recorded against client invoices were counted nowhere: the
-- cash branch read only sale_payments/expenses/deposits and the bank
-- branch only deposits/sale_payments/expenses, so receiving money on a
-- client invoice never moved the channel balance, the Cashbook/Bank
-- statements or the daily-balancing till. This adds the same
-- cancelled-excluded client terms to the cash and bank branches.
-- Nothing else changes: supplier payments still reduce every channel
-- through the unchanged signed payment_channel_entries tail.
--
-- Function body is byte-identical to 20261215000005_mobile_money_checkout.sql
-- except the two added terms. Apply after 20261215000005. Idempotent.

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
             -- Client-invoice cash receipts land in the till too.
             + coalesce((
               select sum(cip.amount)
                 from public.client_invoice_payments cip
                where cip.business_id is not distinct from c.business_id
                  and not coalesce(cip.cancelled, false)
                  and lower(btrim(coalesce(cip.payment_method, ''))) = 'cash'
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
             -- Client-invoice card/transfer receipts land in the bank too.
             + coalesce((
               select sum(cip.amount)
                 from public.client_invoice_payments cip
                where cip.business_id is not distinct from c.business_id
                  and not coalesce(cip.cancelled, false)
                  and lower(btrim(coalesce(cip.payment_method, ''))) in ('card', 'transfer', 'bank')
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
  pg_get_functiondef('public.payment_channel_balance(uuid)'::regprocedure)
    like '%cip.payment_method%' as client_receipts_counted;
