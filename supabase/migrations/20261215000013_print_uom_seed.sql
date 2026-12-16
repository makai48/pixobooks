-- Seed the print UOM configuration the BOM conversion chain needs.
--
-- 20261215000012 taught both sides to resolve a BOM line's unit through
-- material units -> unit_conversions -> same-category ratios -> x1. But
-- no migration ever seeded the factors themselves: `page` had no paper
-- category/ratio and no conversion rows existed, so resolution still
-- fell back to x1 and a duplex product kept reading/copying whole sheets
-- ("736 pages" instead of 1473 for 736.5 sheets + 1473 impressions).
--
-- This seeds the definitional print facts (the categories migration
-- already documents "Sheet=1, Ream=500, Page=0.5"):
--   * sheet/page/ream in the paper family, ratios 1 / 0.5 / 500;
--   * impression in the ink family (ratio left null - it is a base unit
--     in its own right, not a measure of ml);
--   * explicit conversion rows page->sheet (0.5) and ream->sheet (500)
--     in category 'paper', so resolution works even where category
--     ratios were never backfilled.
-- Existing rows keep their ids; conflicting user factors for the same
-- pair are left untouched. All inserts are guarded by NOT EXISTS rather
-- than ON CONFLICT targets: a deployed schema whose unique indexes drift
-- from the migrations (42P10 on conflict-specification) must not be able
-- to abort the seed.
--
-- Safe to re-run. Apply after 20261215000012.

insert into public.uom_categories (name, description)
select v.name, v.description
  from (values
    ('paper', 'Printing quantity: Page, Sheet, Ream'),
    ('ink', 'Ink & consumables')
  ) as v(name, description)
 where not exists (
   select 1 from public.uom_categories c where c.name = v.name
 );

-- Paper family reference is the sheet itself.
update public.uom_categories c
   set reference_uom_id = u.id
  from public.uoms u
 where c.name = 'paper'
   and lower(u.code) = 'sheet'
   and c.reference_uom_id is null;

insert into public.uoms (code, name, discrete)
select v.code, v.name, v.discrete
  from (values
    ('sheet', 'Sheet', true),
    ('page', 'Page', true),
    ('ream', 'Ream', true),
    ('impression', 'Impression', true)
  ) as v(code, name, discrete)
 where not exists (
   select 1 from public.uoms u where lower(u.code) = v.code
 );

update public.uoms u
   set category_id = c.id,
       ratio = case lower(u.code)
                 when 'sheet' then 1
                 when 'page' then 0.5
                 when 'ream' then 500
                 else u.ratio
               end
  from public.uom_categories c
 where c.name = 'paper'
   and lower(u.code) in ('sheet', 'page', 'ream');

update public.uoms u
   set category_id = c.id
  from public.uom_categories c
 where c.name = 'ink'
   and lower(u.code) = 'impression'
   and u.category_id is null;

insert into public.unit_conversions (from_unit, to_unit, factor, category, from_uom_id, to_uom_id)
select v.from_unit, v.to_unit, v.factor, 'paper', fu.id, tu.id
  from (values ('page', 'sheet', 0.5), ('ream', 'sheet', 500)) as v(from_unit, to_unit, factor)
  left join public.uoms fu on lower(fu.code) = v.from_unit
  left join public.uoms tu on lower(tu.code) = v.to_unit
 where not exists (
   select 1 from public.unit_conversions uc
    where lower(uc.from_unit) = v.from_unit
      and lower(uc.to_unit) = v.to_unit
 );

notify pgrst, 'reload schema';

select
  (select ratio from public.uoms where lower(code) = 'page') as page_ratio,
  (select category_id is not null from public.uoms where lower(code) = 'page') as page_categorised,
  exists (
    select 1 from public.unit_conversions
     where lower(from_unit) = 'page' and lower(to_unit) = 'sheet' and factor = 0.5
  ) as page_sheet_conversion_seeded,
  exists (select 1 from public.uoms where lower(code) = 'impression') as impression_uom_present;
