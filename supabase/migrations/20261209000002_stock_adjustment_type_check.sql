-- Repair: stock_adjustments.adjustment_type rejects values the app writes.
--
-- Symptom: creating an item with opening stock fails AFTER the item row is
-- written:
--   new row for relation "stock_adjustments" violates check constraint
--   "stock_adjustments_adjustment_type_check" ... code 23514
-- The deployed table predates this repo, and its CHECK only knew a handful of
-- values - 'opening' (written by adjust_stock from item creation and offline
-- replay) was not one of them.
--
-- What this does
--   1. Reads the values already stored (they are always kept valid).
--   2. Drops every CHECK constraint on stock_adjustments that mentions
--      adjustment_type.
--   3. Re-adds one CHECK that accepts the app's complete vocabulary plus every
--      value already present, then validates it.
--
-- Idempotent: re-running drops and recreates the same constraint. No row is
-- changed or deleted.

do $$
declare
  v_table constant text := 'stock_adjustments';
  v_col constant text := 'adjustment_type';
  v_constraint constant text := 'stock_adjustments_adjustment_type_check';
  -- Every value the app writes today, plus the historical vocabulary.
  v_vocabulary text[] := array[
    'opening', 'manual', 'correction', 'stocktake', 'sale', 'void',
    'receipt', 'issue', 'return', 'damage', 'loss', 'expiry',
    'transfer', 'recount', 'adjustment'
  ];
  v_existing text[];
  v_allowed text[];
  v_con record;
  v_dropped int := 0;
begin
  if to_regclass('public.' || v_table) is null then
    raise notice '% missing - nothing to repair', v_table;
    return;
  end if;

  -- Values already stored: keep them valid no matter what they are.
  select array_agg(distinct btrim(adjustment_type::text))
    into v_existing
    from public.stock_adjustments
   where adjustment_type is not null;

  v_allowed := array(
    select distinct v
      from unnest(v_vocabulary || coalesce(v_existing, '{}'::text[])) as v
     where v is not null and v <> ''
     order by v
  );

  -- Drop every CHECK that constrains adjustment_type (whatever its name).
  for v_con in
    select con.conname, pg_get_constraintdef(con.oid) as def
      from pg_constraint con
     where con.conrelid = ('public.' || v_table)::regclass
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%' || v_col || '%'
  loop
    raise notice 'dropping %: %', v_con.conname, v_con.def;
    execute format(
      'alter table public.%I drop constraint %I', v_table, v_con.conname);
    v_dropped := v_dropped + 1;
  end loop;

  -- Re-add one constraint over the merged vocabulary. NOT VALID first so a
  -- single legacy oddity cannot block the repair; VALIDATE then checks it.
  execute format(
    'alter table public.%I add constraint %I check (%I::text = any (%L::text[])) not valid',
    v_table, v_constraint, v_col, v_allowed);
  execute format(
    'alter table public.%I validate constraint %I', v_table, v_constraint);

  raise notice 'stock_adjustments: % constraint(s) replaced, allowed = %',
    v_dropped, array_to_string(v_allowed, ', ');
end $$;

notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Verdict: constraint_ok must be true and 'opening' must be accepted.
-- ---------------------------------------------------------------------------
select
  exists (
    select 1 from pg_constraint
     where conrelid = 'public.stock_adjustments'::regclass
       and conname = 'stock_adjustments_adjustment_type_check'
       and convalidated
  ) as constraint_ok,
  exists (
    select 1 from pg_constraint
     where conrelid = 'public.stock_adjustments'::regclass
       and conname = 'stock_adjustments_adjustment_type_check'
       and pg_get_constraintdef(oid) ilike '%opening%'
  ) as opening_allowed,
  (select count(*) from public.stock_adjustments) as existing_rows;
