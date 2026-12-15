-- Mobile money channels: generic MoMo, MTN Mobile Money and Airtel Money as
-- separate payment channels, each with the phone number responsible for its
-- transactions and the MoMo/wallet account number.
--
-- Attribution model (money must never be double-counted across providers):
--   * A receipt/expense carrying payment_channel_id counts only toward that
--     channel.
--   * Legacy mobile-money rows with no channel count only toward the generic
--     'mobile_money' channel (the pre-existing pooled MoMo channel).
--   * Cash and Bank derivation is unchanged from
--     20261215000001_payment_channel_balance_fix.sql.
--
-- Safe to re-run. No existing data is rewritten except additive seeding of
-- the two provider channels per business.

alter table public.payment_channels
  add column if not exists phone_number text
    check (phone_number is null or length(btrim(phone_number)) > 0),
  add column if not exists momo_number text
    check (momo_number is null or length(btrim(momo_number)) > 0);

-- Seed the two named providers for every business (generic MoMo already exists).
do $$
begin
  insert into public.payment_channels (business_id, code, name, kind)
  select b.id, v.code, v.name, v.kind
    from public.businesses b
    cross join (values
      ('mtn_momo', 'MTN Mobile Money', 'mobile_money'),
      ('airtel_money', 'Airtel Money', 'mobile_money')
    ) as v(code, name, kind)
  on conflict do nothing;
exception when others then
  raise warning 'Could not seed mobile money provider channels: %', sqlerrm;
end $$;

-- Future businesses get all three mobile channels from the seeder.
create or replace function public.ensure_payment_channels(p_business uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_business is null or auth.uid() is null or not public.is_member(p_business) then
    raise exception 'business membership required' using errcode = '42501';
  end if;
  insert into public.payment_channels (business_id, code, name, kind)
  select p_business, v.code, v.name, v.kind
    from (values
      ('cash', 'Cash / Till', 'cash'),
      ('bank', 'Bank Account', 'bank'),
      ('mobile_money', 'Mobile Money', 'mobile_money'),
      ('mtn_momo', 'MTN Mobile Money', 'mobile_money'),
      ('airtel_money', 'Airtel Money', 'mobile_money')
    ) as v(code, name, kind)
  on conflict do nothing;
end;
$$;

revoke all on function public.ensure_payment_channels(uuid) from public, anon;
revoke execute on function public.ensure_payment_channels(uuid) from authenticated;

-- Per-transaction channel attribution (nullable: legacy rows stay pooled).
alter table public.sale_payments
  add column if not exists payment_channel_id uuid
    references public.payment_channels(id) on delete set null;
alter table public.expenses
  add column if not exists payment_channel_id uuid
    references public.payment_channels(id) on delete set null;

create index if not exists sale_payments_channel_idx
  on public.sale_payments (payment_channel_id)
  where payment_channel_id is not null;
create index if not exists expenses_channel_idx
  on public.expenses (payment_channel_id)
  where payment_channel_id is not null;

-- Per-channel live balance with provider attribution. Cash/Bank derivation
-- matches 20261215000001; only the mobile_money branch changes.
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
             -- Unattributed legacy mobile receipts pool only in generic MoMo.
             + case when c.code = 'mobile_money' then coalesce((
               select sum(sp.amount)
                 from public.sale_payments sp
                where sp.business_id is not distinct from c.business_id
                  and sp.payment_channel_id is null
                  and lower(btrim(coalesce(sp.payment_method, ''))) in ('mobile_money', 'momo')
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

revoke all on function public.payment_channel_balance(uuid) from public, anon, authenticated;

notify pgrst, 'reload schema';

select
  exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'payment_channels'
       and column_name in ('phone_number', 'momo_number')
     group by table_name having count(*) = 2
  ) as channel_numbers_present,
  exists (
    select 1 from public.payment_channels
     where code in ('mtn_momo', 'airtel_money') and kind = 'mobile_money'
  ) as provider_channels_seeded,
  pg_get_functiondef('public.payment_channel_balance(uuid)'::regprocedure)
    like '%payment_channel_id%' as provider_attribution_active;
