-- Store the supplier-side person responsible for a specific order.
-- This is a snapshot: supplier contacts can change after the PO is issued.
alter table public.purchase_orders
  add column if not exists supplier_agent_name text;

comment on column public.purchase_orders.supplier_agent_name is
  'Supplier-side agent or staff member responsible for this purchase order';
