import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { useActiveBranch } from "@/hooks/useBranches";
import { withBusiness } from "@/lib/tenant";
import type { AssetDraft, FixedAsset } from "@/lib/fixedAssets";

const ASSET_COLUMNS =
  "id, business_id, branch_id, asset_number, name, category, description, acquisition_date, in_service_date, purchase_cost, salvage_value, useful_life_months, depreciation_method, retired_date, retirement_reason, created_at, updated_at";

function mapAsset(row: Record<string, unknown>): FixedAsset {
  return {
    id: String(row.id),
    businessId: String(row.business_id),
    branchId: (row.branch_id as string | null) ?? null,
    assetNumber: String(row.asset_number),
    name: String(row.name),
    category: String(row.category || "Equipment"),
    description: (row.description as string | null) ?? null,
    acquisitionDate: String(row.acquisition_date),
    inServiceDate: String(row.in_service_date),
    purchaseCost: Number(row.purchase_cost || 0),
    salvageValue: Number(row.salvage_value || 0),
    usefulLifeMonths: Number(row.useful_life_months || 1),
    depreciationMethod: "straight_line",
    retiredDate: (row.retired_date as string | null) ?? null,
    retirementReason: (row.retirement_reason as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function useFixedAssets(branchFilter?: string | null) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  const branch = useActiveBranch();
  const branchId = branchFilter === undefined ? (branch === "all" ? null : branch) : branchFilter;
  return useQuery({
    queryKey: ["fixed_assets", businessId, branchId],
    queryFn: async () => {
      if (!businessId) return [];
      let query = supabase
        .from("fixed_assets")
        .select(ASSET_COLUMNS)
        .eq("business_id", businessId)
        .order("name");
      if (branchId) query = query.eq("branch_id", branchId);
      const { data, error } = await query;
      if (error) throw error;
      return (data || []).map((row) => mapAsset(row as Record<string, unknown>));
    },
    enabled: !!businessId,
    refetchInterval: false,
  });
}

export function useUpsertFixedAsset() {
  const qc = useQueryClient();
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useMutation({
    mutationFn: async ({ id, draft }: { id?: string; draft: AssetDraft }) => {
      if (!businessId) throw new Error("Choose a business before saving an asset.");
      const payload = {
        ...withBusiness({
          asset_number: draft.assetNumber.trim(),
          name: draft.name.trim(),
          category: draft.category.trim() || "Equipment",
          description: draft.description.trim() || null,
          branch_id: draft.branchId || null,
          acquisition_date: draft.acquisitionDate,
          in_service_date: draft.inServiceDate,
          purchase_cost: Number(draft.purchaseCost) || 0,
          salvage_value: Number(draft.salvageValue) || 0,
          useful_life_months: Math.max(1, Number(draft.usefulLifeMonths) || 1),
          depreciation_method: "straight_line",
          retired_date: draft.retiredDate || null,
          retirement_reason: draft.retirementReason.trim() || null,
        }),
        business_id: businessId,
      };
      const query = id
        ? supabase.from("fixed_assets").update(payload).eq("id", id).eq("business_id", businessId)
        : supabase.from("fixed_assets").insert(payload);
      const { data, error } = await query.select(ASSET_COLUMNS).single();
      if (error) throw error;
      return mapAsset(data as Record<string, unknown>);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["fixed_assets"] }),
  });
}

export function useDeleteFixedAsset() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("fixed_assets").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["fixed_assets"] }),
  });
}
