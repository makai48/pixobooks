-- BOM products: base unit follows Sale UOM, else Purchase UOM.
--
-- A product with a BOM holds no stock of its own (components do), yet
-- several live print products carry base_unit='sheet' with
-- sale_unit='page' (cloned from the paper material; the form offered no
-- base-unit field to correct it). Every sale then double-converts: the
-- stamped page->sheet factor (0.5) is applied on top of a per-sheet BOM,
-- halving paper AND toner consumption, and capacity reads in "sheets"
-- ("2,068 sheets" for a per-page product). The earlier one-off SQL fix
-- also silently matched nothing when the product's stock column was
-- non-zero, so this migration is unconditional for products.
--
-- Rule enforced here (mirrored in ItemModal.baseUnitForSave):
--   base = coalesce(sale_unit, purchase_unit) for item_type='product'
--          (services excluded - they are stored as ready items).
-- Tracked-stock types (material/intermediate/ready) are untouched:
-- their movement history is denominated in the saved base unit.
-- The product's own stock column is deliberately NOT touched: it is
-- ledger-controlled (guard_item_stock_write rejects direct writes),
-- and BOM products never read it (capacity derives from components),
-- so residue stock is inert once the base unit is corrected.
--
-- Safe to re-run. Apply after 20261215000014.

update public.items i
   set base_unit = desired.unit,
       base_uom_id = (
         select u.id from public.uoms u
          where u.business_id is not distinct from i.business_id
            and lower(u.code) = lower(desired.unit)
          limit 1
       ),
       updated_at = now()
  from (
    select id,
           coalesce(nullif(sale_unit, ''), nullif(purchase_unit, '')) as unit
      from public.items
     where item_type = 'product'
       and coalesce(product_category, 'goods') <> 'service'
  ) desired
 where i.id = desired.id
   and desired.unit is not null
   and lower(coalesce(i.base_unit, '')) <> lower(desired.unit);

notify pgrst, 'reload schema';

select
  count(*) filter (
    where item_type = 'product'
      and coalesce(product_category, 'goods') <> 'service'
      and coalesce(nullif(sale_unit, ''), nullif(purchase_unit, '')) is not null
      and lower(coalesce(base_unit, ''))
          <> lower(coalesce(nullif(sale_unit, ''), nullif(purchase_unit, ''), ''))
  ) as products_still_misbased
from public.items;
