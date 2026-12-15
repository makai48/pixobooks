import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { POLL } from "@/lib/egress";
import { supabase } from "@/lib/supabase";
import { mapItem } from "@/lib/mappers";
import { toErrorMessage } from "@/lib/utils";
import {
  ITEM_ACTIVE_FLAG_MISSING_MESSAGE,
  isAnonPrivilegeError,
  isMissingActiveFlagError,
  requireWriteSession,
} from "@/lib/writeSession";
import type { Item } from "@/types";
import { seedItems, seedCustomers } from "@/lib/seedData";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { withBusiness, withBusinessAll } from "@/lib/tenant";

export function useItems() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["items", businessId],
    queryFn: async () => {
      // Explicit columns: the row holds the image URL only (uploads go to
      // Storage), and a new wide column must never join the catalog payload
      // by default. Legacy rows that still carry an inline base64 image are
      // the only weight left here.
      const columns =
        "id, sku, barcode, name, category, price, cost, stock, base_unit, base_uom_id, units, bom, is_material, item_type, image_url, suppliers, emoji, low_stock_threshold, allow_decimal_qty, purchase_unit, sale_unit, purchase_uom_id, sale_uom_id, preferred_supplier_id, preferred_supplier_name, price_uom, cost_uom, product_category, can_purchase, can_sell, pos_visible, created_at, updated_at";
      const fetchItems = (withActiveFlag: boolean) => {
        let q = supabase
          .from("items")
          .select(withActiveFlag ? `${columns}, is_active` : columns)
          .order("name");
        if (businessId) q = q.eq("business_id", businessId);
        return q;
      };
      const { data, error } = await fetchItems(true);
      if (error) {
        // The is_active column ships in its own migration
        // (20261215000008). Until it is applied the app must keep loading
        // the catalog, with every item reading as active - the mapper
        // already defaults a missing flag that way.
        if (!isMissingActiveFlagError(error)) throw error;
        const retry = await fetchItems(false);
        if (retry.error) throw retry.error;
        return (retry.data || []).map(mapItem);
      }
      return (data || []).map(mapItem);
    },
    // No polling: item writes invalidate this key and Realtime patches other
    // devices. A 15-second full-catalog refetch (images included) dominated
    // egress on every screen.
    refetchInterval: POLL.off,
  });
}

export type UpsertPayload = Partial<Item> & { id?: string };

const ITEM_SESSION_MESSAGE =
  "Your session has expired. Sign in again, then save the item.";

/**
 * Item writes must never fall through to the anon role. If the stored session
 * has expired (or was cleared), fail with a sign-in instruction instead of
 * leaking Postgres' "permission denied ... GRANT ... TO anon" hint.
 */
async function requireSignedInSession(): Promise<void> {
  await requireWriteSession(ITEM_SESSION_MESSAGE);
}

function itemWriteError(error: unknown, action: string): Error {
  if (isAnonPrivilegeError(error)) return new Error(ITEM_SESSION_MESSAGE);
  if (isMissingActiveFlagError(error)) {
    return new Error(ITEM_ACTIVE_FLAG_MISSING_MESSAGE);
  }
  return new Error(
    `Item could not be ${action}: ${toErrorMessage(error, "unknown database error")}`,
  );
}

export function buildItemRow(item: UpsertPayload): Record<string, unknown> {
  const itemType = item.itemType || (item.isMaterial ? "material" : "product");
  const isMaterial = itemType === "material" || itemType === "intermediate";
  const baseUnit = item.baseUnit || "pc";
  // A service is billed work: it never carries stock, cost or a stock alert.
  // Enforced here as well as in the form, so an import or a clone cannot
  // reintroduce them.
  const isService = item.productCategory === "service";
  return {
    sku: item.sku,
    barcode: item.barcode || null,
    name: item.name,
    category: item.category || "General",
    price: item.price ?? 0,
    cost: isService ? 0 : item.cost ?? 0,
    stock: isService ? 0 : item.stock ?? 0,
    base_unit: baseUnit,
    units: item.units || [],
    bom: isService ? null : item.bom || null,
    is_material: isService ? false : isMaterial,
    item_type: itemType,
    image_url: item.imageUrl || null,
    suppliers: item.suppliers || [],
    emoji: item.emoji || null,
    low_stock_threshold: isService ? 0 : item.lowStockThreshold ?? 10,
    allow_decimal_qty: !!item.allowDecimalQty,
    purchase_unit: item.purchaseUnit || baseUnit,
    sale_unit: item.saleUnit || baseUnit,
    preferred_supplier_id: item.preferredSupplierId || null,
    preferred_supplier_name: item.preferredSupplierName || null,
    price_uom: item.priceUom || null,
    cost_uom: item.costUom || null,
    product_category: item.productCategory || "goods",
    can_purchase: item.canPurchase ?? null,
    can_sell: item.canSell ?? null,
    pos_visible: item.posVisible ?? null,
    // Only sent when the caller actually carries the flag: a partial payload
    // that never read the item must not silently reactivate it, and a new
    // item takes the column default (active).
    ...(item.active === undefined ? {} : { is_active: item.active }),
    updated_at: new Date().toISOString(),
  };
}

