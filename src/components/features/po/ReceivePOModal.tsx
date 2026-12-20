import { useEffect, useId, useMemo, useState } from "react";
import { X, PackageCheck, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { useReceivePO } from "@/hooks/usePurchaseOrders";
import { useAuth } from "@/hooks/useAuth";
import { useShopSettings } from "@/hooks/useShopSettings";
import { useItems } from "@/hooks/useItems";
import { useUnitConversions } from "@/hooks/useUnitConversions";
import { useUoms } from "@/hooks/useUoms";
import { useSuppliers } from "@/hooks/useSuppliers";
import { usePaymentChannelBalances, newPaymentOperationId } from "@/hooks/useSupplierPayments";
import { formatCurrency, formatQuantity } from "@/lib/utils";
import GlassSelect from "@/components/ui/GlassSelect";
import AmountInput from "@/components/ui/AmountInput";
import { convertQuantity, relatedUoms, validateTransactionQty } from "@/lib/uom";
import type { POLine, PurchaseOrder } from "@/types";
import { toErrorMessage } from "@/lib/utils";
import { useDialogA11y } from "@/lib/useDialogA11y";
import { allocateAcrossChannels, validateSettlement } from "@/lib/paymentAllocation";
import { mobileMoneyLabel, mobileMoneyOrder } from "@/lib/paymentChannels";

type Props = {
  po: PurchaseOrder;
  onClose: () => void;
};

/**
 * Recipient-facing modal for confirming a PO is received.
 *
 * For every ordered line the recipient enters the ACTUAL quantity that
 * arrived. That received qty (never the original ordered qty) is what
 * gets added to on-hand stock. Both values are persisted on the PO for
 * audit/reference.
 */
export default function ReceivePOModal({ po, onClose }: Props) {
  const { can } = useAuth();
  // Balances are visible only to cleared users. Everyone else can still
  // receive: they enter amounts blind and the settlement RPC judges the real
  // balance inside its transaction.
  const canSeeBalances = can("finance.channels.view") || can("settings.manage");
  // Receiving stock (po.receive) and paying for it (po.settle) are separate
  // rights; the finance settlement umbrellas stay accepted.
  const canSettle =
    can("po.settle") || can("finance.supplierPay") || can("finance.settle");
  const { data: settings } = useShopSettings();
  const { data: items = [] } = useItems();
  const titleId = useId();
  const panelRef = useDialogA11y<HTMLDivElement>(onClose);
  const { data: conversions = [] } = useUnitConversions();
  const { data: uoms = [] } = useUoms();
  const { data: suppliers = [] } = useSuppliers();
  const {
    data: channels = [],
    isLoading: channelsLoading,
    refetch: refetchChannels,
  } = usePaymentChannelBalances(po.businessId || undefined);
  const receive = useReceivePO();
  const itemsById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

  // Seed each line with the quantity REMAINING to receive, typed in the
  // receiving unit. Partially received lines keep their earlier receipts:
  // the field shows what is still outstanding, and submit adds to the
  // cumulative totals instead of overwriting them.
  const [lines, setLines] = useState<POLine[]>(
    po.lines.map((l) => {
      const it = l.materialId ? itemsById.get(l.materialId) : undefined;
      const already = Number(l.receivedEnteredQty ?? 0);
      const remaining = Math.max(0, Number(l.qty || 0) - already);
      const seeded: POLine = {
        ...l,
        receivedQty: remaining,
        unit: l.unit || l.receivedUnit || it?.purchaseUnit || it?.baseUnit || "pc",
      };
      return seeded;
    })
  );
  const [channelAmounts, setChannelAmounts] = useState<Record<string, number>>(
    {},
  );
  const [dueDate, setDueDate] = useState("");

  // Balances move between sessions (sales, expenses, banking), so always read
  // them fresh when this receipt is opened instead of trusting a cached list.
  useEffect(() => {
    void refetchChannels();
  }, [refetchChannels]);

  const supplier = suppliers.find(
    (candidate) =>
      candidate.name.trim().toLowerCase() === po.vendor.trim().toLowerCase(),
  );
  const receiptSubtotal = lines.reduce(
    (sum, line) =>
      sum + Number(line.receivedQty || 0) * Number(line.unitCost || 0),
    0,
  );
  const receiptValue =
    receiptSubtotal +
    (po.subtotal > 0 ? (Number(po.tax || 0) * receiptSubtotal) / po.subtotal : 0);
  const orderedChannels = useMemo(() => {
    const priority: Record<string, number> = {
      cash: 0,
      bank: 1,
      mobile_money: 2,
      other: 3,
    };
    return channels
      .filter((channel) => channel.active)
      .slice()
      .sort(
        (a, b) =>
          (priority[a.kind] ?? 3) - (priority[b.kind] ?? 3) ||
          (a.kind === "mobile_money" && b.kind === "mobile_money"
            ? mobileMoneyOrder(a.code) - mobileMoneyOrder(b.code)
            : 0) ||
          a.name.localeCompare(b.name),
      );
  }, [channels]);
  const activeAllocations = orderedChannels.map((channel) => ({
    id: channel.id,
    label:
      channel.kind === "mobile_money"
        ? mobileMoneyLabel(channel)
        : channel.name,
    // Without po.settle nothing can be allocated: the receipt is recorded
    // and the whole value stays as supplier credit.
    amount: canSettle ? channelAmounts[channel.id] ?? 0 : 0,
    available: canSeeBalances ? channel.balance : null,
  }));
  const settlementCheck = validateSettlement(receiptValue, activeAllocations);
  const allocatedTotal = settlementCheck.allocatedTotal;
  const creditAmount = settlementCheck.creditAmount;

  const splitAcrossChannels = () => {
    const split = allocateAcrossChannels(receiptValue, activeAllocations);
    setChannelAmounts(split.allocations);
  };

  const setReceived = (idx: number, value: number) =>
    setLines((rows) =>
      rows.map((r, i) =>
        i === idx ? { ...r, receivedQty: Math.max(0, Number(value) || 0) } : r
      )
    );

  const setUnit = (idx: number, unit: string) =>
    setLines((rows) => rows.map((r, i) => (i === idx ? { ...r, unit } : r)));

  const unitOptionsFor = (l: POLine): string[] => {
    const it = l.materialId ? itemsById.get(l.materialId) : undefined;
    const ordered = l.unit || it?.purchaseUnit || it?.baseUnit || "pc";
    const base = it?.baseUnit || l.unit || "pc";
    const related = new Set([...relatedUoms(ordered, conversions, [], uoms), base]);
    return Array.from(related).sort((a, b) => a.localeCompare(b));
  };

  const hasDiscrepancy = lines.some(
    (l) => Number(l.receivedEnteredQty ?? 0) + Number(l.receivedQty || 0) < Number(l.qty || 0)
  );
  const zeroReceipts = lines.every((l) => Number(l.receivedQty || 0) === 0);

  const confirm = async () => {
    if (zeroReceipts) {
      return toast.error(
        "Enter received quantity for at least one line before confirming receipt."
      );
    }
    // Central UOM gate: validate in receiving units, persist CUMULATIVE base
    // totals so a second delivery only posts the new delta.
    const converted: POLine[] = [];
    for (const [idx, l] of lines.entries()) {
      const it = l.materialId ? itemsById.get(l.materialId) : undefined;
      const recvUnit = l.unit || it?.purchaseUnit || it?.baseUnit || "pc";
      const baseUnit = it?.baseUnit || recvUnit;
      const enteredNow = Number(l.receivedQty || 0);
      const alreadyEntered = Number(l.receivedEnteredQty ?? 0);
      if (enteredNow > 0) {
        const check = validateTransactionQty(enteredNow, recvUnit, uoms, {
          itemAllowDecimalQty: it?.allowDecimalQty,
          label: `${l.name} received qty`,
        });
        if (!check.ok) return toast.error(check.reason);
      }
      const baseConverted = convertQuantity(enteredNow, recvUnit, baseUnit, conversions);
      if (!baseConverted && recvUnit !== baseUnit) {
        return toast.error(`${l.name}: no conversion from ${recvUnit} to ${baseUnit}.`);
      }
      const baseNow = baseConverted?.value ?? enteredNow;
      const cumulativeBase = Number(l.receivedBaseQty ?? 0) + baseNow;
      // The ORDER unit is the one stored on the PO, not the editable
      // receiving unit (the dropdown above overwrites `l.unit`).
      const original = po.lines[idx];
      const orderUnit = original?.unit || l.unit || recvUnit;
      const orderedQty = Number(original?.qty ?? l.qty ?? 0);
      const orderedConverted = convertQuantity(orderedQty, orderUnit, baseUnit, conversions);
      if (!orderedConverted && orderUnit !== baseUnit) {
        return toast.error(`${l.name}: no conversion from ${orderUnit} to ${baseUnit}.`);
      }
      const orderedBase = orderedConverted?.value ?? orderedQty;
      // You cannot receive more than was ordered: the cumulative received
      // base quantity is capped by the ordered base quantity. Without this
      // the excess posts into stock and the PO closes overstated.
      if (cumulativeBase > orderedBase + 1e-9) {
        return toast.error(
          `${l.name}: received quantity exceeds the ordered balance.`,
        );
      }
      // Movement-level unit cost (§10-13): total paid this delivery ÷ the base
      // quantity it bought. Stored verbatim so history never changes meaning.
      const lineTotal = enteredNow * Number(l.unitCost || 0);
      converted.push({
        ...l,
        unit: recvUnit,
        receivedEnteredQty: alreadyEntered + enteredNow,
        receivedUnit: recvUnit,
        receivedBaseQty: cumulativeBase,
        receivedQty: cumulativeBase,
        orderedBaseQty: orderedBase,
        derivedUnitCost: baseNow > 0 ? lineTotal / baseNow : null,
      });
    }
    try {
      if (!settlementCheck.ok) return toast.error(settlementCheck.error);
      if (creditAmount > 0 && !supplier?.id) {
        return toast.error(
          `Select or create supplier "${po.vendor}" before recording supplier credit.`,
        );
      }
      const allocations = orderedChannels
        .map((channel) => ({
          channel_id: channel.id,
          amount: Number(channelAmounts[channel.id] ?? 0),
        }))
        .filter(({ amount }) => amount > 0);
      await receive.mutateAsync({
        id: po.id,
        lines: converted,
        settlement: {
          supplier_id: supplier?.id ?? null,
          supplier_name: po.vendor,
          payable: receiptValue,
          due_date: dueDate || null,
          allocations,
          operation_id: newPaymentOperationId(`po-receive:${po.id}`),
          notes:
            creditAmount > 0
              ? `Supplier credit: ${formatCurrency(creditAmount, settings?.currency)}`
              : null,
        },
      });
      const fully = converted.every(
        (l) => Number(l.receivedBaseQty ?? 0) >= Number(l.orderedBaseQty ?? 0)
      );
      toast.success(
        fully
          ? `PO ${po.number} fully received. Stock updated.`
          : `Partial receipt recorded for ${po.number}. Receive the balance later.`
      );
      onClose();
    } catch (err) {
      toast.error(toErrorMessage(err, "Receive failed"));
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-ink/40 flex items-center justify-center p-4 animate-fade-in">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="paper-card w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden"
      >
        <div className="p-5 border-b flex items-center justify-between">
          <div className="min-w-0">
            <div className="text-[11px] uppercase tracking-widest text-ink-mute">
              Receive delivery
            </div>
            <h2 id={titleId} className="font-display text-xl font-bold truncate">
              {po.number} · {po.vendor}
            </h2>
          </div>
          <button onClick={onClose} className="btn btn-ghost h-9 w-9 p-0" aria-label="Close receive delivery" title="Close">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-3 overflow-auto scroll-lined">
          <p className="text-xs text-ink-mute">
            Enter the quantity arriving in this delivery, in its receiving
            unit. Quantities convert into base units automatically. Leaving a
            line below its remaining quantity records a partial receipt — the
            balance can be received later.
          </p>

          <div className="border rounded-md overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-paper/60">
                <tr className="text-left text-[10px] uppercase tracking-widest text-ink-mute">
                  <th className="p-2 pl-3">Material</th>
                  <th className="p-2 text-right w-20">Ordered</th>
                  <th className="p-2 text-right w-28">Receive now</th>
                  <th className="p-2 text-right w-24">Unit cost</th>
                  <th className="p-2 text-right w-16">Δ</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, idx) => {
                  const ordered = Number(l.qty || 0);
                  const already = Number(l.receivedEnteredQty ?? 0);
                  const remaining = Math.max(0, ordered - already);
                  const received = Number(l.receivedQty || 0);
                  const diff = received - remaining;
                  return (
                    <tr key={idx} className="border-t">
                      <td className="p-2 pl-3">
                        <div className="font-semibold truncate">{l.name}</div>
                        {l.unit && (
                          <div className="text-[10px] text-ink-mute uppercase tracking-widest">
                            {l.unit}
                          </div>
                        )}
                      </td>
                      <td className="p-2 text-right num text-ink-mute">
                        {formatQuantity(ordered)}
                        {already > 0 && (
                          <div className="text-[9px] text-success font-semibold">
                            {formatQuantity(already)} received
                          </div>
                        )}
                        {already > 0 && (
                          <div className="text-[9px] text-ink-mute">
                            {formatQuantity(remaining)} left
                          </div>
                        )}
                      </td>
                      <td className="p-2 text-right">
                        <input
                          type="number"
                          min={0}
                          step="0.001"
                          value={received}
                          onChange={(e) => setReceived(idx, Number(e.target.value))}
                          className="input h-8 num text-right w-24 ml-auto"
                        />
                        <GlassSelect
                          value={l.unit || ""}
                          onChange={(v) => setUnit(idx, v)}
                          ariaLabel="Receiving unit"
                          options={unitOptionsFor(l).map((u) => ({ value: u, label: u }))}
                          className="input select-glass h-7 text-[11px] w-24 ml-auto mt-1"
                        />
                      </td>
                      <td className="p-2 text-right num text-ink-mute">
                        {formatCurrency(l.unitCost, settings?.currency)}
                      </td>
                      <td
                        className={
                          "p-2 text-right num text-[11px] " +
                          (diff === 0
                            ? "text-ink-mute"
                            : diff > 0
                            ? "text-success"
                            : "text-danger")
                        }
                      >
                        {diff > 0 ? "+" : ""}
                        {diff}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {hasDiscrepancy && (
            <div className="flex items-start gap-2 p-3 rounded-md border border-warning/30 bg-warning/5 text-xs">
              <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
              <div>
                One or more received quantities differ from the ordered
                quantities. Only the received figures shown above will be added
                to stock. This discrepancy is stored on the PO for reference.
              </div>
            </div>
          )}

          <div className="paper-card space-y-2 border border-brand/30 bg-brand/5 p-3 md:p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">
                  Settlement
                </div>
                <div className="truncate text-sm font-bold">
                  Receipt value {formatCurrency(receiptValue, settings?.currency)}
                </div>
              </div>
              {canSeeBalances && (
                <button
                  type="button"
                  onClick={splitAcrossChannels}
                  disabled={channelsLoading || receiptValue <= 0 || orderedChannels.length === 0}
                  className="btn btn-outline btn-sm shrink-0"
                  title="Fill the channel amounts from their available balances, in Cash, Bank, Mobile Money order"
                >
                  Split across channels
                </button>
              )}
            </div>

            {channelsLoading ? (
              <div className="rounded border border-line bg-paper/60 p-2 text-xs text-ink-mute">
                {canSeeBalances
                  ? "Loading channel balances…"
                  : "Loading payment channels…"}
              </div>
            ) : orderedChannels.length === 0 ? (
              <div className="rounded border border-danger/30 bg-danger/5 p-2 text-xs text-danger">
                No active payment channels are available. Apply the supplier
                settlement migration or reactivate a channel before receiving.
              </div>
            ) : !canSettle ? (
              <div className="rounded border border-line bg-paper/60 p-2 text-xs text-ink-soft">
                You can record this receipt, but paying it needs the
                <strong> po.settle </strong>
                permission. The full value will be kept as supplier credit.
              </div>
            ) : (
              <div className="space-y-2">
                {orderedChannels.map((channel) => (
                  <div
                    key={channel.id}
                    className="grid grid-cols-[minmax(0,1fr)_140px] items-center gap-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold">
                        {channel.kind === "mobile_money"
                          ? mobileMoneyLabel(channel)
                          : channel.name}
                      </div>
                      {canSeeBalances && channel.balance != null && (
                        <div className="text-[10px] text-ink-mute">
                          Available{" "}
                          {formatCurrency(channel.balance, settings?.currency)}
                          {(channelAmounts[channel.id] ?? 0) >
                            channel.balance + 0.01 && (
                            <span className="block font-semibold text-danger">
                              Entered{" "}
                              {formatCurrency(
                                channelAmounts[channel.id] ?? 0,
                                settings?.currency,
                              )}{" "}
                              exceeds available by{" "}
                              {formatCurrency(
                                (channelAmounts[channel.id] ?? 0) -
                                  Math.max(0, channel.balance),
                                settings?.currency,
                              )}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    <AmountInput
                      value={channelAmounts[channel.id] ?? 0}
                      onChange={(value) =>
                        setChannelAmounts((current) => ({
                          ...current,
                          [channel.id]: value,
                        }))
                      }
                      min={0}
                      ariaLabel={`${channel.name} payment allocation`}
                      className="input h-10 text-right"
                    />
                  </div>
                ))}
              </div>
            )}

            {receiptValue > 0 && !settlementCheck.ok && (
              <div className="rounded border border-danger/30 bg-danger/5 p-2 text-xs font-semibold text-danger">
                {settlementCheck.error}
              </div>
            )}

            <div className="num flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-brand/20 pt-2 text-xs text-ink-soft">
              <span>
                Paid now{" "}
                <strong className="text-ink">
                  {formatCurrency(allocatedTotal, settings?.currency)}
                </strong>
              </span>
              {creditAmount > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    Supplier credit{" "}
                    <strong className="text-ink">
                      {formatCurrency(creditAmount, settings?.currency)}
                    </strong>
                    {!supplier?.id && (
                      <span className="text-danger">
                        {" "}
                        — no supplier account matches {po.vendor}
                      </span>
                    )}
                  </span>
                  <label className="ml-auto flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
                    Due date
                    <input
                      type="date"
                      value={dueDate}
                      onChange={(event) => setDueDate(event.target.value)}
                      className="input h-8 w-[138px] text-xs"
                      aria-label="Supplier credit due date"
                    />
                  </label>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="p-4 border-t bg-card flex justify-end gap-2">
          <button onClick={onClose} className="btn btn-outline">
            Cancel
          </button>
          <button
            onClick={confirm}
            disabled={
              receive.isPending ||
              channelsLoading ||
              zeroReceipts ||
              !settlementCheck.ok ||
              (creditAmount > 0 && !supplier?.id)
            }
            className="btn btn-primary"
          >
            <PackageCheck className="w-4 h-4" />
            {receive.isPending ? "Receiving..." : "Confirm receipt & update stock"}
          </button>
        </div>
      </div>
    </div>
  );
}
