import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { POLL } from "@/lib/egress";
import { supabase } from "@/lib/supabase";
import {
  mapStockSharingMapping,
  mapStockSharingTransfer,
} from "@/lib/mappers";
import { currentBusinessId, withBusiness } from "@/lib/tenant";
import type {
  StockSharingDirection,
  StockSharingMapping,
  StockSharingTransfer,
} from "@/types";
import { useActiveBusiness } from "./useBusinesses";

export function useStockSharingConfig() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["stock_sharing_config", businessId],
    enabled: !!businessId,
    queryFn: async (): Promise<{ enabled: boolean } | null> => {
      if (!businessId) return null;
      const { data, error } = await supabase
        .from("stock_sharing_config")
        .select("enabled")
        .eq("business_id", businessId)
        .maybeSingle();
      if (error) throw error;
      return data ? { enabled: data.enabled !== false } : { enabled: true };
    },
    retry: false,
    refetchInterval: POLL.catalog,
  });
}

export function useStockSharingMappings() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["stock_sharing_mappings", businessId],
    enabled: !!businessId,
    queryFn: async (): Promise<StockSharingMapping[]> => {
      let query = supabase
        .from("stock_sharing_mappings")
        .select(
          "id,business_id,source_item_id,destination_item_id,ratio,direction,active,created_by,created_at,updated_at",
        )
        .order("created_at", { ascending: false });
      if (businessId) query = query.eq("business_id", businessId);
      const { data, error } = await query;
      if (error) throw error;
      return (data ?? []).map(mapStockSharingMapping);
    },
    retry: false,
    refetchInterval: POLL.catalog,
  });
}

export function useStockSharingTransfers(limit = 200) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["stock_sharing_transfers", businessId, limit],
    enabled: !!businessId,
    queryFn: async (): Promise<StockSharingTransfer[]> => {
      let query = supabase
        .from("stock_sharing_transfers")
        .select(
          "id,business_id,mapping_id,trigger_source_type,trigger_source_id,trigger_source_line,source_item_id,destination_item_id,source_qty,destination_qty,source_unit_cost,destination_unit_cost,actor_id,actor_name,reason,created_at",
        )
        .order("created_at", { ascending: false })
        .limit(limit);
      if (businessId) query = query.eq("business_id", businessId);
      const { data, error } = await query;
      if (error) throw error;
      return (data ?? []).map(mapStockSharingTransfer);
    },
    retry: false,
    refetchInterval: POLL.off,
  });
}

export function useSetStockSharingEnabled() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (enabled: boolean) => {
      const businessId = currentBusinessId();
      if (!businessId) throw new Error("Choose a business first");
      const { data, error } = await supabase
        .from("stock_sharing_config")
        .upsert(
          withBusiness({
            enabled,
            updated_at: new Date().toISOString(),
          }),
          { onConflict: "business_id" },
        )
        .select("enabled")
        .single();
      if (error) throw error;
      return data.enabled !== false;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["stock_sharing_config"] });
    },
  });
}

export type StockSharingMappingInput = {
  id?: string;
  sourceItemId: string;
  destinationItemId: string;
  ratio: number;
  direction: StockSharingDirection;
  active: boolean;
  createdBy?: string | null;
};

export function useUpsertStockSharingMapping() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: StockSharingMappingInput) => {
      if (!input.sourceItemId || !input.destinationItemId) {
        throw new Error("Choose both source and destination items");
      }
      if (input.sourceItemId === input.destinationItemId) {
        throw new Error("Source and destination must be different items");
      }
      if (!Number.isFinite(input.ratio) || input.ratio <= 0) {
        throw new Error("Conversion ratio must be greater than zero");
      }
      if (
        ![
          "source_to_destination",
          "destination_to_source",
          "bidirectional",
        ].includes(input.direction)
      ) {
        throw new Error("Choose a permitted transfer direction");
      }
      const payload = {
        source_item_id: input.sourceItemId,
        destination_item_id: input.destinationItemId,
        ratio: input.ratio,
        direction: input.direction,
        active: input.active,
        updated_at: new Date().toISOString(),
      };
      if (input.id) {
        const { data, error } = await supabase
          .from("stock_sharing_mappings")
          .update(payload)
          .eq("id", input.id)
          .select(
            "id,business_id,source_item_id,destination_item_id,ratio,direction,active,created_by,created_at,updated_at",
          )
          .single();
        if (error) throw error;
        return mapStockSharingMapping(data);
      }
      const { data, error } = await supabase
        .from("stock_sharing_mappings")
        .insert(
          withBusiness({
            ...payload,
            created_by: input.createdBy ?? null,
          }),
        )
        .select(
          "id,business_id,source_item_id,destination_item_id,ratio,direction,active,created_by,created_at,updated_at",
        )
        .single();
      if (error) throw error;
      return mapStockSharingMapping(data);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["stock_sharing_mappings"] });
    },
  });
}

export function useDeleteStockSharingMapping() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase
        .from("stock_sharing_mappings")
        .delete()
        .eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["stock_sharing_mappings"] });
    },
  });
}

export function stockSharingLabel(
  direction: StockSharingDirection,
  source: string,
  destination: string,
  ratio: number,
): string {
  const forward = `1 ${source} = ${ratio} ${destination}`;
  if (direction === "source_to_destination") return forward;
  if (direction === "destination_to_source") {
    return `1 ${destination} = ${ratio === 0 ? 0 : 1 / ratio} ${source}`;
  }
  return `${forward} · both directions`;
}