export function useUpsertItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (item: UpsertPayload) => {
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        const { OfflineQueue } = await import("@/lib/offlineQueue");
        const row = withBusiness(buildItemRow(item));
        const id = await OfflineQueue.enqueue(item.id ? "item.update" : "item.create", { id: item.id, row }, {
          sku: String(item.sku || ""),
        });
        throw new Error(`OFFLINE_QUEUED:${id}`);
      }
      await requireSignedInSession();
      const payload = withBusiness(buildItemRow(item));
      if (item.id) {
        // Stock edits made in the item form are inventory movements, not a
        // silent field write: strip the value here and post the delta through
        // the ledger below so history and on-hand stay reconcilable.
        const { data: before } = await supabase
          .from("items")
          .select("stock, name")
          .eq("id", item.id)
          .maybeSingle();
        const desiredStock = Number(item.stock ?? before?.stock ?? 0);
        const currentStock = Number(before?.stock ?? 0);
        const { stock: _stock, ...rest } = payload;
        let { data, error } = await supabase
          .from("items")
          .update(rest)
          .eq("id", item.id)
          .select()
          .single();
        if (error && isMissingActiveFlagError(error) && rest.is_active !== false) {
          // Pre-0008 database: the form always carries the flag, so an
          // ordinary edit would fail on a column that is not there yet.
          // The item is active by definition until the column exists, so
          // retrying without the flag changes nothing. A save that asks
          // to deactivate (is_active === false) never retries - that
          // intent needs the migration and fails with its instructions.
          const { is_active: _flag, ...restNoFlag } = rest;
          ({ data, error } = await supabase
            .from("items")
            .update(restNoFlag)
            .eq("id", item.id)
            .select()
            .single());
        }
        if (error) throw itemWriteError(error, "updated");
        if (Number.isFinite(desiredStock) && Math.abs(desiredStock - currentStock) > 1e-9) {
          const { executeStockWrite } = await import("@/lib/stockWrite");
          await executeStockWrite({
            itemId: item.id,
            itemName: String(item.name || before?.name || "Item"),
            oldStock: currentStock,
            newStock: desiredStock,
            reason: "Item form stock correction",
            adjustmentType: "correction",
          });
        }
        return mapItem(data);
      }
      const initial = Number(payload.stock ?? 0);
      const { stock: _initialStock, ...catalogPayload } = payload;
      let { data, error } = await supabase
        .from("items")
        .insert({ ...catalogPayload, stock: 0 })
        .select()
        .single();
      if (error && isMissingActiveFlagError(error) && catalogPayload.is_active !== false) {
        // Same pre-0008 retry as the update path: a new item is active by
        // default, so dropping the flag loses nothing.
        const { is_active: _flag, ...catalogNoFlag } = catalogPayload;
        ({ data, error } = await supabase
          .from("items")
          .insert({ ...catalogNoFlag, stock: 0 })
          .select()
          .single());
      }
      if (error) throw itemWriteError(error, "saved");
      // Record the initial quantity as an opening movement so the ledger
      // starts from the same balance the item was created with.
      if (initial !== 0) {
        const { error: openingError } = await supabase.rpc("adjust_stock", {
          p_item_id: data.id,
          p_new_stock: initial,
          p_reason: "Opening stock at item creation",
          p_adjustment_type: "opening",
          p_operation_id: `item:${data.id}`,
        });
        if (openingError) {
          // The item exists but its opening stock does not. Roll it back so a
          // reported failure really saved nothing - otherwise the user retries
          // and ends up with a duplicate item.
          const { error: rollbackError } = await supabase
            .from("items")
            .delete()
            .eq("id", data.id);
          throw new Error(
            rollbackError
              ? `Opening stock failed (${toErrorMessage(openingError, "unknown database error")}) and the item could not be rolled back. Check Inventory for "${item.name}".`
              : `Item was not saved: opening stock failed (${toErrorMessage(openingError, "unknown database error")}).`
          );
        }
      }
      return mapItem(data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["items"] });
      qc.invalidateQueries({ queryKey: ["stock_movements"] });
    },
  });
}

export function useDeleteItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await requireSignedInSession();
      const { error } = await supabase.from("items").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["items"] });
      qc.invalidateQueries({ queryKey: ["stock_movements"] });
    },
  });
}

