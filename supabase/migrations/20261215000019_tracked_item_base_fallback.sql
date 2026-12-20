-- Tracked-item re-base, second pass: ratio-1 count-unit fallback.
--
-- 0018 re-based mismatched tracked items whose old->desired factor
-- resolved via conversions or same-category ratios. Items like A3
-- ArtBoard (base `pc`, sale `sheets`) stayed behind: `pc` lives in the
-- general category and `sheets` in paper, so the same-category branch
-- cannot connect them and no conversion row exists in that business.
-- Both are discrete count units with ratio 1 in their own families -
-- one piece is one sheet as a count - so a factor of exactly 1 is the
-- honest resolution, not a guess.
--
-- This re-runs the 0018 re-base with one added fallback, in order:
--   1. conversion row old -> desired (business-scoped)
--   2. conversion row desired -> old, inverted (business-scoped)
--   3. same-category reference ratios (business-scoped)
--   4. both units discrete with ratio 1 (any category, business or
--      global rows) -> factor 1
-- Items still unresolved are left untouched and remain visible in
-- item_uom_inconsistencies. Stock/threshold/units[] are rescaled by
-- the resolved factor through the ledger GUC, exactly as in 0018.
--
-- Safe to re-run. Apply after 20261215000018.

select set_config('app.stock_ledger_rpc', 'on', false);

with desired as (
  select i.id,
         i.business_id,
         coalesce(i.base_unit, '') as oldbase,
         coalesce(nullif(i.sale_unit, ''), nullif(i.purchase_unit, '')) as unit
    from public.items i
   where coalesce(nullif(i.sale_unit, ''), nullif(i.purchase_unit, '')) is not null
     and lower(coalesce(i.base_unit, '')) <> lower(coalesce(nullif(i.sale_unit, ''), nullif(i.purchase_unit, ''), ''))
),
resolved as (
  select d.id,
         d.unit,
         coalesce(
           (select uc.factor
              from public.unit_conversions uc
             where uc.business_id is not distinct from d.business_id
               and lower(uc.from_unit) = lower(d.oldbase)
               and lower(uc.to_unit) = lower(d.unit)
             limit 1),
           (select 1 / uc.factor
              from public.unit_conversions uc
             where uc.business_id is not distinct from d.business_id
               and lower(uc.from_unit) = lower(d.unit)
               and lower(uc.to_unit) = lower(d.oldbase)
               and uc.factor <> 0
             limit 1),
           (select fu.ratio / bu.ratio
              from public.uoms fu
              join public.uoms bu
                on bu.category_id = fu.category_id
               and bu.business_id is not distinct from fu.business_id
             where fu.business_id is not distinct from d.business_id
               and lower(fu.code) = lower(d.oldbase)
               and lower(bu.code) = lower(d.unit)
               and fu.category_id is not null
               and fu.ratio is not null and bu.ratio is not null and bu.ratio <> 0
             limit 1),
           -- Both are discrete count units at ratio 1 in their own
           -- families (pc in general, sheets in paper): 1 = 1 as counted.
           (select 1
              from public.uoms fu
              join public.uoms bu
                on lower(bu.code) = lower(d.unit)
             where lower(fu.code) = lower(d.oldbase)
               and fu.business_id is not distinct from d.business_id
               and bu.business_id is not distinct from d.business_id
               and fu.discrete and bu.discrete
               and fu.ratio = 1 and bu.ratio = 1
             limit 1)
         ) as factor
    from desired d
)
update public.items i
   set base_unit = r.unit,
       base_uom_id = (
         select u.id from public.uoms u
          where u.business_id is not distinct from i.business_id
            and lower(u.code) = lower(r.unit)
          limit 1
       ),
       stock = i.stock * r.factor,
       low_stock_threshold = coalesce(i.low_stock_threshold, 0) * r.factor,
       units = case
                 when jsonb_typeof(i.units) = 'array' then coalesce(
                   (select jsonb_agg(
                      jsonb_set(u, '{ratio}',
                        to_jsonb(coalesce((u->>'ratio')::numeric, 1) * r.factor)))
                      from jsonb_array_elements(i.units) u),
                   i.units)
                 else i.units
               end,
       updated_at = now()
  from resolved r
 where i.id = r.id
   and r.factor is not null
   and r.factor > 0;

select set_config('app.stock_ledger_rpc', 'off', false);

notify pgrst, 'reload schema';

select
  (select count(*) from public.items
    where coalesce(nullif(sale_unit, ''), nullif(purchase_unit, '')) is not null
      and lower(coalesce(base_unit, ''))
          <> lower(coalesce(nullif(sale_unit, ''), nullif(purchase_unit, ''), ''))) as items_still_misbased,
  (select count(*) from public.item_uom_inconsistencies) as inconsistencies_found;
