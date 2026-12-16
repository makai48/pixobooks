-- Make the print UOM configuration self-maintaining.
--
-- 0013 seeded the print factors globally (invisible to business-filtered
-- client reads) and 0014 backfilled them per business. Left there, the
-- next business created in the app would silently lose page->sheet
-- resolution again, and a mis-based product (base unit neither sale nor
-- purchase, the clone trap from 0015) would sit unnoticed. This makes
-- the configuration structural instead of episodic:
--
--   * seed_business_print_uoms(p_business) - the 0014 backfill as a
--     reusable, idempotent per-business seeder (NOT EXISTS guards only,
--     never ON CONFLICT targets - deployed indexes drift, see 0013);
--   * an AFTER INSERT trigger on businesses runs it for every future
--     business, whoever creates it;
--   * backfill: run it once for every existing business;
--   * item_uom_inconsistencies view (security invoker, so RLS still
--     scopes rows to the caller's businesses) flagging products whose
--     base unit is neither sale nor purchase unit and BOM lines whose
--     unit cannot resolve to the material's base unit through the
--     units[] / conversions / category-ratio chain.
--
-- Safe to re-run. Apply after 20261215000015.

-- The original UOM migration left a GLOBAL unique index on
-- (lower(from_unit), lower(to_unit)) (unit_conversions_pair_uidx) that
-- the tenant-scoping migration never dropped (expression indexes do not
-- match its constraint/index name scans). While it exists, a conversion
-- pair can only ever exist once worldwide, so per-business seeding
-- collides with 23505. Drop every such global pair index by definition
-- match; the per-business unique index from the tenant migration
-- (business_id, from_unit, to_unit) remains and keeps pairs unique
-- within each business.
do $$
declare
  r record;
begin
  for r in
    select indexrelid::regclass::text as idx
      from pg_index i
     where i.indrelid = 'public.unit_conversions'::regclass
       and i.indisunique
       and pg_get_indexdef(i.indexrelid) like '%lower(from_unit)%'
       and pg_get_indexdef(i.indexrelid) not like '%business_id%'
  loop
    execute format('drop index if exists %s', r.idx);
  end loop;
end $$;

create or replace function public.seed_business_print_uoms(p_business uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_business is null then return; end if;

  insert into public.uom_categories (business_id, name, description)
  select p_business, v.name, v.description
    from (values
      ('paper', 'Printing quantity: Page, Sheet, Ream'),
      ('ink', 'Ink & consumables')
    ) as v(name, description)
   where not exists (
     select 1 from public.uom_categories c
      where c.business_id = p_business and c.name = v.name
   );

  insert into public.uoms (business_id, code, name, discrete)
  select p_business, v.code, v.name, v.discrete
    from (values
      ('sheet', 'Sheet', true),
      ('page', 'Page', true),
      ('ream', 'Ream', true),
      ('impression', 'Impression', true)
    ) as v(code, name, discrete)
   where not exists (
     select 1 from public.uoms u
      where u.business_id = p_business and lower(u.code) = v.code
   );

  update public.uom_categories c
     set reference_uom_id = u.id
    from public.uoms u
   where u.business_id is not distinct from c.business_id
     and c.name = 'paper'
     and lower(u.code) = 'sheet'
     and c.reference_uom_id is null;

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

  -- Adopt an orphaned global (null-business) print conversion into this
  -- business when it has no row of its own for the pair.
  update public.unit_conversions uc
     set business_id = p_business
    from (values ('page', 'sheet'), ('ream', 'sheet')) as v(from_unit, to_unit)
   where uc.business_id is null
     and lower(uc.from_unit) = v.from_unit
     and lower(uc.to_unit) = v.to_unit
     and not exists (
       select 1 from public.unit_conversions own
        where own.business_id = p_business
          and lower(own.from_unit) = v.from_unit
          and lower(own.to_unit) = v.to_unit
     );

  insert into public.unit_conversions (business_id, from_unit, to_unit, factor, category, from_uom_id, to_uom_id)
  select p_business, v.from_unit, v.to_unit, v.factor, 'paper', fu.id, tu.id
    from (values ('page', 'sheet', 0.5), ('ream', 'sheet', 500)) as v(from_unit, to_unit, factor)
    left join public.uoms fu on fu.business_id = p_business and lower(fu.code) = v.from_unit
    left join public.uoms tu on tu.business_id = p_business and lower(tu.code) = v.to_unit
   where not exists (
     select 1 from public.unit_conversions uc
      where uc.business_id = p_business
        and lower(uc.from_unit) = v.from_unit
        and lower(uc.to_unit) = v.to_unit
   );
end;
$$;
revoke all on function public.seed_business_print_uoms(uuid) from public, anon, authenticated;

create or replace function public.trg_seed_business_print_uoms()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.seed_business_print_uoms(new.id);
  return new;
end;
$$;
revoke all on function public.trg_seed_business_print_uoms() from public, anon, authenticated;

drop trigger if exists businesses_seed_print_uoms on public.businesses;
create trigger businesses_seed_print_uoms
  after insert on public.businesses
  for each row execute function public.trg_seed_business_print_uoms();

do $$
declare
  b record;
begin
  for b in select id from public.businesses loop
    perform public.seed_business_print_uoms(b.id);
  end loop;
end $$;

create or replace view public.item_uom_inconsistencies
  with (security_invoker = true) as
  select i.id::text as item_id,
         i.business_id,
         i.name,
         'product base unit is neither sale nor purchase unit' as issue
    from public.items i
   where i.item_type = 'product'
     and coalesce(i.product_category, 'goods') <> 'service'
     and coalesce(nullif(i.sale_unit, ''), nullif(i.purchase_unit, '')) is not null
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
  to_regprocedure('public.seed_business_print_uoms(uuid)') is not null as seeder_present,
  (select count(*) from public.item_uom_inconsistencies) as inconsistencies_found;
