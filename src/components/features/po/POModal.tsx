import { useEffect, useId, useMemo, useState } from "react";
import { X, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useItems } from "@/hooks/useItems";
import { useSuppliers } from "@/hooks/useSuppliers";
import { useShopSettings } from "@/hooks/useShopSettings";
import { useUpsertPO } from "@/hooks/usePurchaseOrders";
import { useUnitConversions } from "@/hooks/useUnitConversions";
import { useUoms } from "@/hooks/useUoms";
import { useAuth } from "@/hooks/useAuth";
import { cn, formatCurrency } from "@/lib/utils";
import GlassDatePicker from "@/components/ui/GlassDatePicker";
import GlassSelect from "@/components/ui/GlassSelect";
import AmountInput from "@/components/ui/AmountInput";
import MoneyText from "@/components/ui/MoneyText";
import VendorSelect from "@/components/features/suppliers/VendorSelect";
import {
  relatedUoms,
  validateTransactionQty,
  convertQuantity,
} from "@/lib/uom";
import { purchaseUnitCost } from "@/lib/purchasePricing";
import type { Item, POLine, POStatus, PurchaseOrder } from "@/types";
import { toErrorMessage } from "@/lib/utils";
import { useDialogA11y } from "@/lib/useDialogA11y";

const normSupplier = (value?: string | null) =>
  (value || "").trim().toLowerCase();

/** An item belongs to the selected supplier when it is their preferred item
 *  or names them in its supplier list. Matching by supplier id covers a
 *  renamed supplier whose snapshot name on the item is stale. */
function itemMatchesSupplier(
  item: Item,
  vendorName: string,
  vendorId?: string | null,
): boolean {
  const vendor = normSupplier(vendorName);
  if (!vendor) return true;
  if (vendorId && item.preferredSupplierId === vendorId) return true;
  if (normSupplier(item.preferredSupplierName) === vendor) return true;
  return (item.suppliers || []).some(
    (supplier) =>
      (!!vendorId && supplier.id === vendorId) ||
      normSupplier(supplier.name) === vendor,
  );
}

