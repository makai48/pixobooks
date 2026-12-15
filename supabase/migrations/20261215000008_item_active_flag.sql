-- Item deactivation: an inactive item is hidden from the POS, purchase-order
-- and document pickers, reorder suggestions and BOM material lists, while its
-- row, stock and full movement history stay intact (deletion already refuses
-- items with history, and the delete dialog points here). Reactivation is the
-- same flag flipped back, so nothing is ever destroyed by deactivating.
--
-- The client treats a missing flag (pre-migration database, or a row that
-- predates it) as active, so applying this is additive only. Idempotent:
-- safe to re-run in the SQL editor.

alter table public.items
  add column if not exists is_active boolean default true;

update public.items set is_active = true where is_active is null;

alter table public.items
  alter column is_active set default true,
  alter column is_active set not null;

comment on column public.items.is_active is
  'False hides the item from transactional pickers (POS, PO, quotes, invoices, BOM, reorders). Stock, history and the Inventory register (Inactive filter) are unaffected.';

-- Reload PostgREST's schema cache: without this the new column stays
-- invisible to the API (PGRST204) even though it exists in the database.
notify pgrst, 'reload schema';

-- Verdict row: column_present must be true before the client deploy relies on
-- the flag; inactive_count shows how many items are already deactivated.
select
  exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'items' and column_name = 'is_active'
  ) as column_present,
  (select count(*) from public.items where is_active = false) as inactive_count;
