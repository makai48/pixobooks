-- Transfer funds between payment channels, with optional transaction charges.
--
-- A transfer writes one audit row (channel_transfers) plus paired signed
-- payment_channel_entries in a single transaction: the source channel is
-- debited the gross amount, the destination is credited amount - fee.
-- The fee (default 0, must be less than the amount) is kept by the
-- provider, so total channel money falls by exactly the fee. Every
-- balance derivation already sums payment_channel_entries, so all channel
-- balances, statements and the till mirror move with no derivation change.
--
-- Rules enforced server-side (the client preview is advisory only):
--   * caller must be a business member with finance.transfer, finance.till
--     or settings.manage permission;
--   * both channels must belong to the business, be active and differ;
--   * amount > 0, 0 <= fee < amount (the destination always receives > 0);
--   * the source channel is locked (rows locked in id order to avoid
--     deadlocks) and must hold the full gross amount;
--   * operation_id is required and unique per business, so a retried
--     submit returns the committed transfer instead of posting twice;
--   * transfers are always dated now() - there is deliberately no date
--     parameter, so a transfer can never be backdated into a banked period.
--
-- channel_transfers and the entry writes are RPC-only: clients get SELECT.

create table if not exists public.channel_transfers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid,
  from_channel_id uuid not null references public.payment_channels(id),
  to_channel_id uuid not null references public.payment_channels(id),
  amount numeric not null check (amount > 0),
  fee numeric not null default 0 check (fee >= 0),
  reference text,
  operation_id text,
  actor_id text,
  actor_name text,
  created_at timestamptz not null default now()
);
create unique index if not exists channel_transfers_op_uidx
  on public.channel_transfers (
    coalesce(business_id, '00000000-0000-0000-0000-000000000000'::uuid), operation_id
  ) where operation_id is not null;
create index if not exists channel_transfers_business_created_idx
  on public.channel_transfers (business_id, created_at desc);

alter table public.channel_transfers enable row level security;
drop policy if exists channel_transfers_read on public.channel_transfers;
create policy channel_transfers_read on public.channel_transfers
  for select to authenticated
  using (business_id is null or public.is_member(business_id));
grant select on public.channel_transfers to authenticated;
revoke insert, update, delete on public.channel_transfers from anon, authenticated;

alter table public.payment_channel_entries
  add column if not exists transfer_id uuid
    references public.channel_transfers(id) on delete set null;
create index if not exists payment_channel_entries_transfer_idx
  on public.payment_channel_entries (transfer_id)
  where transfer_id is not null;