export default function POModal({
  po,
  initial,
  onClose,
}: {
  po: PurchaseOrder | null;
  /** Prefilled draft (reorder suggestions): vendor and lines for a new PO. */
  initial?: { vendor?: string; lines: POLine[] };
  onClose: () => void;
}) {
  const { profile } = useAuth();
  const { data: items = [], refetch: refetchItems } = useItems();
  const { data: suppliers = [] } = useSuppliers();
  const { data: settings } = useShopSettings();
  const { data: conversions = [] } = useUnitConversions();
  const { data: uoms = [] } = useUoms();
  const upsert = useUpsertPO();
  const titleId = useId();
  const panelRef = useDialogA11y<HTMLDivElement>(onClose);

  const unitOptions = (matId: string): string[] => {
    const mat = allMaterials.find((m) => m.id === matId);
    const purchase = mat?.purchaseUnit || mat?.baseUnit || "pc";
    const base = mat?.baseUnit || "pc";
    return Array.from(new Set([...relatedUoms(purchase, conversions, [], uoms), base]))
      .sort((a, b) => a.localeCompare(b));
  };

  const [vendor, setVendor] = useState(initial?.vendor ?? "");

  // Every purchasable inventory item is orderable — not only rows flagged as
  // raw materials. An item added in Inventory (including a "ready" product)
  // must appear here as soon as the modal opens, so the list follows the
  // Purchase Orders channel rather than the older isMaterial flag.
  const allMaterials = useMemo(
    () =>
      items.filter(
        (i) =>
          i.canPurchase !== false &&
          // Deactivated items are not offered for new lines; a line already
          // carrying one keeps it visible via materialChoices below.
          i.active !== false &&
          i.productCategory !== "service" &&
          i.productCategory !== "kit"
      ),
    [items]
  );

  // Once a supplier is chosen, the picker only offers that supplier's items.
  // With no supplier selected the full purchasable catalog stays available.
  const selectedSupplier = useMemo(
    () =>
      suppliers.find(
        (supplier) => normSupplier(supplier.name) === normSupplier(vendor),
      ),
    [suppliers, vendor],
  );
  const materials = useMemo(
    () =>
      vendor.trim()
        ? allMaterials.filter((item) =>
            itemMatchesSupplier(item, vendor, selectedSupplier?.id),
          )
        : allMaterials,
    [allMaterials, vendor, selectedSupplier],
  );
  const [expected, setExpected] = useState("");
  const [supplierAgentName, setSupplierAgentName] = useState("");
  const [status, setStatus] = useState<POStatus>("draft");
  const [notes, setNotes] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("");
  const [amountPaid, setAmountPaid] = useState(0);
  const [lines, setLines] = useState<POLine[]>(initial?.lines ?? []);
  /** The freshly added line stays highlighted until another one is created. */
  const [activeLine, setActiveLine] = useState<POLine | null>(null);

  useEffect(() => {
    if (po) {
      setVendor(po.vendor);
      setExpected(po.expectedDate || "");
      setSupplierAgentName(po.supplierAgentName || "");
      setStatus(po.status);
      setNotes(po.notes || "");
      setPaymentMethod(po.paymentMethod || "");
      setAmountPaid(Number(po.amountPaid || 0));
      setLines(po.lines);
      setActiveLine(null);
    }
  }, [po]);

  // Always read the live catalog when the editor opens: an item created after
  // this screen was last visited must be selectable without a page reload.
  useEffect(() => {
    void refetchItems();
  }, [refetchItems]);

  // Older lines were saved before the unit was required on every row. Once the
  // catalog is known, show their effective packing unit so the picker never
  // reads "Unit" on a row that already has a material and cost.
  useEffect(() => {
    if (!allMaterials.length) return;
    setLines((prev) => {
      let changed = false;
      const next = prev.map((l) => {
        if (l.unit || !l.materialId) return l;
        const m = allMaterials.find((x) => x.id === l.materialId);
        if (!m) return l;
        changed = true;
        return { ...l, unit: m.purchaseUnit || m.baseUnit };
      });
      return changed ? next : prev;
    });
  }, [allMaterials]);

  /** First missing field on a line, in the order the row reads. */
  const lineIssue = (l: POLine): string | null => {
    if (!l.materialId) return "Select a material on the new line first";
    if (!(l.qty > 0)) return `Enter a quantity for "${l.name}"`;
    if (!l.unit) return `Choose a unit for "${l.name}"`;
    if (!(l.unitCost > 0)) return `Enter a unit cost for "${l.name}"`;
    return null;
  };

  const addLine = () => {
    if (!allMaterials.length) return toast.error("Add a purchasable item in Inventory first");
    if (vendor.trim() && !materials.length) {
      return toast.error(
        `No items are linked to ${vendor.trim()} yet. Link an item to this supplier in Inventory first.`,
      );
    }
    // A new line cannot start until the highlighted one is complete.
    if (activeLine && lines.includes(activeLine)) {
      const issue = lineIssue(activeLine);
      if (issue) return toast.error(issue);
    }
    const line: POLine = {
      materialId: "",
      name: "",
      qty: 0,
      unit: "",
      unitCost: 0,
    };
    setLines((prev) => [line, ...prev]);
    setActiveLine(line);
  };

  const updateLine = (idx: number, patch: Partial<POLine>) => {
    const current = lines[idx];
    if (!current) return;
    const next = { ...current, ...patch };
    setLines(lines.map((l, i) => (i === idx ? next : l)));
    if (activeLine === current) setActiveLine(next);
  };

  const removeLine = (idx: number) => {
    const removed = lines[idx];
    setLines(lines.filter((_, i) => i !== idx));
    if (activeLine === removed) setActiveLine(null);
  };

  const selectMat = (idx: number, matId: string) => {
    const m = allMaterials.find((x) => x.id === matId);
    if (!m) {
      updateLine(idx, { materialId: "", name: "", unit: "", unitCost: 0 });
      return;
    }
    updateLine(idx, {
      materialId: matId,
      name: m.name,
      unit: m.purchaseUnit || m.baseUnit,
      unitCost: purchaseUnitCost(m, m.purchaseUnit || m.baseUnit, conversions, uoms),
    });
  };

  /**
   * Item costs are stored in costUom (normally the item's base UOM). A PO
   * line is quoted in its selected ordering UOM, so convert the preset cost
   * into that UOM before showing it. A missing conversion deliberately falls
   * back to the stored value: the buyer can still correct it manually.
   */
  const changeLineUnit = (idx: number, unit: string) => {
    const current = lines[idx];
    const mat = current?.materialId
      ? allMaterials.find((item) => item.id === current.materialId)
      : undefined;
    if (!current || !mat) {
      updateLine(idx, { unit });
      return;
    }
    const previousUnit = current.unit || mat.purchaseUnit || mat.baseUnit;
    const previousAutoCost = purchaseUnitCost(mat, previousUnit, conversions, uoms);
    const nextAutoCost = purchaseUnitCost(mat, unit, conversions, uoms);
    // Preserve a buyer's deliberate override. A catalog-derived cost follows
    // the UOM so changing from carton to piece remains useful by default.
    const cost = Math.abs(current.unitCost - previousAutoCost) < 0.000001
      ? nextAutoCost
      : current.unitCost;
    updateLine(idx, { unit, unitCost: cost });
  };

  const subtotal = lines.reduce((s, l) => s + l.qty * l.unitCost, 0);
  const tax = settings ? subtotal * (settings.taxRate / 100) : 0;
  const total = subtotal + tax;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vendor.trim()) return toast.error("Vendor is required");
    if (!lines.length) return toast.error("Add at least one line");
    if (amountPaid < 0 || amountPaid > total) {
      return toast.error("Amount paid must be between zero and the purchase total");
    }
    const resolvedPaymentStatus =
      amountPaid >= total && total > 0
        ? "paid"
        : amountPaid > 0
        ? "partial"
        : "unpaid";
    // Central UOM gate: ordered unit must be family-compatible with the
    // material's base unit, and ordered qty must satisfy its rule. Every
    // field on every line must be filled first.
    for (const l of lines) {
      const issue = lineIssue(l);
      if (issue) return toast.error(issue);
      const mat = allMaterials.find((m) => m.id === l.materialId) ||
        materials.find((m) => m.id === l.materialId);
      // A new PO may only contain the selected supplier's items. Existing
      // drafts keep their saved lines; only new selections are constrained
      // by the filtered picker.
      if (
        !po &&
        mat &&
        vendor.trim() &&
        !itemMatchesSupplier(mat, vendor, selectedSupplier?.id)
      ) {
        return toast.error(
          `"${l.name}" is not supplied by ${vendor.trim()}. Remove it or choose another supplier.`,
        );
      }
      const base = mat?.baseUnit || "pc";
      const unit = l.unit || mat?.purchaseUnit || base;
      // A defined conversion path is what matters - not the unit family.
      const path = convertQuantity(1, unit, base, conversions, [], uoms);
      if (!path || !(path.value > 0)) {
        return toast.error(`"${l.name}": no conversion from ${unit} to ${base}`);
      }
      const check = validateTransactionQty(l.qty, unit, uoms, {
        itemAllowDecimalQty: mat?.allowDecimalQty,
        label: `"${l.name}" quantity`,
      });
      if (!check.ok) return toast.error(check.reason);
    }
    try {
      await upsert.mutateAsync({
        id: po?.id,
        number: po?.number,
        vendor: vendor.trim(),
        supplierAgentName: supplierAgentName.trim() || null,
        expectedDate: expected || null,
        status,
        notes: notes || null,
        lines,
        subtotal,
        tax,
        total,
        paymentStatus: resolvedPaymentStatus,
        paymentMethod: paymentMethod || null,
        amountPaid,
        createdBy: profile?.id,
        createdByName: profile?.name,
      });
      toast.success(po ? "PO updated" : "PO created");
      onClose();
    } catch (err) {
      toast.error(toErrorMessage(err, "Save failed"));
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-2 md:p-4 animate-fade-in">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="paper-card w-full max-w-2xl max-h-[94dvh] md:max-h-[92vh] overflow-hidden flex flex-col"
      >
        <div className="px-2.5 md:px-5 py-2 md:py-4 border-b flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="text-[9px] md:text-[11px] uppercase tracking-wide md:tracking-widest text-ink-mute truncate">
              {po ? `Edit ${po.number}` : "New purchase order"}
            </div>
            <h2 id={titleId} className="font-display text-base md:text-xl font-bold leading-tight">
              Order materials
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn btn-ghost btn-sm max-md:w-7 max-md:px-0 shrink-0"
            aria-label="Close purchase order"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          id="po-form"
          onSubmit={save}
          className="flex-1 overflow-auto p-2.5 md:p-5 space-y-2 md:space-y-5"
        >
          <div className="grid grid-cols-2 md:grid-cols-4 gap-1.5 md:gap-3">
            <div className="col-span-2">
              <label htmlFor="po-vendor" className="label text-[9px] md:text-xs">Vendor</label>
              <VendorSelect
                id="po-vendor"
                value={vendor}
                onChange={setVendor}
                placeholder="Select supplier..."
                autoFocus
              />
            </div>
            <label htmlFor="po-supplier-agent" className="label text-[9px] md:text-xs">
              Supplier agent / staff
              <input
                id="po-supplier-agent"
                value={supplierAgentName}
                onChange={(e) => setSupplierAgentName(e.target.value)}
                placeholder="Person handling this order"
                className="input mt-1"
              />
            </label>
            <div>
              <label htmlFor="po-status" className="label text-[9px] md:text-xs">Status</label>
              <GlassSelect
                id="po-status"
                value={status}
                onChange={(v) => setStatus(v as POStatus)}
                ariaLabel="Status"
                options={[
                  { value: "draft", label: "Draft" },
                  { value: "ordered", label: "Ordered" },
                  { value: "cancelled", label: "Cancelled" },
                ]}
                className="input select-glass mt-1"
                fullWidth
              />
            </div>
            <div>
              <label htmlFor="po-expected" className="label text-[9px] md:text-xs">
                Expected delivery
              </label>
              <GlassDatePicker
                id="po-expected"
                value={expected}
                onChange={setExpected}
                ariaLabel="Expected delivery"
                className="input mt-1"
                placeholder="Not set"
                allowClear
                fullWidth
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="text-[9px] md:text-[11px] uppercase tracking-wide md:tracking-widest text-ink-mute">
                Materials
                {lines.length > 0 && (
                  <span className="num normal-case tracking-normal"> · {lines.length} line{lines.length === 1 ? "" : "s"}</span>
                )}
              </div>
              <button
                type="button"
                onClick={addLine}
                disabled={allMaterials.length === 0}
                className="btn btn-outline btn-sm shrink-0"
              >
                <Plus className="w-3.5 h-3.5 md:w-4 md:h-4" /> Add line
              </button>
            </div>

            <div className="mt-1.5 md:mt-3 space-y-1 md:space-y-2">
              {lines.length === 0 ? (
                <div className="p-3 md:p-4 border border-dashed rounded-md text-[11px] md:text-sm text-ink-mute text-center">
                  Add materials to this order.
                </div>
              ) : (
                lines.map((l, idx) => {
                  const isActive = activeLine === l;
                  const complete =
                    !!l.materialId && l.qty > 0 && !!l.unit && l.unitCost > 0;
                  const lineTotal = l.qty * l.unitCost;
                  // A blank row must not silently inherit the catalog's first
                  // item, so every picker starts on an explicit empty choice.
                  // The choices are the selected supplier's items; a line
                  // already carrying another item keeps that item visible so
                  // its quantity/cost remain editable and auditable.
                  const currentMaterial = l.materialId
                    ? allMaterials.find((m) => m.id === l.materialId)
                    : undefined;
                  const choiceMaterials =
                    currentMaterial &&
                    !materials.some((m) => m.id === currentMaterial.id)
                      ? [currentMaterial, ...materials]
                      : materials;
                  const materialChoices = [
                    {
                      value: "",
                      label: !allMaterials.length
                        ? "No items"
                        : vendor.trim() && !materials.length
                        ? "No items for supplier"
                        : "Select material…",
                    },
                    ...(!currentMaterial && l.materialId
                      ? [{ value: l.materialId, label: l.name || l.materialId }]
                      : []),
                    ...choiceMaterials.map((m) => ({ value: m.id, label: m.name })),
                  ];
                  const unitChoices = [
                    { value: "", label: "Unit" },
                    ...(l.materialId
                      ? unitOptions(l.materialId).map((u) => ({ value: u, label: u }))
                      : []),
                  ];
                  const lineName = l.name || "new line";
                  return (
                    <div
                      key={idx}
                      data-po-active={isActive ? "true" : undefined}
                      className={cn(
                        "p-1.5 md:p-2 border rounded-md bg-card transition-colors",
                        isActive && "border-brand/50 ring-2 ring-brand/40 bg-brand/[0.04]"
                      )}
                    >
                      {/* Mobile: two pinned lines — material+remove, then qty · unit · cost · line total */}
                      <div className="md:hidden space-y-1">
                        <div className="flex items-center gap-1">
                          <GlassSelect
                            value={l.materialId}
                            onChange={(v) => selectMat(idx, v)}
                            ariaLabel="Material"
                            options={materialChoices}
                            className="input select-glass input-sm flex-1 min-w-0"
                          />
                          <button
                            type="button"
                            onClick={() => removeLine(idx)}
                            className="btn btn-ghost btn-sm w-7 shrink-0 px-0 text-danger"
                            aria-label={`Remove ${lineName}`}
                            title="Remove line"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <div className="flex items-center gap-1 px-0.5 text-[7px] uppercase tracking-wide text-ink-mute leading-none">
                          <span className="w-14 shrink-0 text-right">Qty</span>
                          <span className="w-[52px] shrink-0 text-center">Unit</span>
                          <span className="flex-1 text-right">Cost</span>
                          <span className="w-16 shrink-0 text-right">Line</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={l.qty > 0 ? l.qty : ""}
                            onChange={(e) => updateLine(idx, { qty: Number(e.target.value) })}
                            className="input input-sm num w-14 shrink-0 text-right"
                            aria-label={`Quantity for ${lineName}`}
                          />
                          <GlassSelect
                            value={l.unit ?? ""}
                            onChange={(v) => changeLineUnit(idx, v)}
                            ariaLabel={`Order unit for ${lineName} (cost applies per this unit)`}
                            options={unitChoices}
                            className="input select-glass input-sm w-[52px] shrink-0 px-1 text-[11px]"
                          />
                          <AmountInput
                            ariaLabel={`Unit cost for ${lineName} (per ${l.unit || "unit"})`}
                            className="input input-sm num flex-1 min-w-0 text-right"
                            onChange={(v) => updateLine(idx, { unitCost: v })}
                            placeholder="0.00"
                            step="0.001"
                            value={l.unitCost > 0 ? l.unitCost : ""}
                          />
                          <span
                            className="num w-16 shrink-0 truncate text-right text-[11px] font-semibold"
                            title={complete ? formatCurrency(lineTotal, settings?.currency) : "Fill every field"}
                          >
                            {complete ? (
                              <MoneyText value={formatCurrency(lineTotal, settings?.currency)} />
                            ) : (
                              <span className="text-ink-mute">—</span>
                            )}
                          </span>
                        </div>
                      </div>

                      {/* Desktop: one ledger row per order line */}
                      <div className="hidden md:grid grid-cols-12 gap-2 items-center">
                        <GlassSelect
                          value={l.materialId}
                          onChange={(v) => selectMat(idx, v)}
                          ariaLabel="Material"
                          options={materialChoices}
                          className="input select-glass col-span-3"
                        />
                        <div className="col-span-2 flex items-center gap-1">
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={l.qty > 0 ? l.qty : ""}
                            onChange={(e) => updateLine(idx, { qty: Number(e.target.value) })}
                            className="input num text-right"
                            aria-label={`Quantity for ${lineName}`}
                          />
                        </div>
                        <GlassSelect
                          value={l.unit ?? ""}
                          onChange={(v) => changeLineUnit(idx, v)}
                          ariaLabel={`Order unit for ${lineName} (cost applies per this unit)`}
                          options={unitChoices}
                          className="input select-glass col-span-2 text-xs"
                        />
                        <AmountInput
                          ariaLabel={`Unit cost for ${lineName} (per ${l.unit || "unit"})`}
                          className="input col-span-2 num text-right"
                          onChange={(v) => updateLine(idx, { unitCost: v })}
                          placeholder="0.00"
                          step="0.001"
                          value={l.unitCost > 0 ? l.unitCost : ""}
                        />
                        <div
                          className="col-span-2 text-right num text-sm font-semibold truncate"
                          title={complete ? formatCurrency(lineTotal, settings?.currency) : "Fill every field"}
                        >
                          {complete ? (
                            <MoneyText value={formatCurrency(lineTotal, settings?.currency)} />
                          ) : (
                            <span className="text-ink-mute">—</span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeLine(idx)}
                          className="col-span-1 btn btn-ghost text-danger h-8 w-8 p-0 justify-self-end"
                          aria-label={`Remove ${lineName}`}
                          title="Remove line"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="grid gap-2 md:grid-cols-3">
            <label htmlFor="po-payment-status" className="label text-[9px] md:text-xs">
              Payment status
              <select
                id="po-payment-status"
                value={
                  amountPaid >= total && total > 0
                    ? "paid"
                    : amountPaid > 0
                    ? "partial"
                    : "unpaid"
                }
                onChange={(e) => {
                  // The status is a shortcut for the amount, never a separate
                  // fact: two fields that disagree would save the wrong one.
                  const next = e.target.value;
                  if (next === "paid") setAmountPaid(total);
                  else if (next === "unpaid") setAmountPaid(0);
                }}
                className="input mt-1 h-10 text-[13px] md:text-sm"
              >
                <option value="unpaid">Unpaid</option>
                <option
                  value="partial"
                  disabled={!(amountPaid > 0 && amountPaid < total)}
                >
                  Partial
                </option>
                <option value="paid">Paid</option>
              </select>
            </label>
            <label htmlFor="po-payment-method" className="label text-[9px] md:text-xs">
              Payment method
              <select
                id="po-payment-method"
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value)}
                className="input mt-1 h-10 text-[13px] md:text-sm"
              >
                <option value="">Not recorded</option>
                <option value="cash">Cash</option>
                <option value="card">Card</option>
                <option value="transfer">Bank transfer</option>
                <option value="credit">Credit</option>
              </select>
            </label>
            <label htmlFor="po-amount-paid" className="label text-[9px] md:text-xs">
              Amount paid
              <AmountInput
                id="po-amount-paid"
                value={amountPaid}
                onChange={setAmountPaid}
                min={0}
                max={total}
                className="input mt-1 h-10 text-[13px] md:text-sm"
                ariaLabel="Purchase amount paid"
              />
            </label>
          </div>

          <div>
            <label htmlFor="po-notes" className="label text-[9px] md:text-xs">Notes</label>
            <textarea
              id="po-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="input mt-1 h-14 md:h-20 text-[13px] md:text-sm"
              placeholder="Delivery instructions..."
            />
          </div>

          <div className="paper-card p-2 md:p-4 space-y-0.5 md:space-y-1">
            <div className="flex justify-between text-[11px] md:text-sm">
              <span>Subtotal</span>
              <span className="num"><MoneyText value={formatCurrency(subtotal, settings?.currency)} /></span>
            </div>
            <div className="flex justify-between text-[11px] md:text-sm text-ink-mute">
              <span>Tax ({settings?.taxRate}%)</span>
              <span className="num"><MoneyText value={formatCurrency(tax, settings?.currency)} /></span>
            </div>
            <div className="dashed-divider my-1 md:my-0" />
            <div className="flex justify-between items-baseline">
              <span className="font-display text-sm md:text-lg font-semibold">Total</span>
              <span className="num text-base md:text-xl font-bold">
                <MoneyText value={formatCurrency(total, settings?.currency)} />
              </span>
            </div>
          </div>
        </form>

        {/* Pinned footer — actions stay reachable while the form scrolls */}
        <div className="shrink-0 flex items-center justify-end gap-1.5 md:gap-2 px-2.5 md:px-5 py-2 md:py-3 border-t">
          <button type="button" onClick={onClose} className="btn btn-outline">
            Cancel
          </button>
          <button type="submit" form="po-form" disabled={upsert.isPending} className="btn btn-primary">
            {upsert.isPending ? "Saving..." : po ? "Save PO" : "Create PO"}
          </button>
        </div>
      </div>
    </div>
  );
}
