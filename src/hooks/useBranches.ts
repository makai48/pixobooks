import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { supabase } from "@/lib/supabase";
import { BUSINESS_CHANGED_EVENT, getActiveBusinessId, useActiveBusiness } from "@/hooks/useBusinesses";
import { withBusiness } from "@/lib/tenant";
import { isMissingRelationError } from "@/lib/writeSession";

export type Branch = {
  id: string;
  name: string;
  isHeadOffice: boolean;
};

const LEGACY_KEY = "pixobooks:active_branch"; // uuid or "all" (pre-multi-business)
const EVT = "pixobooks:branch-changed";

/**
 * Storage key for the active branch. Scoped per business when one is active so
 * switching businesses does not leak another business's branch selection.
 * Falls back to the legacy shared key until a business is chosen.
 */
function activeKey(): string {
  const businessId = getActiveBusinessId();
  return businessId ? `${LEGACY_KEY}:${businessId}` : LEGACY_KEY;
}

function readActive(): string {
  try {
    const key = activeKey();
    const v = localStorage.getItem(key);
    // Transitional: the business-scoped key has never been written yet, so
    // honour the user's pre-existing (unscoped) selection.
    if (!v && key !== LEGACY_KEY) {
      return localStorage.getItem(LEGACY_KEY) || "all";
    }
    return v || "all";
  } catch {
    return "all";
  }
}

/** Branch id for tagging new documents, or null when "All branches". */
export function getActiveBranchId(): string | null {
  const v = readActive();
  return v === "all" || v === "" ? null : v;
}

export function setActiveBranch(id: string | "all") {
  try {
    localStorage.setItem(activeKey(), id);
  } catch {
    /* private mode: context just won't persist */
  }
  window.dispatchEvent(new CustomEvent(EVT));
}

/** Reactive active-branch id ("all" = every branch). Re-renders on change + cross-tab. */
export function useActiveBranch(): string {
  return useSyncExternalStore(
    (notify) => {
      const onCustom = () => notify();
      const onStorage = (e: StorageEvent) => {
        if (e.key === LEGACY_KEY || (e.key || "").startsWith(`${LEGACY_KEY}:`)) notify();
      };
      window.addEventListener(EVT, onCustom);
      window.addEventListener(BUSINESS_CHANGED_EVENT, onCustom);
      window.addEventListener("storage", onStorage);
      return () => {
        window.removeEventListener(EVT, onCustom);
        window.removeEventListener(BUSINESS_CHANGED_EVENT, onCustom);
        window.removeEventListener("storage", onStorage);
      };
    },
    readActive,
    () => "all"
  );
}

function mapBranch(r: import("@/lib/mappers").DbRow): Branch {
  return { id: r.id, name: r.name || "Branch", isHeadOffice: !!r.is_head_office };
}

export function useBranches() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["branches", businessId],
    queryFn: async () => {
      let q = supabase
        .from("branches")
        .select("id, name, is_head_office")
        .order("is_head_office", { ascending: false })
        .order("name");
      if (businessId) q = q.eq("business_id", businessId);
      const { data, error } = await q;
      if (error) throw error;
      const user = (await supabase.auth.getUser()).data.user;
      if (!businessId || !user?.id) return (data || []).map(mapBranch);

      const { data: membership, error: membershipError } = await supabase
        .from("business_members")
        .select("role,branch_id")
        .eq("business_id", businessId)
        .eq("user_id", user.id)
        .maybeSingle();
      if (membershipError) throw membershipError;

      const role = String(membership?.role || "").toLowerCase();
      if (["owner", "admin", "manager"].includes(role) || !membership?.branch_id) {
        return (data || []).map(mapBranch);
      }

      const { data: assigned, error: assignedError } = await supabase
        .from("business_member_branch_access")
        .select("branch_id,all_branches,valid_from,valid_until")
        .eq("business_id", businessId)
        .eq("user_id", user.id)
        .lte("valid_from", new Date().toISOString().slice(0, 10))
        .or(`valid_until.is.null,valid_until.gte.${new Date().toISOString().slice(0, 10)}`);
      if (assignedError) {
        // The mobility migration is additive. Until it is applied, preserve
        // the legacy single-branch behavior rather than blanking the picker.
        if (isMissingRelationError(assignedError, "business_member_branch_access")) {
          return (data || []).filter((row) => row.id === membership.branch_id).map(mapBranch);
        }
        throw assignedError;
      }
      if ((assigned || []).some((row) => row.all_branches)) {
        return (data || []).map(mapBranch);
      }
      const allowed = new Set(
        (assigned || []).map((row) => row.branch_id).filter((id): id is string => Boolean(id)),
      );
      if (allowed.size === 0) allowed.add(membership.branch_id);
      return (data || []).filter((row) => allowed.has(String(row.id))).map(mapBranch);
    },
    staleTime: 60_000,
  });
}

export function useCreateBranch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => {
      const clean = name.trim();
      if (!clean) throw new Error("Branch name is required");
      const { data, error } = await supabase
        .from("branches")
        .insert(withBusiness({ name: clean }))
        .select("id, name, is_head_office")
        .single();
      if (error) throw error;
      return mapBranch(data);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["branches"] }),
  });
}

export function useDeleteBranch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("branches").delete().eq("id", id);
      if (error) throw error;
      if (getActiveBranchId() === id) setActiveBranch("all");
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["branches"] }),
  });
}
