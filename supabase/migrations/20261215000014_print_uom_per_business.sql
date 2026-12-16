-- Print UOM configuration, per business.
--
-- 20261215000013 seeded the print factors as global rows
-- (business_id null). UOMs and conversions are tenant tables: the
-- client reads them filtered by the active business
-- (useUoms/useUnitConversions eq business_id), so the seeded rows were
-- invisible to the app and the display kept falling back to x1
-- ("736 pages" for 736.5 sheets + 1473 toner impressions).
--
-- This backfills the same configuration scoped to every business:
-- paper/ink categories, sheet/page/ream/impression UOM rows with
-- ratios 1 / 0.5 / 500 / (null), and page->sheet (0.5) + ream->sheet
-- (500) conversion rows. Null-business rows left by 0013 are adopted
-- by the oldest business where that business has no row of its own.
-- All guards are NOT EXISTS (no ON CONFLICT targets - deployed unique
-- indexes drift, see 0013). Safe to re-run.

-- Adopt orphaned global seed rows into the oldest business.
update public.uoms u
   set business_id = b.id
  from (select id from public.businesses order by created_at limit 1) b
 where u.business_id is null
   and lower(u.code) in ('sheet', 'page', 'ream', 'impression')
   and not exists (
     select 1 from public.uoms u2
      where u2.business_id = b.id and lower(u2.code) = lower(u.code)
   );

update public.unit_conversions uc
   set business_id = b.id
  from (select id from public.businesses order by created_at limit 1) b
 where uc.business_id is null
   and uc.category = 'paper'
   and not exists (
     select 1 from public.unit_conversions uc2
      where uc2.business_id = b.id
        and lower(uc2.from_unit) = lower(uc.from_unit)
        and lower(uc2.to_unit) = lower(uc.to_unit)
   );

-- Per-business categories.
insert into public.uom_categories (business_id, name, description)
select b.id, v.name, v.description
  from public.businesses b
  cross join (values
    ('paper', 'Printing quantity: Page, Sheet, Ream'),
    ('ink', 'Ink & consumables')
  ) as v(name, description)
 where not exists (
   select 1 from public.uom_categories c
    where c.business_id = b.id and c.name = v.name
 );

-- Paper reference = the business's own sheet row.
update public.uom_categories c
   set reference_uom_id = u.id
  from public.uoms u
 where u.business_id is not distinct from c.business_id
   and c.name = 'paper'
   and lower(u.code) = 'sheet'
   and c.reference_uom_id is null;

-- Per-business UOM rows.
insert into public.uoms (business_id, code, name, discrete)
select b.id, v.code, v.name, v.discrete
  from public.businesses b
  cross join (values
    ('sheet', 'Sheet', true),
    ('page', 'Page', true),
    ('ream', 'Ream', true),
    ('impression', 'Impression', true)
  ) as v(code, name, discrete)
 where not exists (
   select 1 from public.uoms u
    where u.business_id = b.id and lower(u.code) = v.code
 );

-- Categories + ratios on each business's own rows.
update public.uoms u
   set category_id = c.id,
       ratio = case lower(u.code)
                 when 'sheet' then 1
                 when 'page' then 0.5
                 when 'ream' then 500
                 else u.ratio
               end
  from public.uom_categories c
 where u.business_id is not distinct from c.business_id
   and c.name = 'paper'
   and lower(u.code) in ('sheet', 'page', 'ream');

update public.uoms u
   set category_id = c.id
  from public.uom_categories c
 where u.business_id is not distinct from c.business_id
   and c.name = 'ink'
   and lower(u.code) = 'impression'
   and u.category_id is null;

-- Per-business conversion rows.
insert into public.unit_conversions (business_id, from_unit, to_unit, factor, category, from_uom_id, to_uom_id)
select b.id, v.from_unit, v.to_unit, v.factor, 'paper', fu.id, tu.id
  from public.businesses b
  cross join (values ('page', 'sheet', 0.5), ('ream', 'sheet', 500)) as v(from_unit, to_unit, factor)
  left join public.uoms fu on fu.business_id = b.id and lower(fu.code) = v.from_unit
  left join public.uoms tu on tu.business_id = b.id and lower(tu.code) = v.to_unit
 where not exists (
   select 1 from public.unit_conversions uc
    where uc.business_id = b.id
      and lower(uc.from_unit) = v.from_unit
      and lower(uc.to_unit) = v.to_unit
 );

notify pgrst, 'reload schema';

select
  (select count(*) from public.businesses) as businesses,
  (select count(*) from public.uoms
    where business_id is not null and lower(code) = 'page' and ratio = 0.5) as businesses_with_page_ratio,
  (select count(distinct business_id) from public.unit_conversions
    where lower(from_unit) = 'page' and lower(to_unit) = 'sheet' and factor = 0.5
      and business_id is not null) as businesses_with_page_conversion;
