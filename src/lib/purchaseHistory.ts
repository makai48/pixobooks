import { convertQuantity } from "@/lib/uom";
import { formatDate } from "@/lib/utils";
import type {
  Item,
  PurchaseOrder,
  UnitConversion,
  Uom,
} from "@/types";

export type PurchaseHistoryRow = {
  id: string;
  purchaseId: string;
  reference: string;
  purchaseDate: string;
  itemId: string;
  itemName: string;
  category: string;
  supplier: string;
  purchaseQty: number;
  purchaseUom: string;
  baseQty: number;
  baseUom: string;
  receivedBaseQty: number;
  unitPrice: number;
  normalizedUnitPrice: number;
  totalCost: number;
  status: PurchaseOrder["status"];
  receivingStatus: "ordered" | "partial" | "received" | "cancelled";
  receivingUser: string;
  paymentStatus: "unpaid" | "partial" | "paid";
  paymentMethod: string;
  amountPaid: number;
  outstanding: number;
  notes: string;
};

function baseQuantity(
  quantity: number,
  unit: string,
  item: Item | undefined,
  conversions: UnitConversion[],
  uoms: Uom[],
  stored?: number,
): { quantity: number; factor: number } {
  if (typeof stored === "number" && Number.isFinite(stored) && stored >= 0) {
    return {
      quantity: stored,
      factor: quantity > 0 ? stored / quantity : 1,
    };
  }
  const base = item?.baseUnit || unit;
  const result = convertQuantity(quantity, unit, base, conversions, [], uoms);
  if (result && Number.isFinite(result.value) && result.value >= 0) {
    return {
      quantity: result.value,
      factor: quantity > 0 ? result.value / quantity : 1,
    };
  }
  return { quantity: unit === base ? quantity : 0, factor: unit === base ? 1 : 0 };
}

function paymentStatus(po: PurchaseOrder): "unpaid" | "partial" | "paid" {
  if (po.paymentStatus === "paid" || po.paymentStatus === "partial") {
    return po.paymentStatus;
  }
  const paid = Number(po.amountPaid || 0);
  if (paid >= po.total && po.total > 0) return "paid";
  return paid > 0 ? "partial" : "unpaid";
}

export function buildPurchaseHistoryRows(
  purchaseOrders: PurchaseOrder[],
  items: Item[],
  conversions: UnitConversion[] = [],
  uoms: Uom[] = [],
): PurchaseHistoryRow[] {
  const itemById = new Map(items.map((item) => [item.id, item]));
  const rows: PurchaseHistoryRow[] = [];

  for (const po of purchaseOrders) {
    const paid = Math.max(0, Number(po.amountPaid || 0));
    const payableStatus = paymentStatus(po);
    for (const [index, line] of po.lines.entries()) {
      const item = itemById.get(line.materialId);
      const purchaseQty = Number(line.qty || 0);
      const purchaseUom = line.unit || item?.purchaseUnit || item?.baseUnit || "unit";
      const base = baseQuantity(
        purchaseQty,
        purchaseUom,
        item,
        conversions,
        uoms,
        line.orderedBaseQty,
      );
      const hasReceiptValue =
        line.receivedBaseQty !== undefined || line.receivedQty !== undefined;
      const receivedBaseQty = Math.max(
        0,
        hasReceiptValue
          ? Number(line.receivedBaseQty ?? line.receivedQty ?? 0)
          : po.status === "received"
          ? base.quantity
          : 0,
      );
      const receivingStatus =
        po.status === "cancelled"
          ? "cancelled"
          : receivedBaseQty >= base.quantity && base.quantity > 0
          ? "received"
          : receivedBaseQty > 0
          ? "partial"
          : "ordered";
      const unitPrice = Number(line.unitCost || 0);
      rows.push({
        id: `${po.id}:${index}`,
        purchaseId: po.id,
        reference: po.number,
        purchaseDate: po.createdAt,
        itemId: line.materialId,
        itemName: line.name || item?.name || "Unknown item",
        category: item?.category || "Uncategorised",
        supplier: po.vendor || "Unknown supplier",
        purchaseQty,
        purchaseUom,
        baseQty: base.quantity,
        baseUom: item?.baseUnit || purchaseUom,
        receivedBaseQty,
        unitPrice,
        normalizedUnitPrice: base.factor > 0 ? unitPrice / base.factor : 0,
        totalCost: purchaseQty * unitPrice,
        status: po.status,
        receivingStatus,
        receivingUser: po.receivedByName || "Not recorded",
        paymentStatus: payableStatus,
        paymentMethod: po.paymentMethod || "Not recorded",
        amountPaid: paid,
        outstanding: Math.max(0, po.total - paid),
        notes: po.notes || "",
      });
    }
  }
  return rows.sort(
    (a, b) =>
      new Date(b.purchaseDate).getTime() - new Date(a.purchaseDate).getTime(),
  );
}

export type PurchasePriceStats = {
  average: number;
  lowest: number;
  highest: number;
  latest: number;
  previous: number | null;
  change: number | null;
};

export function purchasePriceStats(
  rows: PurchaseHistoryRow[],
  itemId: string,
): PurchasePriceStats | null {
  const prices = rows
    .filter(
      (row) =>
        row.itemId === itemId &&
        row.status !== "cancelled" &&
        row.normalizedUnitPrice > 0,
    )
    .sort(
      (a, b) =>
        new Date(a.purchaseDate).getTime() -
        new Date(b.purchaseDate).getTime(),
    );
  if (!prices.length) return null;
  const latest = prices[prices.length - 1].normalizedUnitPrice;
  const previous =
    prices.length > 1 ? prices[prices.length - 2].normalizedUnitPrice : null;
  return {
    average: prices.reduce((sum, row) => sum + row.normalizedUnitPrice, 0) / prices.length,
    lowest: Math.min(...prices.map((row) => row.normalizedUnitPrice)),
    highest: Math.max(...prices.map((row) => row.normalizedUnitPrice)),
    latest,
    previous,
    change: previous && previous > 0 ? ((latest - previous) / previous) * 100 : null,
  };
}

export function purchaseTrend(
  rows: PurchaseHistoryRow[],
  itemId: string,
): { label: string; value: number }[] {
  return rows
    .filter(
      (row) =>
        row.itemId === itemId &&
        row.status !== "cancelled" &&
        row.normalizedUnitPrice > 0,
    )
    .sort(
      (a, b) =>
        new Date(a.purchaseDate).getTime() -
        new Date(b.purchaseDate).getTime(),
    )
    .map((row) => ({
      label: formatDate(row.purchaseDate),
      value: row.normalizedUnitPrice,
    }));
}
