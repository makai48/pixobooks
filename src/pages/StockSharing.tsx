import { useMemo, useState } from "react";
import {
  ArrowRightLeft,
  Check,
  Clock3,
  History,
  Link2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/useAuth";
import { useItems } from "@/hooks/useItems";
import {
  useDeleteStockSharingMapping,
  useSetStockSharingEnabled,
  useStockSharingConfig,
  useStockSharingMappings,
  useStockSharingTransfers,
  useUpsertStockSharingMapping,
  stockSharingLabel,
  type StockSharingMappingInput,
} from "@/hooks/useStockSharing";
import { useShopSettings } from "@/hooks/useShopSettings";
import QueryErrorState from "@/components/common/QueryErrorState";
import {
  formatDateTime,
  formatMoney,
  formatQuantity,
  toErrorMessage,
} from "@/lib/utils";
import { tracksStock } from "@/lib/itemKind";
import type { Item, StockSharingDirection, StockSharingMapping } from "@/types";

type Draft = {
  id?: string;
  sourceItemId: string;
  destinationItemId: string;
  ratio: string;
  direction: StockSharingDirection;
  active: boolean;
};

const EMPTY_DRAFT: Draft = {
  sourceItemId: "",
  destinationItemId: "",
  ratio: "1",
  direction: "source_to_destination",
  active: true,
};

const directionLabel: Record<StockSharingDirection, string> = {
  source_to_destination: "Source → destination",
  destination_to_source: "Destination → source",
  bidirectional: "Both directions",
};

function itemLabel(item: Item | undefined): string {
  return item ? `${item.name} · ${item.baseUnit}` : "Unknown item";
}

function stockValue(item: Item | undefined): string {
  return item
    ? `${formatQuantity(item.stock)} ${item.baseUnit}`
    : "—";
}

export default function StockSharing() {
  const { can } = useAuth();
  // The sharing grant works on its own; the inventory/settings umbrellas
  // stay accepted for stored permission arrays.
  const canManage =
    can("stocksharing.manage") || can("inventory.edit") || can("settings.manage");
  const { data: settings } = useShopSettings();
  const {
    data: items = [],
    isError: itemsError,
    error: itemsQueryError,
    refetch: refetchItems,
  } = useItems();
  const {
    data: config,
    isLoading: configLoading,
    isError: configError,
    error: configQueryError,
    refetch: refetchConfig,
  } = useStockSharingConfig();
  const {
    data: mappings = [],
    isLoading: mappingsLoading,
    isError: mappingsError,
    error: mappingsQueryError,
    refetch: refetchMappings,
  } = useStockSharingMappings();
  const {
    data: transfers = [],
    isLoading: transfersLoading,
    isError: transfersError,
    error: transfersQueryError,
    refetch: refetchTransfers,
  } = useStockSharingTransfers();
  const saveEnabled = useSetStockSharingEnabled();
  const saveMapping = useUpsertStockSharingMapping();
  const deleteMapping = useDeleteStockSharingMapping();

  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [historyOpen, setHistoryOpen] = useState(false);

  const stockItems = useMemo(() => {
    // Deactivated items leave the picker, except ones an existing mapping
    // still references - that mapping must stay editable/deactivatable.
    const referenced = new Set(
      mappings.flatMap((m) => [m.sourceItemId, m.destinationItemId]),
    );
    return items.filter(
      (item) =>
        tracksStock(item) && (item.active !== false || referenced.has(item.id)),
    );
  }, [items, mappings]);
  const itemById = useMemo(
    () => new Map(items.map((item) => [item.id, item])),
    [items],
  );
  const editing = !!draft.id;

  const resetDraft = () => setDraft(EMPTY_DRAFT);

  const editMapping = (mapping: StockSharingMapping) => {
    setDraft({
      id: mapping.id,
      sourceItemId: mapping.sourceItemId,
      destinationItemId: mapping.destinationItemId,
      ratio: String(mapping.ratio),
      direction: mapping.direction,
      active: mapping.active,
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const submitMapping = async () => {
    const ratio = Number(draft.ratio);
    const input: StockSharingMappingInput = {
      id: draft.id,
      sourceItemId: draft.sourceItemId,
      destinationItemId: draft.destinationItemId,
      ratio,
      direction: draft.direction,
      active: draft.active,
    };
    try {
      await saveMapping.mutateAsync(input);
      toast.success(editing ? "Stock-sharing mapping updated" : "Stock-sharing mapping added");
      resetDraft();
    } catch (error) {
      toast.error(toErrorMessage(error, "Could not save the stock-sharing mapping"));
    }
  };

  const removeMapping = async (mapping: StockSharingMapping) => {
    if (
      !window.confirm(
        `Remove the mapping between ${itemLabel(itemById.get(mapping.sourceItemId))} and ${itemLabel(itemById.get(mapping.destinationItemId))}? Existing stock and transfer history will remain.`,
      )
    ) {
      return;
    }
    try {
      await deleteMapping.mutateAsync(mapping.id);
      if (draft.id === mapping.id) resetDraft();
      toast.success("Stock-sharing mapping removed");
    } catch (error) {
      toast.error(toErrorMessage(error, "Could not remove the mapping"));
    }
  };

  const refreshAll = () => {
    void Promise.all([
      refetchItems(),
      refetchConfig(),
      refetchMappings(),
      refetchTransfers(),
    ]);
  };

  if (!canManage) {
    return (
      <div className="p-4 md:p-6">
        <div className="paper-card mx-auto max-w-xl p-6 text-center md:p-10">
          <ShieldAlert className="mx-auto h-8 w-8 text-ink-mute" />
          <h1 className="mt-3 font-display text-lg font-bold">Admin access required</h1>
          <p className="mt-1 text-sm text-ink-mute">
            Stock sharing changes how inventory is valued and consumed. Ask an
            administrator for inventory access.
          </p>
        </div>
      </div>
    );
  }

  const queryError = itemsError || configError || mappingsError;
  const queryMessage =
    itemsQueryError || configQueryError || mappingsQueryError;

  return (
    <div className="space-y-3 p-3 pb-6 sm:p-4 md:space-y-4 md:p-6">
      <section className="paper-card flex flex-col gap-3 p-3 md:flex-row md:items-center md:justify-between md:p-4">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-brand/40 bg-brand/10 text-ink">
            <ArrowRightLeft className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">
              Inventory controls
            </div>
            <h1 className="font-display text-base font-bold md:text-xl">
              Stock Sharing &amp; Conversions
            </h1>
            <p className="mt-0.5 max-w-2xl text-[11px] leading-relaxed text-ink-mute md:text-sm">
              Explicit item mappings can transfer stock across UOMs during a
              sale. Transfers are atomic, costed and recorded in the ledger.
            </p>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-outline btn-sm min-h-11 self-end md:self-auto"
          onClick={refreshAll}
          title="Refresh stock sharing data"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </button>
      </section>

      {queryError ? (
        <QueryErrorState
          error={queryMessage}
          onRetry={refreshAll}
          title="Stock sharing data could not be loaded"
        />
      ) : (
        <>
          <section className="paper-card flex flex-col gap-3 p-3 md:flex-row md:items-center md:justify-between md:p-4">
            <div className="flex min-w-0 items-start gap-2.5">
              <span
                className={`grid h-8 w-8 shrink-0 place-items-center rounded-full ${
                  config?.enabled !== false
                    ? "bg-success/10 text-success"
                    : "bg-ink/5 text-ink-mute"
                }`}
              >
                {config?.enabled !== false ? (
                  <Check className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <X className="h-4 w-4" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0">
                <h2 className="text-sm font-bold md:text-base">
                  Automatic stock sharing
                </h2>
                <p className="mt-0.5 text-[11px] text-ink-mute md:text-xs">
                  {config?.enabled !== false
                    ? "Active mappings may replenish a short item during an authorized stock issue."
                    : "Mappings are saved but will not move stock until sharing is enabled."}
                </p>
              </div>
            </div>
            <button
              type="button"
              className={`btn btn-sm min-h-11 min-w-[108px] ${
                config?.enabled !== false ? "btn-primary" : "btn-outline"
              }`}
              disabled={configLoading || saveEnabled.isPending}
              onClick={() => {
                void saveEnabled
                  .mutateAsync(config?.enabled === false)
                  .then(() =>
                    toast.success(
                      config?.enabled === false
                        ? "Automatic stock sharing enabled"
                        : "Automatic stock sharing disabled",
                    ),
                  )
                  .catch((error) =>
                    toast.error(toErrorMessage(error, "Could not change the setting")),
                  );
              }}
            >
              {config?.enabled !== false ? "Enabled" : "Disabled"}
            </button>
          </section>

          <section className="grid gap-3 xl:grid-cols-[minmax(0,0.82fr)_minmax(0,1.18fr)]">
            <div className="paper-card p-3 md:p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">
                    {editing ? "Edit mapping" : "New mapping"}
                  </div>
                  <h2 className="mt-0.5 font-display text-base font-bold">
                    Link approved sister items
                  </h2>
                </div>
                {editing && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm tap-target"
                    aria-label="Cancel mapping edit"
                    title="Cancel edit"
                    onClick={resetDraft}
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="mt-3 grid gap-2.5">
                <label className="grid gap-1 text-xs font-semibold text-ink-soft">
                  Source item
                  <select
                    className="input h-11"
                    value={draft.sourceItemId}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        sourceItemId: event.target.value,
                      }))
                    }
                  >
                    <option value="">Choose source item…</option>
                    {stockItems.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} · {item.baseUnit}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1 text-xs font-semibold text-ink-soft">
                  Destination item
                  <select
                    className="input h-11"
                    value={draft.destinationItemId}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        destinationItemId: event.target.value,
                      }))
                    }
                  >
                    <option value="">Choose destination item…</option>
                    {stockItems.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} · {item.baseUnit}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="grid gap-1 text-xs font-semibold text-ink-soft">
                    Destination units per source unit
                    <input
                      type="number"
                      min="0.000001"
                      step="any"
                      inputMode="decimal"
                      className="input h-11"
                      value={draft.ratio}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          ratio: event.target.value,
                        }))
                      }
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-semibold text-ink-soft">
                    Permitted direction
                    <select
                      className="input h-11"
                      value={draft.direction}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          direction: event.target.value as StockSharingDirection,
                        }))
                      }
                    >
                      {Object.entries(directionLabel).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="flex min-h-11 items-center gap-2 rounded-md border border-line/60 px-3 text-xs">
                  <input
                    type="checkbox"
                    checked={draft.active}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        active: event.target.checked,
                      }))
                    }
                  />
                  <span>
                    <strong>Active mapping</strong>
                    <span className="ml-1 text-ink-mute">
                      — eligible for automatic substitution
                    </span>
                  </span>
                </label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <button
                    type="button"
                    className="btn btn-primary min-h-11 flex-1"
                    disabled={saveMapping.isPending}
                    onClick={() => void submitMapping()}
                  >
                    <Plus className="h-4 w-4" />
                    {editing ? "Save mapping" : "Add mapping"}
                  </button>
                  {editing && (
                    <button
                      type="button"
                      className="btn btn-outline"
                      onClick={resetDraft}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="paper-card min-w-0 overflow-hidden p-3 md:p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">
                    Active rules
                  </div>
                  <h2 className="mt-0.5 font-display text-base font-bold">
                    Mapped stock
                  </h2>
                </div>
                <span className="chip bg-ink/5 text-[10px]">
                  {mappings.filter((mapping) => mapping.active).length} active
                </span>
              </div>
              {mappingsLoading ? (
                <div className="py-8 text-center text-xs text-ink-mute">Loading mappings…</div>
              ) : mappings.length === 0 ? (
                <div className="py-8 text-center text-xs text-ink-mute">
                  No mappings yet. Add one explicit source/destination relationship.
                </div>
              ) : (
                <div className="mt-3 divide-y divide-line">
                  {mappings.map((mapping) => {
                    const source = itemById.get(mapping.sourceItemId);
                    const destination = itemById.get(mapping.destinationItemId);
                    return (
                      <div key={mapping.id} className="py-2.5 first:pt-0 last:pb-0">
                        <div className="flex items-start gap-2">
                          <Link2 className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs font-semibold">
                              <span className="break-words">{itemLabel(source)}</span>
                              <span className="text-ink-mute">→</span>
                              <span className="break-words">{itemLabel(destination)}</span>
                            </div>
                            <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-[10px] text-ink-mute">
                              <span>
                                {stockSharingLabel(
                                  mapping.direction,
                                  source?.baseUnit ?? "source",
                                  destination?.baseUnit ?? "destination",
                                  mapping.ratio,
                                )}
                              </span>
                              <span>{directionLabel[mapping.direction]}</span>
                              <span className={mapping.active ? "text-success" : "text-ink-mute"}>
                                {mapping.active ? "Active" : "Paused"}
                              </span>
                            </div>
                            <div className="mt-1 grid grid-cols-2 gap-2 text-[10px]">
                              <span className="rounded bg-ink/5 px-1.5 py-1">
                                Source: <strong>{stockValue(source)}</strong>
                              </span>
                              <span className="rounded bg-ink/5 px-1.5 py-1">
                                Destination: <strong>{stockValue(destination)}</strong>
                              </span>
                            </div>
                          </div>
                          <div className="flex shrink-0 gap-1">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm tap-target h-8 w-8 p-0"
                              aria-label={`Edit mapping ${source?.name ?? "source"} to ${destination?.name ?? "destination"}`}
                              title="Edit mapping"
                              onClick={() => editMapping(mapping)}
                            >
                              <RefreshCw className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm tap-target h-8 w-8 p-0 text-danger"
                              aria-label={`Delete mapping ${source?.name ?? "source"} to ${destination?.name ?? "destination"}`}
                              title="Delete mapping"
                              onClick={() => void removeMapping(mapping)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          <section className="paper-card overflow-hidden">
            <button
              type="button"
              className="flex min-h-12 w-full items-center justify-between gap-2 px-3 text-left md:px-4"
              onClick={() => setHistoryOpen((open) => !open)}
              aria-expanded={historyOpen}
            >
              <span className="flex items-center gap-2">
                <History className="h-4 w-4 text-ink-mute" />
                <span>
                  <span className="block text-sm font-bold">Transfer history</span>
                  <span className="block text-[10px] text-ink-mute">
                    Every automatic conversion, quantity and valuation
                  </span>
                </span>
              </span>
              <span className="chip bg-ink/5 text-[10px]">
                {historyOpen ? "Hide" : `${transfers.length} recent`}
              </span>
            </button>
            {historyOpen && (
              <div className="border-t border-line/60">
                {transfersLoading ? (
                  <div className="p-5 text-center text-xs text-ink-mute">Loading history…</div>
                ) : transfersError ? (
                  <QueryErrorState
                    error={transfersQueryError}
                    onRetry={refreshAll}
                    title="Transfer history could not be loaded"
                    className="border-0"
                  />
                ) : transfers.length === 0 ? (
                  <div className="p-5 text-center text-xs text-ink-mute">
                    No automatic transfers have been recorded.
                  </div>
                ) : (
                  <div className="divide-y divide-line">
                    {transfers.map((transfer) => {
                      const source = itemById.get(transfer.sourceItemId);
                      const destination = itemById.get(transfer.destinationItemId);
                      return (
                        <div
                          key={transfer.id}
                          className="grid gap-1 px-3 py-2.5 text-[10px] md:grid-cols-[minmax(0,1fr)_auto_auto_auto] md:items-center md:gap-3 md:px-4"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 font-semibold">
                              <Clock3 className="h-3 w-3 shrink-0 text-ink-mute" />
                              <span>{source?.name ?? "Source item"} → {destination?.name ?? "Destination item"}</span>
                            </div>
                            <div className="mt-0.5 break-words text-ink-mute">
                              {formatDateTime(transfer.createdAt)} ·{" "}
                              {transfer.triggerSourceType}
                              {transfer.triggerSourceId ? ` · ${transfer.triggerSourceId}` : ""}
                            </div>
                          </div>
                          <span className="num text-ink-mute">
                            −{formatQuantity(transfer.sourceQty)} {source?.baseUnit ?? ""}
                          </span>
                          <span className="num font-semibold">
                            +{formatQuantity(transfer.destinationQty)} {destination?.baseUnit ?? ""}
                          </span>
                          <span className="num text-right text-ink-mute">
                            <span className="block">
                              {formatMoney(
                                transfer.sourceQty * transfer.sourceUnitCost,
                                settings?.currency,
                              )}
                            </span>
                            <span className="mt-0.5 block text-[9px]">
                              {formatMoney(transfer.sourceUnitCost, settings?.currency)}/
                              {source?.baseUnit ?? "unit"} →{" "}
                              {formatMoney(transfer.destinationUnitCost, settings?.currency)}/
                              {destination?.baseUnit ?? "unit"}
                            </span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