/**
 * Deactivate / reactivate one item. Deliberately a narrow flag update, not
 * useUpsertItem: the full-form writer would need the whole catalog row, and
 * a list toggle must never be able to clobber price, stock or type while
 * flipping visibility. Stock, history and valuations are untouched either
 * way; the item simply leaves (or rejoins) the transactional pickers.
 */
export function useSetItemActive() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, active }: { id: string; active: boolean }) => {
      await requireSignedInSession();
      const { error } = await supabase
        .from("items")
        .update({ is_active: active, updated_at: new Date().toISOString() })
        .eq("id", id);
      if (error) throw itemWriteError(error, active ? "reactivated" : "deactivated");
      return active;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["items"] });
    },
  });
}

export function useSeedSampleData() {
  const qc = useQueryClient();
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useMutation({
    mutationFn: async () => {
      let existingQ = supabase.from("items").select("id").limit(1);
      if (businessId) existingQ = existingQ.eq("business_id", businessId);
      const { data: existing } = await existingQ;
      if (existing && existing.length > 0) {
        throw new Error("Catalog already has items — clear inventory before re-seeding.");
      }
      const materials = seedItems.filter(
        (i) => i.itemType === "material" || i.itemType === "intermediate"
      );
      const sellables = seedItems.filter(
        (i) => i.itemType === "product" || i.itemType === "ready"
      );

      const matInserts = materials.map((m) => ({
        sku: m.sku,
        barcode: m.barcode || null,
        name: m.name,
        category: m.category,
        price: m.price,
        cost: m.cost,
         stock: 0,
        base_unit: m.baseUnit,
        units: m.units,
        bom: null,
        is_material: true,
        item_type: m.itemType,
        emoji: m.emoji || null,
        suppliers: [],
        low_stock_threshold: 10,
      }));

      const { data: matRows, error: matErr } = await supabase
        .from("items")
        .insert(withBusinessAll(matInserts))
        .select("id, sku");
      if (matErr) throw matErr;

      const skuToId = new Map<string, string>();
      (matRows || []).forEach((r) => skuToId.set(r.sku, r.id));
      const matKeyToId = new Map<string, string>();
      materials.forEach((m) => {
        const id = skuToId.get(m.sku);
        if (id) matKeyToId.set(m.key, id);
      });

      const prodInserts = sellables.map((p) => ({
        sku: p.sku,
        barcode: p.barcode || null,
        name: p.name,
        category: p.category,
        price: p.price,
        cost: p.cost,
         stock: 0,
        base_unit: p.baseUnit,
        units: p.units,
        bom: p.bomKeys
          ? p.bomKeys
              .map((b) => ({ materialId: matKeyToId.get(b.materialKey) || "", qty: b.qty }))
              .filter((b) => b.materialId)
          : null,
        is_material: false,
        item_type: p.itemType,
        emoji: p.emoji || null,
        suppliers: [],
        low_stock_threshold: 10,
      }));

      const { data: prodRows, error: prodErr } = await supabase
        .from("items")
        .insert(withBusinessAll(prodInserts))
        .select("id, sku");
      if (prodErr) throw prodErr;

      const custInserts = seedCustomers.map((c) => ({
        name: c.name,
        phone: c.phone,
        email: c.email,
        total_spent: 0,
        loyalty_points: 0,
      }));
      const { error: custErr } = await supabase
        .from("customers")
        .insert(withBusinessAll(custInserts));
      if (custErr) throw custErr;

       // Sample stock is real inventory: seed an opening ledger movement per
       // item. The ledger is the only writer of the cached balance.
      const { buildAdjustmentMovement } = await import("@/lib/stockLedger");
        const openingMovements = [] as ReturnType<typeof buildAdjustmentMovement>;
        const addOpenings = (
          rows: { id: string; sku: string }[] | null,
          source: { sku: string; stock: number }[]
        ) => {
          for (const r of rows || []) {
            const seed = source.find((s) => s.sku === r.sku);
            const qty = Number(seed?.stock ?? 0);
            if (qty === 0) continue;
            openingMovements.push(
              ...buildAdjustmentMovement({
                itemId: r.id,
                delta: qty,
                sourceType: "opening",
                sourceId: `item:${r.id}`,
                reason: "Opening stock — sample data",
              })
            );
          }
        };
        addOpenings(matRows, materials);
        addOpenings(prodRows, sellables);
      for (const movement of openingMovements) {
        const { error: openingError } = await supabase.rpc("adjust_stock", {
          p_item_id: movement.itemId,
          p_new_stock: movement.qtyBase,
          p_reason: movement.reason,
          p_adjustment_type: "opening",
          p_operation_id: movement.sourceId,
        });
        if (openingError) throw openingError;
      }
    },
    onSuccess: () => {
      qc.invalidateQueries();
    },
  });
}
