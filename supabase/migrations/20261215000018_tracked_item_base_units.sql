-- Tracked-stock items: base unit follows Sale UOM, else Purchase UOM.
--
-- 0015 re-based BOM products; tracked items (material / intermediate /
-- ready) were deliberately left alone because their stored stock is
-- denominated in the old base unit. That exemption is how items like
-- A3 ArtBoard (intermediate, stock 111 in base `pc` while sale/stock/
-- threshold units read `sheets` and purchase reads `ream(100)`) kept a
-- base unit matching neither trade unit - the Inventory list then shows
-- "111 pc" for an item the shop counts in sheets.
--
-- This migration re-bases every remaining mismatched item whose
-- old -> desired factor resolves through the standard chain
-- (unit_conversions either direction, then same-category uoms.ratio),
-- re-denominating the stock cache and low-stock threshold by that
-- factor and rescaling units[] ratios to the new base. Items whose
-- factor does not resolve are left untouched and remain visible in
-- item_uom_inconsistencies (now covering every item type).
-- Historical stock movements stay in the old denomination by design:
-- run a stocktake afterwards to re-baseline. The stock cache write goes
-- through the ledger guard's own GUC (app.stock_ledger_rpc), the same
-- sanctioned bypass post_stock_movements uses.
--
-- Safe to re-run. Apply after 20261215000017.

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

-- Broaden the consistency view: every item type, not just products.
create or replace view public.item_uom_inconsistencies
  with (security_invoker = true) as
  select i.id::text as item_id,
         i.business_id,
         i.name,
         'base unit is neither sale nor purchase unit' as issue
    from public.items i
   where coalesce(nullif(i.sale_unit, ''), nullif(i.purchase_unit, '')) is not null
     and lower(coalesce(i.base_unit, ''))
         <> lower(coalesce(nullif(i.sale_unit, ''), nullif(i.purchase_unit, ''), ''))
  union all
  select i.id::text,
         i.business_id,
         i.name,
         'bom line unit cannot resolve to material base: ' || (line->>'unit')
    from public.items i
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(i.bom) = 'array' then i.bom else '[]'::jsonb end
    ) line
    join public.items mat
      on mat.id = nullif(coalesce(line->>'materialId', line->>'material_id'), '')::uuid
   where nullif(line->>'unit', '') is not null
     and lower(line->>'unit') <> lower(coalesce(mat.base_unit, ''))
     and not exists (
       select 1 from jsonb_array_elements(
         case when jsonb_typeof(mat.units) = 'array' then mat.units else '[]'::jsonb end
       ) u
        where lower(u->>'code') = lower(line->>'unit')
     )
     and not exists (
       select 1 from public.unit_conversions uc
        where (lower(uc.from_unit) = lower(line->>'unit')
               and lower(uc.to_unit) = lower(coalesce(mat.base_unit, '')))
           or (lower(uc.from_unit) = lower(coalesce(mat.base_unit, ''))
               and lower(uc.to_unit) = lower(line->>'unit'))
     )
     and not exists (
       select 1 from public.uoms fu
        join public.uoms bu on bu.category_id = fu.category_id
       where fu.category_id is not null
         and lower(fu.code) = lower(line->>'unit')
         and lower(bu.code) = lower(coalesce(mat.base_unit, ''))
         and fu.ratio is not null and bu.ratio is not null
     );
grant select on public.item_uom_inconsistencies to authenticated;

notify pgrst, 'reload schema';

select
  (select count(*) from public.items
    where coalesce(nullif(sale_unit, ''), nullif(purchase_unit, '')) is not null
      and lower(coalesce(base_unit, ''))
          <> lower(coalesce(nullif(sale_unit, ''), nullif(purchase_unit, ''), ''))) as items_still_misbased,
  (select count(*) from public.item_uom_inconsistencies) as inconsistencies_found;
