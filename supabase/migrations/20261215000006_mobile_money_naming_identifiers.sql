-- Mobile-money provider naming, order and identifiers.
--
-- Canonical providers (codes unchanged, so every balance derivation and
-- historical attribution keeps working):
--   mobile_money  -> MTN MOMO         (merchant channel; legacy pool)
--   mtn_momo      -> MTN Mobile Money
--   airtel_money  -> Airtel Money
--
-- Identifiers:
--   * MTN MOMO (merchant): Merchant Code + Registered Names.
--   * MTN Mobile Money / Airtel Money: mobile number + Registered Names.
-- The mobile number continues to live in phone_number; the merchant code
-- gets its own column, and registered_name is shared by all three.
-- momo_number is kept for backward compatibility and backfilled into
-- merchant_code for the merchant channel.
--
-- Safe to re-run.

alter table public.payment_channels
  add column if not exists merchant_code text
    check (merchant_code is null or length(btrim(merchant_code)) > 0),
  add column if not exists registered_name text
    check (registered_name is null or length(btrim(registered_name)) > 0);

update public.payment_channels
   set name = 'MTN MOMO'
 where code = 'mobile_money' and kind = 'mobile_money';
update public.payment_channels
   set name = 'MTN Mobile Money'
 where code = 'mtn_momo' and kind = 'mobile_money';
update public.payment_channels
   set name = 'Airtel Money'
 where code = 'airtel_money' and kind = 'mobile_money';

-- A merchant code previously typed into the wallet-number field moves over.
update public.payment_channels
   set merchant_code = momo_number
 where code = 'mobile_money'
   and merchant_code is null
   and momo_number is not null;

-- Future businesses are seeded with the canonical names.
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
      ('mobile_money', 'MTN MOMO', 'mobile_money'),
      ('mtn_momo', 'MTN Mobile Money', 'mobile_money'),
      ('airtel_money', 'Airtel Money', 'mobile_money')
    ) as v(code, name, kind)
  on conflict do nothing;
end;
$$;

revoke all on function public.ensure_payment_channels(uuid) from public, anon;
revoke execute on function public.ensure_payment_channels(uuid) from authenticated;

notify pgrst, 'reload schema';

select
  exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'payment_channels'
       and column_name in ('merchant_code', 'registered_name')
    group by table_name having count(*) = 2
  ) as identifier_columns_present,
  (select string_agg(code || '=' || name, ', ' order by case code
      when 'mobile_money' then 0 when 'mtn_momo' then 1 when 'airtel_money' then 2 else 3 end)
     from public.payment_channels
    where kind = 'mobile_money') as provider_names_by_code;
