import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { User } from "@supabase/supabase-js";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { mapEmployee } from "@/lib/mappers";
import type { Employee, Permission } from "@/types";
import { isAdminRole, isShopAdmin } from "@/types";
import { clearPersistedSnapshots } from "@/lib/queryPersist";
import { toErrorMessage } from "@/lib/utils";
import { isMissingRelationError } from "@/lib/writeSession";
import { getActiveBusinessId } from "@/hooks/useBusinesses";
import { getActiveBranchId } from "@/hooks/useBranches";

type AuthCtx = {
  user: User | null;
  profile: Employee | null;
  loading: boolean;
  can: (perm: Permission) => boolean;
  canViewCosts: boolean;
  isAdmin: boolean;
  isAppAdmin: boolean;
  refreshProfile: () => Promise<void>;
  logout: () => Promise<void>;
};

const Ctx = createContext<AuthCtx | null>(null);

const PROFILE_SNAPSHOT_KEY = "pixobooks:profile_snapshot";

function readProfileSnapshot(): Employee | null {
  try {
    const raw = localStorage.getItem(PROFILE_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Employee;
    if (!parsed || typeof parsed !== "object" || !parsed.id) return null;
    // Older builds stored the complete employee row here. Scrub those fields
    // before the snapshot can ever hydrate the auth context again.
    parsed.pin = "";
    delete parsed.salary;
    delete parsed.phone;
    delete parsed.address;
    delete parsed.emergencyContact;
    delete parsed.emergencyContactPhone;
    delete parsed.failedLoginCount;
    delete parsed.lockedUntil;
    return parsed;
  } catch {
    return null;
  }
}

function writeProfileSnapshot(p: Employee | null): void {
  try {
    if (!p) {
      localStorage.removeItem(PROFILE_SNAPSHOT_KEY);
      return;
    }
    const {
      salary: _salary,
      phone: _phone,
      address: _address,
      emergencyContact: _emergencyContact,
      emergencyContactPhone: _emergencyContactPhone,
      failedLoginCount: _failedLoginCount,
      lockedUntil: _lockedUntil,
      ...safe
    } = p;
    void _salary;
    void _phone;
    void _address;
    void _emergencyContact;
    void _emergencyContactPhone;
    void _failedLoginCount;
    void _lockedUntil;
    localStorage.setItem(
      PROFILE_SNAPSHOT_KEY,
      JSON.stringify({ ...safe, pin: "" }),
    );
  } catch {
    // private mode — session just won't survive refresh
  }
}

/**
 * Runtime safeguard: fills a missing username. Access itself is
 * ROLE-based (any email can administer; the first registered user becomes Admin).
 * A database trigger guards the admin tier at the storage layer, so no
 * client-side demotion happens here.
 */
function sanitizeProfile(raw: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!raw) return raw;
  const copy = { ...raw } as Record<string, unknown>;
  if (!copy.username || String(copy.username).trim().length === 0) {
    copy.username = (String((raw as { email?: unknown }).email || "").split("@")[0]) || "Employee";
  }
  return copy;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<User | null>(null);
  // Seed from the last-known snapshot so tabs/permissions render instantly
  // on hard refresh while offline; the live fetch below replaces it.
  const [profile, setProfile] = useState<Employee | null>(() =>
    typeof window === "undefined" ? null : readProfileSnapshot()
  );
  const [loading, setLoading] = useState(true);

  async function loadProfile(uid: string) {
    const { data, error } = await supabase
      .from("user_profiles")
      .select(
        "id,email,username,display_name,full_name,role,permissions,active,branch_id,avatar_url,hire_date,notes,created_at,approval_status,approval_requested_at,approved_at,approved_by,approved_by_name,must_change_password,temp_password_expires_at,invited_by,invited_by_name,invited_at",
      )
      .eq("id", uid)
      .maybeSingle();
    if (error) {
      if (import.meta.env.DEV) console.error("loadProfile failed", error);
      return;
    }
    if (!data) {
      setProfile(null);
      writeProfileSnapshot(null);
      return;
    }
    // Extra safety: the row we got MUST match the requested uid. If it
    // doesn't (impossible under normal RLS but paranoid guard), refuse.
    if (data.id !== uid) {
      if (import.meta.env.DEV) console.warn("loadProfile: id mismatch, refusing to load", { requested: uid, got: data.id });
      setProfile(null);
      writeProfileSnapshot(null);
      return;
    }
    const clean = sanitizeProfile(data);
    if (!clean) {
      setProfile(null);
      writeProfileSnapshot(null);
      return;
    }
    const emp = mapEmployee(clean);
    setProfile(emp);
    writeProfileSnapshot(emp);
  }

  useEffect(() => {
    let mounted = true;
    // Safety: never trap the app on the loading screen — if session
    // lookup hangs (offline/storage failure), release after 8s.
    const safety = window.setTimeout(() => {
      if (mounted) setLoading(false);
    }, 8000);

    supabase.auth
      .getSession()
      .then(async ({ data: { session } }) => {
        if (!mounted) return;
        if (session?.user) {
          setUser(session.user);
          try {
            await loadProfile(session.user.id);
          } catch {
            // profile stays null — app still opens with safe defaults
          }
        }
        if (mounted) setLoading(false);
      })
      .catch(() => {
        if (mounted) setLoading(false);
      })
      .finally(() => window.clearTimeout(safety));

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!mounted) return;
      if (event === "SIGNED_IN" && session?.user) {
        // Clear any stale profile from a previous session BEFORE loading
        // this user's profile, so we never briefly render another user's
        // data during the fetch. This kills "profile flashes as admin then
        // switches" style bugs.
        setProfile(null);
        setUser(session.user);
        try {
          await loadProfile(session.user.id);
        } finally {
          setLoading(false);
        }
      } else if (event === "SIGNED_OUT") {
        setUser(null);
        setProfile(null);
        writeProfileSnapshot(null);
        clearPersistedSnapshots();
        queryClient.clear();
        setLoading(false);
      } else if (event === "TOKEN_REFRESHED" && session?.user) {
        setUser(session.user);
      } else if (event === "USER_UPDATED" && session?.user) {
        setUser(session.user);
        await loadProfile(session.user.id);
      }
    });

    return () => {
      mounted = false;
      window.clearTimeout(safety);
      subscription.unsubscribe();
    };
  }, [queryClient]);

  const roleLower = profile?.role?.toLowerCase() || "";
  // Access is role-based (any email): legacy supreme email still counts.
  const isAppAdmin = isShopAdmin(profile?.email || user?.email, profile?.role);
  const isAdmin = isAdminRole(profile?.role);
  const isManager = roleLower === "manager" || roleLower.includes("manager");
  const activeBusinessId = getActiveBusinessId();
  const activeBranchId = getActiveBranchId();
  const today = new Date().toISOString().slice(0, 10);
  const { data: branchPermissionOverrides = [] } = useQuery({
    queryKey: ["member-permission-overrides", activeBusinessId, profile?.id, activeBranchId],
    enabled: Boolean(activeBusinessId && profile?.id),
    queryFn: async () => {
      if (!activeBusinessId || !profile?.id) return [];
      const { data, error } = await supabase
        .from("business_member_permission_overrides")
        .select("permission,effect,branch_id,valid_from,valid_until")
        .eq("business_id", activeBusinessId)
        .eq("user_id", profile.id);
      if (error) {
        if (isMissingRelationError(error, "business_member_permission_overrides")) return [];
        throw error;
      }
      return (data || []) as {
        permission: Permission;
        effect: "grant" | "deny";
        branch_id: string | null;
        valid_from: string;
        valid_until: string | null;
      }[];
    },
  });

  const effectivePermission = (perm: Permission): boolean => {
    if (!profile) return false;
    if (isAppAdmin || isAdmin) return true;
    const applicable = branchPermissionOverrides.filter(
      (override) => override.permission === perm &&
        (override.branch_id === null || override.branch_id === activeBranchId) &&
        override.valid_from <= today &&
        (override.valid_until === null || override.valid_until >= today),
    );
    if (applicable.some((override) => override.effect === "deny")) return false;
    if (applicable.some((override) => override.effect === "grant")) return true;
    return profile.permissions.includes(perm);
  };

  const value = useMemo<AuthCtx>(
    () => ({
      user,
      profile,
      loading,
      isAdmin,
      isAppAdmin,
      canViewCosts:
        isAppAdmin ||
        isAdmin ||
        isManager ||
        effectivePermission("reports.viewCosts"),
      can: effectivePermission,
      refreshProfile: async () => {
        if (user) await loadProfile(user.id);
      },
      logout: async () => {
        try {
          await supabase.auth.signOut();
          clearPersistedSnapshots();
          queryClient.clear();
          toast.success("Signed out");
        } catch (err) {
          toast.error(
            toErrorMessage(err, "Could not sign out")
          );
          throw err;
        }
      },
    }),
    [user, profile, loading, isAdmin, isManager, isAppAdmin, queryClient, branchPermissionOverrides, activeBranchId, today]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

/**
 * Checks whether ANY shop admin (role='Admin', any email) is registered.
 * Open registration is only available while no admin exists (first user
 * becomes admin); afterwards team/branch accounts join via admin invite
 * or admin approval of the pending request. Legacy admin role rows are
 * included so older workspaces still count.
 */
export function useAppAdminStatus() {
  return useQuery({
    queryKey: ["app_admin_status"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("user_profiles")
        .select("id, email, role")
        .in("role", ["Admin", "owner"])
        .limit(1);
      if (error) throw error;
      const admin = (data || [])[0] || null;
      return {
        hasAdmin: !!admin,
        adminEmail: admin?.email || "",
      };
    },
    staleTime: 30_000,
  });
}
