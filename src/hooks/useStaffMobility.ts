import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import type { EmployeeSalary, Permission } from "@/types";

export type StaffBranchAccess = {
  id?: string;
  branchId: string | null;
  allBranches: boolean;
  isPrimary: boolean;
  validFrom: string;
  validUntil?: string | null;
};

export type StaffPermissionOverride = {
  id?: string;
  branchId: string | null;
  permission: Permission;
  effect: "grant" | "deny";
  validFrom: string;
  validUntil?: string | null;
};

export type StaffPayrollAssignment = {
  id?: string;
  branchId: string | null;
  salary: EmployeeSalary;
  validFrom: string;
  validUntil?: string | null;
};

export type StaffMobilityState = {
  access: StaffBranchAccess[];
  overrides: StaffPermissionOverride[];
  payroll: StaffPayrollAssignment[];
};

const today = () => new Date().toISOString().slice(0, 10);

function mapAccess(row: Record<string, unknown>): StaffBranchAccess {
  return {
    id: String(row.id),
    branchId: (row.branch_id as string | null) ?? null,
    allBranches: row.all_branches === true,
    isPrimary: row.is_primary === true,
    validFrom: String(row.valid_from || today()),
    validUntil: (row.valid_until as string | null) ?? null,
  };
}

function mapOverride(row: Record<string, unknown>): StaffPermissionOverride {
  return {
    id: String(row.id),
    branchId: (row.branch_id as string | null) ?? null,
    permission: row.permission as Permission,
    effect: row.effect === "deny" ? "deny" : "grant",
    validFrom: String(row.valid_from || today()),
    validUntil: (row.valid_until as string | null) ?? null,
  };
}

function mapPayroll(row: Record<string, unknown>): StaffPayrollAssignment {
  return {
    id: String(row.id),
    branchId: (row.branch_id as string | null) ?? null,
    salary: row.salary as EmployeeSalary,
    validFrom: String(row.valid_from || today()),
    validUntil: (row.valid_until as string | null) ?? null,
  };
}

export function useStaffMobility(userId: string | null) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["staff-mobility", businessId, userId],
    enabled: Boolean(businessId && userId),
    queryFn: async (): Promise<StaffMobilityState> => {
      if (!businessId || !userId) return { access: [], overrides: [], payroll: [] };
      const [access, overrides, payroll] = await Promise.all([
        supabase
          .from("business_member_branch_access")
          .select("id,branch_id,all_branches,is_primary,valid_from,valid_until")
          .eq("business_id", businessId)
          .eq("user_id", userId)
          .order("is_primary", { ascending: false }),
        supabase
          .from("business_member_permission_overrides")
          .select("id,branch_id,permission,effect,valid_from,valid_until")
          .eq("business_id", businessId)
          .eq("user_id", userId)
          .order("permission"),
        supabase
          .from("business_member_payroll_assignments")
          .select("id,branch_id,salary,valid_from,valid_until")
          .eq("business_id", businessId)
          .eq("user_id", userId)
          .order("valid_from", { ascending: false }),
      ]);
      if (access.error) throw access.error;
      if (overrides.error) throw overrides.error;
      if (payroll.error) throw payroll.error;
      return {
        access: (access.data || []).map((r) => mapAccess(r as Record<string, unknown>)),
        overrides: (overrides.data || []).map((r) => mapOverride(r as Record<string, unknown>)),
        payroll: (payroll.data || []).map((r) => mapPayroll(r as Record<string, unknown>)),
      };
    },
  });
}

export function useSaveStaffMobility() {
  const qc = useQueryClient();
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useMutation({
    mutationFn: async ({
      userId,
      state,
      effectiveFrom,
      reason,
    }: {
      userId: string;
      state: StaffMobilityState;
      effectiveFrom: string;
      reason?: string;
    }) => {
      if (!businessId) throw new Error("Select a business before changing staff access");
      const { data, error } = await supabase.rpc("configure_staff_mobility", {
        p_business_id: businessId,
        p_user_id: userId,
        p_access: state.access,
        p_permission_overrides: state.overrides,
        p_payroll: state.payroll,
        p_effective_from: effectiveFrom,
        p_reason: reason?.trim() || null,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: (_data, variables) => {
      void qc.invalidateQueries({ queryKey: ["staff-mobility", businessId, variables.userId] });
      void qc.invalidateQueries({ queryKey: ["employees"] });
      void qc.invalidateQueries({ queryKey: ["branches"] });
    },
  });
}
