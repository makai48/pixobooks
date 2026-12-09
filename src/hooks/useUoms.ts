// UOM master data-access. Units are referenced by code across items and
// conversions; uoms.id FKs (migration 20251006000003) mirror the same links.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { POLL } from "@/lib/egress";
import { supabase } from "@/lib/supabase";
import { mapUom } from "@/lib/mappers";
import { toErrorMessage } from "@/lib/utils";
import type { Uom } from "@/types";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { withBusiness } from "@/lib/tenant";

export function useUoms() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["uoms", businessId],
    queryFn: async (): Promise<Uom[]> => {
      let q = supabase.from("uoms").select("*").order("code");
      if (businessId) q = q.eq("business_id", businessId);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []).map(mapUom);
    },
    refetchInterval: POLL.catalog,
  });
}

export type UomInput = {
  id?: string;
  code: string;
  name: string;
  symbol?: string | null;
  discrete: boolean;
  isActive?: boolean;
  categoryId?: string | null;
  rounding?: number | null;
};

export function useUpsertUom() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (u: UomInput) => {
      const code = u.code.trim().toLowerCase();
      if (!code) throw new Error("Unit code is required");
      if (!u.name.trim()) throw new Error("Unit name is required");
      if (u.rounding !== undefined && u.rounding !== null && (!(u.rounding > 0) || !Number.isFinite(u.rounding))) {
        throw new Error("Rounding increment must be greater than 0");
      }
      const payload: Record<string, unknown> = {
        code,
        name: u.name.trim(),
        symbol: u.symbol?.trim() || null,
        discrete: u.discrete,
        is_active: u.isActive !== false,
        category_id: u.categoryId || null,
        rounding: u.rounding ?? (u.discrete ? 1 : 0.001),
        updated_at: new Date().toISOString(),
      };
      if (u.id) {
        const { data, error } = await supabase
          .from("uoms")
          .update(payload)
          .eq("id", u.id)
          .select()
          .single();
        if (error) throw error;
        return mapUom(data);
      }
      const { data, error } = await supabase
        .from("uoms")
        .insert(withBusiness(payload))
        .select()
        .single();
      if (error) throw error;
      return mapUom(data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["uoms"] });
      qc.invalidateQueries({ queryKey: ["unit_conversions"] });
    },
  });
}

/**
 * Delete protection (§10): hard-delete only when nothing references the
 * unit. Otherwise the caller must deactivate or supply a replacement code
 * that every reference is remapped to first.
 */
export function useDeleteUom() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      replacementCode,
      actor,
    }: {
      id: string;
      replacementCode?: string;
      actor?: { id: string; name: string; role?: string } | null;
    }) => {
      const { findUomDependencies } = await import("@/lib/uomDependencies");
      const deps = await findUomDependencies(id);
      const history = deps.purchaseLines + deps.salesLines;
      const master = deps.items + deps.conversions + deps.categories + deps.adjustments;

      if ((history > 0 || master > 0) && !replacementCode) {
        throw new Error(
          history > 0
            ? `Unit has historical transactions (${describeDeps(deps)}). Deactivate it, or choose a replacement unit to transfer the history to.`
            : `Unit is used by ${master} record${master > 1 ? "s" : ""} (${describeDeps(deps)}). Deactivate it or supply a replacement unit.`
        );
      }

      let moved = 0;
      let auditMeta: Record<string, unknown> | null = null;
      if (replacementCode) {
        // Prefer the server-side transfer: it rewrites legacy sale documents
        // that the sale-line guard rejects from the client, atomically.
        const { data, error } = await supabase.rpc("transfer_uom_history", {
          p_from: id,
          p_to_code: replacementCode,
        });

        if (!error) {
          const summary = (data ?? {}) as Record<string, unknown>;
          moved =
            Number(summary.sales_lines ?? 0) +
            Number(summary.purchase_lines ?? 0);
          auditMeta = { replacement: replacementCode, ...summary };
        } else if (error.code === "PGRST202" || error.code === "42883") {
          // Migration not applied yet: fall back to the client-side scan.
          const { remapHistoricalUomLines } = await import("@/lib/uomDependencies");
          const result = await remapHistoricalUomLines(id, replacementCode);
          moved = result.sales + result.purchases;
          if (result.failed.length > 0) {
            const first = result.failed[0];
            throw new Error(
              `${moved} line${moved === 1 ? "" : "s"} moved, but ${result.failed.length} document${result.failed.length === 1 ? "" : "s"} could not be updated ` +
                `(${first.table} ${first.label}: ${first.reason}). The unit was NOT deleted.`
            );
          }
          auditMeta = {
            replacement: replacementCode,
            salesLines: result.sales,
            purchaseLines: result.purchases,
          };
        } else {
          throw new Error(
            toErrorMessage(error, "Could not transfer the historical units")
          );
        }

        if (moved > 0 && auditMeta) {
          // Rewriting documents deserves a trail; logAudit never throws.
          const { logAudit } = await import("@/lib/audit");
          await logAudit(actor, "uom.history_transfer", "uom", id, auditMeta);
        }
      }

      if (master > 0 && replacementCode) {
        const { remapUomReferences } = await import("@/lib/uomDependencies");
        await remapUomReferences(id, replacementCode);
      }

      const { error } = await supabase.from("uoms").delete().eq("id", id);
      if (error) throw error;
      return { moved };
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["uoms"] });
      qc.invalidateQueries({ queryKey: ["unit_conversions"] });
      qc.invalidateQueries({ queryKey: ["items"] });
    },
  });
}

function describeDeps(d: { items: number; conversions: number; categories: number; purchaseLines: number; salesLines: number; adjustments: number }): string {
  const parts: string[] = [];
  if (d.items) parts.push(`${d.items} items`);
  if (d.conversions) parts.push(`${d.conversions} conversions`);
  if (d.categories) parts.push(`${d.categories} unit families`);
  if (d.purchaseLines) parts.push(`${d.purchaseLines} PO lines`);
  if (d.salesLines) parts.push(`${d.salesLines} sale lines`);
  if (d.adjustments) parts.push(`${d.adjustments} adjustments`);
  return parts.join(", ");
}
