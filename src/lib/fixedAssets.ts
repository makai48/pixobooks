import type { Branch } from "@/hooks/useBranches";

export type DepreciationMethod = "straight_line";
export type FixedAssetStatus = "active" | "retired" | "fully_depreciated";

export type FixedAsset = {
  id: string;
  businessId: string;
  branchId: string | null;
  assetNumber: string;
  name: string;
  category: string;
  description: string | null;
  acquisitionDate: string;
  inServiceDate: string;
  purchaseCost: number;
  salvageValue: number;
  usefulLifeMonths: number;
  depreciationMethod: DepreciationMethod;
  retiredDate: string | null;
  retirementReason: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AssetValuation = {
  status: FixedAssetStatus;
  asOf: string;
  depreciationRate: number;
  annualDepreciation: number;
  monthlyDepreciation: number;
  accumulatedDepreciation: number;
  currentValue: number;
  depreciableBasis: number;
  elapsedDays: number;
};

export type AssetDraft = {
  assetNumber: string;
  name: string;
  category: string;
  description: string;
  branchId: string | null;
  acquisitionDate: string;
  inServiceDate: string;
  purchaseCost: string;
  salvageValue: string;
  usefulLifeMonths: string;
  retiredDate: string;
  retirementReason: string;
};

export const ASSET_CATEGORIES = [
  "Equipment",
  "Furniture",
  "Vehicles",
  "Buildings",
  "Computers & electronics",
  "Leasehold improvements",
  "Tools",
  "Other",
] as const;

const DAY_MS = 86_400_000;

function isoDate(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function elapsedDays(from: string, to: string): number {
  const start = isoDate(from).getTime();
  const end = isoDate(to).getTime();
  return Math.max(0, Math.floor((end - start) / DAY_MS));
}

export function valuationForAsset(
  asset: Pick<
    FixedAsset,
    | "purchaseCost"
    | "salvageValue"
    | "usefulLifeMonths"
    | "inServiceDate"
    | "retiredDate"
  >,
  asOf: string,
): AssetValuation {
  const effectiveAsOf =
    asset.retiredDate && asset.retiredDate < asOf ? asset.retiredDate : asOf;
  const basis = Math.max(0, asset.purchaseCost - asset.salvageValue);
  const lifeMonths = Math.max(1, asset.usefulLifeMonths);
  const lifeDays = lifeMonths * (365.25 / 12);
  const days = elapsedDays(asset.inServiceDate, effectiveAsOf);
  const accumulated = Math.min(basis, basis * (days / lifeDays));
  const currentValue = Math.max(asset.salvageValue, asset.purchaseCost - accumulated);
  const annualRate =
    asset.purchaseCost > 0 ? (basis / asset.purchaseCost) * (12 / lifeMonths) * 100 : 0;
  const annualDepreciation = basis * (12 / lifeMonths);
  const fullyDepreciated = basis > 0 && currentValue <= asset.salvageValue + 0.005;

  return {
    status: asset.retiredDate && asset.retiredDate <= asOf
      ? "retired"
      : fullyDepreciated
        ? "fully_depreciated"
        : "active",
    asOf,
    depreciationRate: annualRate,
    annualDepreciation,
    monthlyDepreciation: basis / lifeMonths,
    accumulatedDepreciation: accumulated,
    currentValue,
    depreciableBasis: basis,
    elapsedDays: days,
  };
}

export function assetBranchLabel(
  branchId: string | null,
  branches: readonly Branch[],
): string {
  return branchId ? branches.find((branch) => branch.id === branchId)?.name ?? "Unknown branch" : "All branches";
}

export function newAssetNumber(existing: readonly FixedAsset[], year = new Date().getFullYear()): string {
  const prefix = `FA-${year}-`;
  const used = new Set(
    existing
      .map((asset) => asset.assetNumber)
      .filter((number) => number.startsWith(prefix))
      .map((number) => Number(number.slice(prefix.length)))
      .filter(Number.isFinite),
  );
  let next = 1;
  while (used.has(next)) next += 1;
  return `${prefix}${String(next).padStart(3, "0")}`;
}