create or replace function public.transfer_channel_funds(p_transfer jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_business uuid := nullif(p_transfer->>'business_id', '')::uuid;
  v_from_id uuid := nullif(p_transfer->>'from_channel_id', '')::uuid;
  v_to_id uuid := nullif(p_transfer->>'to_channel_id', '')::uuid;
  v_amount numeric := coalesce(nullif(p_transfer->>'amount', '')::numeric, 0);
  v_fee numeric := coalesce(nullif(p_transfer->>'fee', '')::numeric, 0);
  v_reference text := nullif(btrim(coalesce(p_transfer->>'reference', '')), '');
  v_op text := nullif(btrim(coalesce(p_transfer->>'operation_id', '')), '');
  v_from public.payment_channels;
  v_to public.payment_channels;
  v_existing uuid;
  v_transfer_id uuid;
  v_actor_name text;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_business is not null and not public.is_member(v_business) then
    raise exception 'not a member of business %', v_business using errcode = '42501';
  end if;
  if not (
    public.has_business_permission(v_business, 'finance.transfer')
    or public.has_business_permission(v_business, 'finance.till')
    or public.has_business_permission(v_business, 'settings.manage')
  ) then
    raise exception 'Payment transfer permission required' using errcode = '42501';
  end if;
  if v_op is null then
    raise exception 'Transfer operation id is required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(coalesce(v_business::text, 'main') || ':channel-transfer', 0)
  );

  -- A retried submit returns the committed transfer instead of posting twice.
  select id into v_existing
    from public.channel_transfers
   where business_id is not distinct from v_business
     and operation_id = v_op
   limit 1;
  if v_existing is not null then
    return jsonb_build_object(
      'duplicate', true,
      'transfer_id', v_existing,
      'from_balance', public.payment_channel_balance(
        (select from_channel_id from public.channel_transfers where id = v_existing)),
      'to_balance', public.payment_channel_balance(
        (select to_channel_id from public.channel_transfers where id = v_existing))
    );
  end if;

  if v_from_id is null or v_to_id is null then
    raise exception 'Choose both the source and destination channel' using errcode = '22023';
  end if;
  if v_from_id = v_to_id then
    raise exception 'Source and destination channels must differ' using errcode = '22023';
  end if;
  if v_amount <= 0 then
    raise exception 'Transfer amount must be greater than zero' using errcode = '22023';
  end if;
  if v_fee < 0 then
    raise exception 'Transaction charges cannot be negative' using errcode = '22023';
  end if;
  if v_fee >= v_amount then
    raise exception 'Transaction charges must be less than the transfer amount' using errcode = '22023';
  end if;

  -- Lock both channel rows in id order so opposite transfers cannot deadlock.
  if v_from_id < v_to_id then
    select * into v_from from public.payment_channels
     where id = v_from_id and business_id is not distinct from v_business for update;
    select * into v_to from public.payment_channels
     where id = v_to_id and business_id is not distinct from v_business for update;
  else
    select * into v_to from public.payment_channels
     where id = v_to_id and business_id is not distinct from v_business for update;
    select * into v_from from public.payment_channels
     where id = v_from_id and business_id is not distinct from v_business for update;
  end if;
  if not found then
    raise exception 'Payment channel not found for this business' using errcode = 'P0002';
  end if;
  if v_from.id is null or v_to.id is null then
    raise exception 'Payment channel not found for this business' using errcode = 'P0002';
  end if;
  if not v_from.active or not v_to.active then
    raise exception 'Both channels must be active for a transfer' using errcode = '22023';
  end if;

  if public.payment_channel_balance(v_from.id) + 0.005 < v_amount then
    raise exception 'Insufficient funds in %: % available, % requested',
      v_from.name,
      round(public.payment_channel_balance(v_from.id), 2),
      round(v_amount, 2)
      using errcode = '22003';
  end if;

  select coalesce(display_name, username, email, 'Employee')
    into v_actor_name
    from public.user_profiles
   where id = v_uid;
  v_actor_name := coalesce(v_actor_name, 'Employee');
  v_reference := coalesce(
    v_reference,
    'Transfer: ' || v_from.name || ' to ' || v_to.name
  );

  insert into public.channel_transfers (
    business_id, from_channel_id, to_channel_id, amount, fee,
    reference, operation_id, actor_id, actor_name
  ) values (
    v_business, v_from.id, v_to.id, v_amount, v_fee,
    v_reference, v_op, v_uid::text, v_actor_name
  ) returning id into v_transfer_id;

  insert into public.payment_channel_entries (
    business_id, channel_id, amount, reference, transfer_id,
    actor_id, actor_name, operation_id
  ) values (
    v_business, v_from.id, -v_amount, v_reference, v_transfer_id,
    v_uid::text, v_actor_name, v_op || ':from'
  );

  insert into public.payment_channel_entries (
    business_id, channel_id, amount, reference, transfer_id,
    actor_id, actor_name, operation_id
  ) values (
    v_business, v_to.id, v_amount - v_fee, v_reference, v_transfer_id,
    v_uid::text, v_actor_name, v_op || ':to'
  );

  return jsonb_build_object(
    'duplicate', false,
    'transfer_id', v_transfer_id,
    'from_channel_id', v_from.id,
    'to_channel_id', v_to.id,
    'amount', v_amount,
    'fee', v_fee,
    'received', v_amount - v_fee,
    'from_balance', public.payment_channel_balance(v_from.id),
    'to_balance', public.payment_channel_balance(v_to.id)
  );
end;
$$;
grant execute on function public.transfer_channel_funds(jsonb) to authenticated;

notify pgrst, 'reload schema';

select
  to_regclass('public.channel_transfers') is not null as transfers_table_present,
  to_regprocedure('public.transfer_channel_funds(jsonb)') is not null as transfer_rpc_present;
