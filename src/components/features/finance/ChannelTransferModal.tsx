import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, X } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/useAuth";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { useShopSettings } from "@/hooks/useShopSettings";
import {
  newPaymentOperationId,
  usePaymentChannelBalances,
  useTransferChannelFunds,
} from "@/hooks/useSupplierPayments";
import {
  paymentChannelLabel,
  sortPaymentChannels,
  validateChannelTransfer,
} from "@/lib/paymentChannels";
import { useDialogA11y } from "@/lib/useDialogA11y";
import { formatCurrency, toErrorMessage } from "@/lib/utils";
import AmountInput from "@/components/ui/AmountInput";
import GlassSelect from "@/components/ui/GlassSelect";
import type { PaymentChannelBalance } from "@/types";

/**
 * Move money between payment channels. The amount is the gross sum
 * leaving the source channel; optional transaction charges are deducted
 * from what the destination receives. The server locks both channels,
 * judges the source balance and posts paired signed entries - this form
 * only mirrors those rules for immediate feedback.
 */
export default function ChannelTransferModal({
  onClose,
}: {
  onClose: () => void;
}) {
  const panelRef = useDialogA11y<HTMLDivElement>(onClose);
  const { can } = useAuth();
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  const { data: settings } = useShopSettings();
  const currency = settings?.currency || "USD";
  const { data: balances = [], isLoading } = usePaymentChannelBalances();
  const transfer = useTransferChannelFunds();
  const canSeeBalances = can("finance.channels.view") || can("settings.manage");

  const channels = useMemo(
    () =>
      sortPaymentChannels(
        (balances as PaymentChannelBalance[]).filter((c) => c.active),
      ),
    [balances],
  );
  const byId = useMemo(
    () => new Map(channels.map((c) => [c.id, c] as const)),
    [channels],
  );

  const [fromId, setFromId] = useState("");
  const [toId, setToId] = useState("");
  const [amount, setAmount] = useState(0);
  const [fee, setFee] = useState(0);
  const [reference, setReference] = useState("");
  const [error, setError] = useState("");
  // One operation id per dialog session: retries resubmit the same id
  // and the server returns the committed transfer instead of repeating it.
  const operationIdRef = useRef(newPaymentOperationId("channel-transfer"));

  useEffect(() => {
    if (channels.length < 2) return;
    if (!fromId || !byId.has(fromId)) {
      const preferred =
        channels.find((c) => c.kind === "cash") || channels[0];
      setFromId(preferred.id);
    }
    if (!toId || !byId.has(toId)) {
      const preferred =
        channels.find((c) => c.kind === "bank" && c.id !== fromId) ||
        channels.find((c) => c.id !== fromId);
      if (preferred) setToId(preferred.id);
    }
    // fromId/toId are read once the list lands; user picks win afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channels]);

  const fromChannel = byId.get(fromId);
  const toChannel = byId.get(toId);
  const validation = validateChannelTransfer({
    fromId,
    toId,
    amount,
    fee,
    fromBalance: fromChannel?.balance ?? null,
  });
  const received = Math.max(0, (Number(amount) || 0) - (Number(fee) || 0));

  const swap = () => {
    setFromId(toId);
    setToId(fromId);
    setError("");
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validation.ok) {
      setError(validation.error);
      return;
    }
    if (!businessId) {
      setError("Choose a business before transferring funds.");
      return;
    }
    setError("");
    try {
      const result = await transfer.mutateAsync({
        businessId,
        fromChannelId: fromId,
        toChannelId: toId,
        amount,
        fee,
        reference: reference.trim() || null,
        operationId: operationIdRef.current,
      });
      toast.success(
        result?.duplicate
          ? "This transfer was already posted."
          : `Transferred ${formatCurrency(amount, currency)} from ${paymentChannelLabel(fromChannel || { name: "source" })} to ${paymentChannelLabel(toChannel || { name: "destination" })}${fee > 0 ? ` (charges ${formatCurrency(fee, currency)})` : ""}`,
      );
      onClose();
    } catch (err) {
      setError(toErrorMessage(err, "Transfer could not be completed."));
    }
  };

  const optionsFor = (excludeId: string) =>
    channels
      .filter((c) => c.id !== excludeId)
      .map((c) => ({ value: c.id, label: paymentChannelLabel(c) }));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/50 p-4 animate-fade-in">
      <div
        ref={panelRef}
        className="paper-card w-full max-w-md overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-label="Transfer funds between payment channels"
      >
        <div className="flex items-center justify-between border-b p-4">
          <div>
            <div className="text-[11px] uppercase tracking-widest text-ink-mute">
              Payment channels
            </div>
            <h2 className="font-display text-lg font-bold">Transfer funds</h2>
          </div>
          <button
            type="button"
            aria-label="Close"
            title="Close"
            onClick={onClose}
            className="btn btn-ghost h-9 w-9 p-0 tap-target"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={submit} className="space-y-3 p-4">
          {isLoading ? (
            <div className="rounded border border-line bg-paper/60 p-3 text-xs text-ink-mute">
              Loading payment channels…
            </div>
          ) : channels.length < 2 ? (
            <div className="rounded border border-danger/30 bg-danger/5 p-3 text-xs text-danger">
              At least two active payment channels are needed to transfer
              funds.
            </div>
          ) : (
            <>
              <div>
                <label htmlFor="ct-from" className="label">
                  From channel
                </label>
                <GlassSelect
                  id="ct-from"
                  value={fromId}
                  onChange={(v) => {
                    setFromId(v);
                    setError("");
                    if (v === toId) {
                      const next = channels.find((c) => c.id !== v);
                      if (next) setToId(next.id);
                    }
                  }}
                  ariaLabel="From channel"
                  options={optionsFor("")}
                  className="input select-glass mt-1"
                  fullWidth
                />
                {canSeeBalances && fromChannel?.balance != null && (
                  <div className="mt-1 text-[11px] text-ink-mute">
                    Available {formatCurrency(fromChannel.balance, currency)}
                  </div>
                )}
              </div>

              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={swap}
                  aria-label="Swap channels"
                  title="Swap channels"
                  className="tap-target grid h-9 w-9 place-items-center rounded-full border border-line text-ink-soft transition hover:border-brand hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <ArrowLeftRight className="h-4 w-4 rotate-90 md:rotate-0" />
                </button>
              </div>

              <div>
                <label htmlFor="ct-to" className="label">
                  To channel
                </label>
                <GlassSelect
                  id="ct-to"
                  value={toId}
                  onChange={(v) => {
                    setToId(v);
                    setError("");
                    if (v === fromId) {
                      const next = channels.find((c) => c.id !== v);
                      if (next) setFromId(next.id);
                    }
                  }}
                  ariaLabel="To channel"
                  options={optionsFor("")}
                  className="input select-glass mt-1"
                  fullWidth
                />
                {canSeeBalances && toChannel?.balance != null && (
                  <div className="mt-1 text-[11px] text-ink-mute">
                    Available {formatCurrency(toChannel.balance, currency)}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="ct-amount" className="label">
                    Amount *
                  </label>
                  <AmountInput
                    id="ct-amount"
                    required
                    min={0}
                    step="0.01"
                    value={amount || ""}
                    onChange={(v) => {
                      setAmount(v || 0);
                      setError("");
                    }}
                    className="input mt-1 num text-right"
                    placeholder="0"
                    ariaLabel="Transfer amount"
                  />
                </div>
                <div>
                  <label htmlFor="ct-fee" className="label">
                    Charges
                  </label>
                  <AmountInput
                    id="ct-fee"
                    min={0}
                    step="0.01"
                    value={fee || ""}
                    onChange={(v) => {
                      setFee(v || 0);
                      setError("");
                    }}
                    className="input mt-1 num text-right"
                    placeholder="0 (optional)"
                    ariaLabel="Transaction charges"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="ct-reference" className="label">
                  Reference
                </label>
                <input
                  id="ct-reference"
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                  className="input mt-1"
                  placeholder="Optional note"
                />
              </div>

              <div className="flex items-center justify-between rounded border border-line bg-paper/60 px-3 py-2 text-xs">
                <span className="text-ink-mute">Destination receives</span>
                <span className="num font-semibold">
                  {formatCurrency(received, currency)}
                </span>
              </div>

              {error && (
                <div className="rounded border border-danger/30 bg-danger/5 p-2.5 text-xs font-semibold text-danger">
                  {error}
                </div>
              )}

              <div className="flex gap-2 border-t pt-3">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={transfer.isPending}
                  className="btn btn-outline flex-1"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={transfer.isPending}
                  className="btn btn-primary flex-1"
                >
                  {transfer.isPending ? "Transferring…" : "Transfer funds"}
                </button>
              </div>
            </>
          )}
        </form>
      </div>
    </div>
  );
}
