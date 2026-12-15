-- Payment-channel balance visibility.
--
-- Channel balances are sensitive treasury information. Only users cleared
-- with `finance.channels.view` (or `settings.manage`, or a business
-- owner/admin membership / admin profile role) may see them.
--
-- Everyone else still receives purchase orders: they enter allocations
-- blind, and public.receive_purchase_order_settled locks each channel row
-- and judges the real balance inside its transaction. Hiding the preview
-- never weakens that check; it only stops disclosure.
--
-- payment_channel_balances therefore returns balance = null for uncleared
-- callers instead of the derived figure. The private
-- payment_channel_balance(uuid) helper is unchanged and remains revoked
-- from clients; only the settlement writers call it.

create or replace function public.payment_channel_balances(p_business uuid)
returns table (
  id uuid,
  code text,
  name text,
  kind text,
  active boolean,
  balance numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select c.id, c.code, c.name, c.kind, c.active,
         case
           when exists (
                  select 1
                    from public.business_members bm
                   where bm.user_id = auth.uid()
                     and bm.business_id = p_business
                     and bm.role in ('owner', 'admin')
                )
             or exists (
                  select 1
                    from public.user_profiles up
                   where up.id = auth.uid()
                     and lower(coalesce(up.role::text, '')) in ('owner', 'admin')
                )
             or 'finance.channels.view' = any(public.profile_permission_list(auth.uid()))
             or 'settings.manage' = any(public.profile_permission_list(auth.uid()))
           then public.payment_channel_balance(c.id)
           else null
         end as balance
    from public.payment_channels c
   where c.business_id is not distinct from p_business
     and auth.uid() is not null
     and public.is_member(p_business)
   order by c.kind, c.name;
$$;

revoke all on function public.payment_channel_balances(uuid) from public, anon;
grant execute on function public.payment_channel_balances(uuid) to authenticated;

notify pgrst, 'reload schema';

select
  pg_get_functiondef('public.payment_channel_balances(uuid)'::regprocedure)
    like '%finance.channels.view%' as visibility_permission_enforced,
  pg_get_functiondef('public.payment_channel_balances(uuid)'::regprocedure)
    like '%else null%' as balances_redacted_when_uncleared;
