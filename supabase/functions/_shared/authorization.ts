// Shared service-role authorization for edge functions.
// The service client bypasses RLS, so every function must call these checks
// before it reads or mutates another employee's account.

// deno-lint-ignore no-explicit-any
export type AdminClient = any;

export type Membership = {
  business_id: string;
  user_id: string;
  role: string | null;
};

const ROLE_RANK: Record<string, number> = {
  staff: 1,
  manager: 2,
  admin: 3,
  owner: 4,
};

export function roleRank(role: unknown): number {
  return ROLE_RANK[String(role ?? "").trim().toLowerCase()] ?? 0;
}

export async function memberships(
  admin: AdminClient,
  userId: string,
): Promise<Membership[]> {
  const { data, error } = await admin
    .from("business_members")
    .select("business_id, user_id, role")
    .eq("user_id", userId);
  if (error) throw new Error(`Membership lookup failed: ${error.message}`);
  return (data ?? []) as Membership[];
}

export async function canManageMember(
  admin: AdminClient,
  callerId: string,
  targetId: string,
  businessId?: string | null,
): Promise<{ allowed: boolean; businessId: string | null; callerRole: string | null }> {
  if (!callerId || !targetId || callerId === targetId) {
    return { allowed: false, businessId: businessId ?? null, callerRole: null };
  }
  const [callerRows, targetRows] = await Promise.all([
    memberships(admin, callerId),
    memberships(admin, targetId),
  ]);
  const targets = new Set(
    targetRows
      .filter((row) => !businessId || row.business_id === businessId)
      .map((row) => row.business_id),
  );
  const shared = callerRows.find(
    (row) =>
      targets.has(row.business_id) &&
      roleRank(row.role) >= 2 &&
      roleRank(row.role) > roleRank(
        targetRows.find((target) => target.business_id === row.business_id)?.role,
      ),
  );
  return {
    allowed: !!shared,
    businessId: shared?.business_id ?? businessId ?? null,
    callerRole: shared?.role ?? null,
  };
}

export async function requireBusinessManager(
  admin: AdminClient,
  callerId: string,
  businessId: string,
): Promise<Membership> {
  const rows = await memberships(admin, callerId);
  const row = rows.find(
    (candidate) =>
      candidate.business_id === businessId && roleRank(candidate.role) >= 2,
  );
  if (!row) throw new Error("You are not authorized to manage this business");
  return row;
}

