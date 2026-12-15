import { useMemo, useState } from "react";
import {
  Archive,
  CalendarDays,
  Landmark,
  Plus,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { useBranches, useActiveBranch } from "@/hooks/useBranches";
import {
  useFixedAssets,
  useUpsertFixedAsset,
} from "@/hooks/useFixedAssets";
import { useShopSettings } from "@/hooks/useShopSettings";
import { useDialogA11y } from "@/lib/useDialogA11y";
import {
  ASSET_CATEGORIES,
  assetBranchLabel,
  newAssetNumber,
  valuationForAsset,
  type AssetDraft,
  type FixedAsset,
} from "@/lib/fixedAssets";
import {
  cn,
  formatCurrency,
  localISODate,
  toErrorMessage,
} from "@/lib/utils";
import { DEFAULT_DATE_FORMAT, formatDateByPreference } from "@/lib/dateFormat";
import AmountInput from "@/components/ui/AmountInput";
import GlassDatePicker from "@/components/ui/GlassDatePicker";
import GlassSelect from "@/components/ui/GlassSelect";
import QueryErrorState from "@/components/common/QueryErrorState";
import StatCard from "@/components/ui/StatCard";
import type { Branch } from "@/hooks/useBranches";

type AssetModalProps = {
  asset: FixedAsset | null;
  branches: Branch[];
  existingAssets: FixedAsset[];
  asOf: string;
  onClose: () => void;
};

const EMPTY_DRAFT: AssetDraft = {
  assetNumber: "",
  name: "",
  category: "Equipment",
  description: "",
  branchId: null,
  acquisitionDate: localISODate(new Date()),
  inServiceDate: localISODate(new Date()),
  purchaseCost: "",
  salvageValue: "0",
  usefulLifeMonths: "60",
  retiredDate: "",
  retirementReason: "",
};

function draftFromAsset(
  asset: FixedAsset | null,
  branches: Branch[],
  existingAssets: FixedAsset[],
): AssetDraft {
  if (!asset) {
    return {
      ...EMPTY_DRAFT,
      assetNumber: newAssetNumber(existingAssets),
      branchId: branches.length === 1 ? branches[0].id : null,
    };
  }
  return {
    assetNumber: asset.assetNumber,
    name: asset.name,
    category: asset.category,
    description: asset.description || "",
    branchId: asset.branchId,
    acquisitionDate: asset.acquisitionDate,
    inServiceDate: asset.inServiceDate,
    purchaseCost: String(asset.purchaseCost),
    salvageValue: String(asset.salvageValue),
    usefulLifeMonths: String(asset.usefulLifeMonths),
    retiredDate: asset.retiredDate || "",
    retirementReason: asset.retirementReason || "",
  };
}

function statusLabel(status: ReturnType<typeof valuationForAsset>["status"]) {
  if (status === "fully_depreciated") return "Fully depreciated";
  if (status === "retired") return "Retired";
  return "Active";
}

function statusClass(status: ReturnType<typeof valuationForAsset>["status"]) {
  if (status === "fully_depreciated") return "border-warning/30 bg-warning/10 text-warning-ink";
  if (status === "retired") return "border-line bg-ink/5 text-ink-mute";
  return "border-success/30 bg-success/10 text-success";
}

function AssetModal({ asset, branches, existingAssets, asOf, onClose }: AssetModalProps) {
  const { data: settings } = useShopSettings();
  const upsert = useUpsertFixedAsset();
  const panelRef = useDialogA11y(onClose);
  const [draft, setDraft] = useState<AssetDraft>(() => draftFromAsset(asset, branches, existingAssets));
  const [error, setError] = useState("");
  const currency = settings?.currency || "USD";
  const draftValuation = valuationForAsset(
    {
      purchaseCost: Number(draft.purchaseCost) || 0,
      salvageValue: Number(draft.salvageValue) || 0,
      usefulLifeMonths: Math.max(1, Number(draft.usefulLifeMonths) || 1),
      inServiceDate: draft.inServiceDate,
      retiredDate: draft.retiredDate || null,
    },
    asOf,
  );
  const update = (patch: Partial<AssetDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const save = async () => {
    setError("");
    const cost = Number(draft.purchaseCost);
    const salvage = Number(draft.salvageValue);
    const life = Number(draft.usefulLifeMonths);
    if (!draft.assetNumber.trim() || !draft.name.trim()) {
      setError("Asset number and name are required.");
      return;
    }
    if (!draft.acquisitionDate || !draft.inServiceDate) {
      setError("Acquisition and in-service dates are required.");
      return;
    }
    if (!Number.isFinite(cost) || cost < 0 || !Number.isFinite(salvage) || salvage < 0) {
      setError("Cost and salvage value must be zero or greater.");
      return;
    }
    if (salvage > cost) {
      setError("Salvage value cannot exceed purchase cost.");
      return;
    }
    if (!Number.isFinite(life) || life <= 0) {
      setError("Useful life must be greater than zero.");
      return;
    }
    if (draft.inServiceDate < draft.acquisitionDate) {
      setError("In-service date cannot be before acquisition date.");
      return;
    }
    if (draft.retiredDate && draft.retiredDate < draft.inServiceDate) {
      setError("Retirement date cannot be before the in-service date.");
      return;
    }
    try {
      await upsert.mutateAsync({ id: asset?.id, draft });
      onClose();
    } catch (err) {
      setError(toErrorMessage(err, "The asset could not be saved."));
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-ink/45 p-0 backdrop-blur-sm md:items-center md:p-4">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="asset-modal-title"
        tabIndex={-1}
        className="max-h-[94dvh] w-full overflow-y-auto rounded-t-2xl bg-card shadow-2xl md:max-w-2xl md:rounded-2xl"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-line bg-card/95 px-4 py-3 backdrop-blur md:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-cyan-reg/12 text-cyan-reg">
              <Landmark className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2 id="asset-modal-title" className="truncate font-display text-lg font-bold">
                {asset ? "Edit asset" : "Register asset"}
              </h2>
              <p className="text-xs text-ink-mute">Straight-line depreciation · {currency}</p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="btn btn-ghost h-10 w-10 p-0" aria-label="Close asset form">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="grid gap-4 p-4 md:grid-cols-2 md:p-5">
          <label className="label">
            Asset number
            <input className="input mt-1" value={draft.assetNumber} onChange={(e) => update({ assetNumber: e.target.value })} placeholder="FA-2026-001" />
          </label>
          <label className="label">
            Asset name
            <input data-autofocus className="input mt-1" value={draft.name} onChange={(e) => update({ name: e.target.value })} placeholder="Delivery motorcycle" />
          </label>
          <label className="label">
            Category
            <GlassSelect className="input mt-1 w-full" value={draft.category} onChange={(value) => update({ category: value })} ariaLabel="Asset category" options={ASSET_CATEGORIES.map((category) => ({ value: category, label: category }))} />
          </label>
          <label className="label">
            Branch
            <GlassSelect className="input mt-1 w-full" value={draft.branchId || "shared"} onChange={(value) => update({ branchId: value === "shared" ? null : value })} ariaLabel="Asset branch" options={[{ value: "shared", label: "Shared / all branches" }, ...branches.map((branch) => ({ value: branch.id, label: branch.name }))]} />
          </label>
          <label className="label">
            Acquisition date
            <GlassDatePicker className="input mt-1 w-full" value={draft.acquisitionDate} onChange={(value) => update({ acquisitionDate: value })} ariaLabel="Acquisition date" dateFormat={settings?.dateFormat ?? DEFAULT_DATE_FORMAT} fullWidth />
          </label>
          <label className="label">
            In-service date
            <GlassDatePicker className="input mt-1 w-full" value={draft.inServiceDate} onChange={(value) => update({ inServiceDate: value })} ariaLabel="In-service date" dateFormat={settings?.dateFormat ?? DEFAULT_DATE_FORMAT} fullWidth />
          </label>
          <label className="label">
            Purchase cost
            <AmountInput className="input mt-1" value={draft.purchaseCost} onChange={(value) => update({ purchaseCost: String(value) })} min={0} ariaLabel="Purchase cost" />
          </label>
          <label className="label">
            Salvage value
            <AmountInput className="input mt-1" value={draft.salvageValue} onChange={(value) => update({ salvageValue: String(value) })} min={0} ariaLabel="Salvage value" />
          </label>
          <label className="label">
            Useful life (months)
            <input className="input mt-1" inputMode="numeric" min={1} type="number" value={draft.usefulLifeMonths} onChange={(e) => update({ usefulLifeMonths: e.target.value })} />
          </label>
          <div className="rounded-xl border border-cyan-reg/25 bg-cyan-reg/8 p-3 text-xs text-ink-soft">
            <div className="flex items-center gap-2 font-semibold text-ink">
              <ShieldCheck className="h-4 w-4 text-cyan-reg" />
              Straight-line basis
            </div>
            <p className="mt-1 leading-relaxed">
              Depreciation begins on the in-service date and stops at salvage value or retirement. This register does not post journal entries.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2 rounded-xl border border-line bg-ink/[0.025] p-3 md:col-span-2 md:grid-cols-4">
            <div>
              <div className="text-[9px] uppercase tracking-wide text-ink-mute">Annual depreciation</div>
              <div className="num mt-1 text-sm font-bold">{formatCurrency(draftValuation.annualDepreciation, currency)}</div>
            </div>
            <div>
              <div className="text-[9px] uppercase tracking-wide text-ink-mute">Rate / year</div>
              <div className="num mt-1 text-sm font-bold">{draftValuation.depreciationRate.toFixed(2)}%</div>
            </div>
            <div>
              <div className="text-[9px] uppercase tracking-wide text-ink-mute">Monthly estimate</div>
              <div className="num mt-1 text-sm font-bold">{formatCurrency(draftValuation.monthlyDepreciation, currency)}</div>
            </div>
            <div>
              <div className="text-[9px] uppercase tracking-wide text-ink-mute">Value at date</div>
              <div className="num mt-1 text-sm font-bold">{formatCurrency(draftValuation.currentValue, currency)}</div>
            </div>
          </div>
          <label className="label md:col-span-2">
            Description / location
            <textarea className="input mt-1 min-h-20 resize-y" value={draft.description} onChange={(e) => update({ description: e.target.value })} placeholder="Room, serial, custodian or other identifying detail" />
          </label>
          <div className="border-t border-line pt-3 md:col-span-2">
            <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
              <Archive className="h-4 w-4 text-ink-mute" />
              Retirement (optional)
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <label className="label">
                Retired date
                <GlassDatePicker className="input mt-1 w-full" value={draft.retiredDate} onChange={(value) => update({ retiredDate: value })} ariaLabel="Retired date" dateFormat={settings?.dateFormat ?? DEFAULT_DATE_FORMAT} allowClear fullWidth />
              </label>
              <label className="label">
                Reason
                <input className="input mt-1" value={draft.retirementReason} onChange={(e) => update({ retirementReason: e.target.value })} placeholder="Sold, scrapped, replaced…" />
              </label>
            </div>
          </div>
        </div>

        {error && <div role="alert" className="mx-4 mb-3 rounded-lg border border-danger/30 bg-danger/10 p-3 text-sm text-danger md:mx-5">{error}</div>}
        <div className="sticky bottom-0 flex gap-2 border-t border-line bg-card/95 p-4 backdrop-blur md:justify-end md:px-5">
          <button type="button" className="btn btn-outline flex-1 md:flex-none" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary flex-1 md:flex-none" onClick={() => void save()} disabled={upsert.isPending}>
            {upsert.isPending ? "Saving…" : asset ? "Save changes" : "Register asset"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function Assets() {
  const { can } = useAuth();
  const canView = can("assets.view") || can("inventory.view") || can("settings.manage");
  const canManage = can("assets.manage") || can("inventory.edit") || can("settings.manage");
  const activeBranch = useActiveBranch();
  const [branchFilter, setBranchFilter] = useState(activeBranch);
  const [asOf, setAsOf] = useState(localISODate(new Date()));
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [status, setStatus] = useState("all");
  const [editing, setEditing] = useState<FixedAsset | null | undefined>(undefined);
  const { data: branches = [] } = useBranches();
  const { data: settings } = useShopSettings();
  // Load the business register once. Branch filtering is local so asset-number
  // suggestions see every business asset, not only the selected branch.
  const { data: assets = [], isLoading, isError, error, refetch } = useFixedAssets(null);
  const currency = settings?.currency || "USD";

  const rows = useMemo(() => assets.map((asset) => ({
    asset,
    valuation: valuationForAsset(asset, asOf),
  })), [assets, asOf]);
  const categories = useMemo(() => [...new Set(assets.map((asset) => asset.category))].sort(), [assets]);
  const scopedRows = useMemo(
    () => rows.filter(({ asset }) => branchFilter === "all" || asset.branchId === branchFilter),
    [rows, branchFilter],
  );
  const branchById = useMemo(
    () => new Map(branches.map((branch) => [branch.id, branch.name])),
    [branches]
  );
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return scopedRows.filter(({ asset, valuation }) => {
      if (category !== "all" && asset.category !== category) return false;
      if (status !== "all" && valuation.status !== status) return false;
      // One search for a specific asset: number, name, category,
      // description, owning branch, retirement reason and status wording.
      if (
        needle &&
        ![
          asset.assetNumber,
          asset.name,
          asset.category,
          asset.description || "",
          asset.retirementReason || "",
          asset.branchId ? branchById.get(asset.branchId) ?? "" : "",
          valuation.status,
        ]
          .join(" ")
          .toLowerCase()
          .includes(needle)
      )
        return false;
      return true;
    });
  }, [scopedRows, query, category, status, branchById]);
  const summary = useMemo(() => scopedRows.reduce(
    (result, row) => ({
      cost: result.cost + row.asset.purchaseCost,
      value: result.value + row.valuation.currentValue,
      depreciation: result.depreciation + row.valuation.accumulatedDepreciation,
      active: result.active + (row.valuation.status === "active" ? 1 : 0),
    }),
    { cost: 0, value: 0, depreciation: 0, active: 0 },
  ), [scopedRows]);

  if (!canView) {
    return <div className="p-6"><div className="paper-card p-6 text-sm text-ink-mute">You do not have permission to view fixed assets.</div></div>;
  }

  return (
    <div className="assets-page min-w-0 space-y-3 p-3 md:space-y-5 md:p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-bold tracking-tight md:text-3xl">Fixed assets</h1>
          <p className="mt-1 max-w-2xl text-sm text-ink-mute">Register what the business owns, then see its estimated book value at any date.</p>
        </div>
        {canManage && (
          <button type="button" className="btn btn-primary shrink-0" onClick={() => setEditing(null)}>
            <Plus className="h-4 w-4" /> Register asset
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 md:gap-3">
        <StatCard label="Purchase cost" value={formatCurrency(summary.cost, currency)} />
        <StatCard label="Current book value" value={formatCurrency(summary.value, currency)} tone="success" />
        <StatCard label="Accumulated depreciation" value={formatCurrency(summary.depreciation, currency)} tone="warning" />
        <StatCard label="Active assets" value={String(summary.active)} tone="cyan" />
      </div>

      <section className="paper-card min-w-0 overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-line/70 p-3 md:p-4">
          <div className="relative min-w-[180px] flex-1 md:max-w-sm">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-mute" />
            <input className="input pl-9" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search number, name, category or branch" aria-label="Search fixed assets by number, name, category, branch or description" />
          </div>
          <GlassSelect className="input w-full sm:w-auto" value={branchFilter} onChange={setBranchFilter} ariaLabel="Asset branch" options={[{ value: "all", label: "All branches" }, ...branches.map((branch) => ({ value: branch.id, label: branch.name }))]} />
          <GlassSelect className="input w-full sm:w-auto" value={category} onChange={setCategory} ariaLabel="Asset category" options={[{ value: "all", label: "All categories" }, ...categories.map((value) => ({ value, label: value }))]} />
          <GlassSelect className="input w-full sm:w-auto" value={status} onChange={setStatus} ariaLabel="Asset status" options={[{ value: "all", label: "All status" }, { value: "active", label: "Active" }, { value: "fully_depreciated", label: "Fully depreciated" }, { value: "retired", label: "Retired" }]} />
          <div className="flex items-center gap-2 text-xs text-ink-mute sm:ml-auto">
            <CalendarDays className="h-4 w-4" />
            <GlassDatePicker className="input w-[132px]" value={asOf} onChange={setAsOf} ariaLabel="Valuation date" dateFormat={settings?.dateFormat} />
          </div>
        </div>
        <div className="flex items-center justify-between border-b border-line/60 px-3 py-2 text-xs text-ink-mute md:px-4">
          <span>{filtered.length} of {scopedRows.length} assets</span>
          <span>Valued {formatDateByPreference(asOf, settings?.dateFormat ?? DEFAULT_DATE_FORMAT)}</span>
        </div>

        {isLoading ? (
          <div className="p-10 text-center text-sm text-ink-mute">Loading assets…</div>
        ) : isError ? (
          <QueryErrorState error={error} onRetry={() => void refetch()} />
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-12 text-center">
            <div className="grid h-11 w-11 place-items-center rounded-full bg-cyan-reg/10 text-cyan-reg"><Landmark className="h-5 w-5" /></div>
            <h2 className="font-display text-lg font-bold">{scopedRows.length ? "No matching assets" : "No assets registered"}</h2>
            <p className="max-w-sm text-sm text-ink-mute">{scopedRows.length ? "Try clearing a filter or changing the search." : "Register equipment, vehicles, furniture and other long-term business property here."}</p>
            {!scopedRows.length && canManage && <button className="btn btn-primary mt-2" onClick={() => setEditing(null)}><Plus className="h-4 w-4" /> Register first asset</button>}
          </div>
        ) : (
          <>
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full min-w-[900px] text-sm">
                <thead className="border-b border-line bg-ink/[0.025] text-left text-[9px] uppercase tracking-[0.12em] text-ink-mute">
                  <tr><th className="px-4 py-3">Asset</th><th className="px-3 py-3">Branch</th><th className="px-3 py-3">Category</th><th className="px-3 py-3">In service</th><th className="px-3 py-3 text-right">Cost</th><th className="px-3 py-3 text-right">Depreciation / year</th><th className="px-3 py-3 text-right">Rate / year</th><th className="px-3 py-3 text-right">Current value</th><th className="px-4 py-3">Status</th></tr>
                </thead>
                <tbody className="divide-y divide-line/70">
                  {filtered.map(({ asset, valuation }) => (
                    <tr key={asset.id} className="transition-colors hover:bg-paper/60">
                      <td className="px-4 py-3"><button className="text-left" onClick={() => setEditing(asset)} disabled={!canManage}><div className="font-semibold">{asset.name}</div><div className="font-mono text-xs text-ink-mute">{asset.assetNumber}</div></button></td>
                      <td className="px-3 py-3 text-ink-soft">{assetBranchLabel(asset.branchId, branches)}</td>
                      <td className="px-3 py-3 text-ink-soft">{asset.category}</td>
                      <td className="px-3 py-3 text-ink-soft">{formatDateByPreference(asset.inServiceDate, settings?.dateFormat ?? DEFAULT_DATE_FORMAT)}</td>
                      <td className="num px-3 py-3 text-right">{formatCurrency(asset.purchaseCost, currency)}</td>
                      <td className="num px-3 py-3 text-right">{formatCurrency(valuation.annualDepreciation, currency)}</td>
                      <td className="num px-3 py-3 text-right">{valuation.depreciationRate.toFixed(2)}%</td>
                      <td className="num px-3 py-3 text-right font-semibold">{formatCurrency(valuation.currentValue, currency)}</td>
                      <td className="px-4 py-3"><span className={cn("rounded-full border px-2 py-1 text-[10px] font-semibold", statusClass(valuation.status))}>{statusLabel(valuation.status)}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="divide-y divide-line/70 lg:hidden">
              {filtered.map(({ asset, valuation }) => (
                <button key={asset.id} type="button" className="block w-full p-3 text-left transition-colors hover:bg-paper/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand" onClick={() => canManage && setEditing(asset)}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0"><div className="truncate font-semibold">{asset.name}</div><div className="font-mono text-xs text-ink-mute">{asset.assetNumber} · {assetBranchLabel(asset.branchId, branches)}</div></div>
                    <span className={cn("shrink-0 rounded-full border px-2 py-1 text-[10px] font-semibold", statusClass(valuation.status))}>{statusLabel(valuation.status)}</span>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 text-xs"><div><div className="text-ink-mute">Cost</div><div className="num font-semibold">{formatCurrency(asset.purchaseCost, currency)}</div></div><div><div className="text-ink-mute">Depreciation / year</div><div className="num font-semibold">{formatCurrency(valuation.annualDepreciation, currency)}</div></div><div><div className="text-ink-mute">Rate / year</div><div className="num font-semibold">{valuation.depreciationRate.toFixed(2)}%</div></div><div><div className="text-ink-mute">Current value</div><div className="num font-semibold">{formatCurrency(valuation.currentValue, currency)}</div></div></div>
                </button>
              ))}
            </div>
          </>
        )}
      </section>

      {editing !== undefined && <AssetModal asset={editing} branches={branches} existingAssets={assets} asOf={asOf} onClose={() => setEditing(undefined)} />}
    </div>
  );
}
