import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { POLL } from "@/lib/egress";
import { supabase } from "@/lib/supabase";
import { mapAttendance, mapEmployee } from "@/lib/mappers";
import type { AttendanceRecord, AttendanceStatus } from "@/types";
import { ATTENDANCE_META } from "@/types";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { withBusiness, currentBusinessId } from "@/lib/tenant";
import { localISODate } from "@/lib/utils";
import { samePerson } from "@/lib/personIdentity";
import { syncStaffAllowancesForAttendance } from "./useStaffAllowances";

/** Automatic attendance validation requires at least this many transactions. */
export const ATTENDANCE_AUTO_MIN_TRANSACTIONS = 3;

export function useAttendance(employeeId?: string, fromDate?: string, toDate?: string) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["attendance", businessId, employeeId, fromDate, toDate],
    queryFn: async () => {
      let q = supabase.from("attendance").select("*").order("date", { ascending: false });
      if (businessId) q = q.eq("business_id", businessId);
      if (employeeId) q = q.eq("employee_id", employeeId);
      if (fromDate) q = q.gte("date", fromDate);
      if (toDate) q = q.lte("date", toDate);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []).map(mapAttendance);
    },
    enabled: !!employeeId || !fromDate,
    refetchInterval: POLL.off,
  });
}

/**
 * Daily transaction counts for one employee.
 *
 * This powers attendance eligibility: a day can be auto-validated only when
 * the employee actually made at least ATTENDANCE_AUTO_MIN_TRANSACTIONS sales.
 * All other days stay manual.
 */
export function useEmployeeTransactionDays(
  employeeId: string,
  employeeName: string,
  fromDate: string,
  toDate: string
) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  const nameKey = (value: string) =>
    (value || "").trim().replace(/\s+/g, " ").toLowerCase();
  return useQuery({
    queryKey: [
      "employee_transaction_days",
      businessId,
      employeeId,
      nameKey(employeeName),
      fromDate,
      toDate,
    ],
    queryFn: async () => {
      const fromIso = new Date(`${fromDate}T00:00:00`).toISOString();
      const toIso = new Date(`${toDate}T23:59:59.999`).toISOString();
      let q = supabase
        .from("sales")
        .select("created_at, cashier_id, cashier_name")
        .gte("created_at", fromIso)
        .lte("created_at", toIso);
      if (businessId) q = q.eq("business_id", businessId);
      const { data, error } = await q;
      if (error) throw error;
      const counts: Record<string, number> = {};
      for (const row of data || []) {
        const matchesId = row.cashier_id && row.cashier_id === employeeId;
        const matchesName = samePerson(String(row.cashier_name || ""), employeeName);
        if (!matchesId && !matchesName) continue;
        const day = localISODate(String(row.created_at));
        if (day < fromDate || day > toDate) continue;
        counts[day] = (counts[day] || 0) + 1;
      }
      return counts;
    },
    enabled: !!employeeId && !!fromDate && !!toDate,
    refetchInterval: POLL.off,
  });
}

export function useAutoValidateAttendance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      employeeId,
      employeeName,
      days,
    }: {
      employeeId: string;
      employeeName: string;
      /** date -> transaction count */
      days: Record<string, number>;
    }) => {
      const today = localISODate(new Date());
      const eligible = Object.entries(days)
        .filter(([date, count]) => date <= today && count >= ATTENDANCE_AUTO_MIN_TRANSACTIONS)
        .map(([date, count]) => ({ date, count }));

      if (eligible.length === 0) return 0;

      const { data: existing, error: existingErr } = await supabase
        .from("attendance")
        .select("date")
        .eq("employee_id", employeeId)
        .in("date", eligible.map((d) => d.date));
      if (existingErr) throw existingErr;

      const already = new Set((existing || []).map((r) => String(r.date)));
      const rows = eligible
        .filter((d) => !already.has(d.date))
        .map((d) => ({
          employee_id: employeeId,
          employee_name: employeeName,
          date: d.date,
          status: "present",
          hours: ATTENDANCE_META.present.hours,
          notes: `Auto-validated from ${d.count} transactions`,
        }));

      if (rows.length === 0) return 0;

      const { error } = await supabase
        .from("attendance")
        .insert(rows.map((row) => withBusiness(row)));
      if (error) throw error;

      // Mirror the normal attendance path: auto-validated present days also
      // create any daily staff-allowance expense. Best-effort only.
      try {
        const { data: profileRow } = await supabase
          .from("user_profiles")
          .select(
            "id,email,username,display_name,full_name,role,permissions,active,branch_id,avatar_url,hire_date,notes,created_at",
          )
          .eq("id", employeeId)
          .maybeSingle();
        if (profileRow) {
          const { data: privateRows } = await supabase.rpc(
            "employee_private_profiles",
            {
              p_business_id: currentBusinessId(),
              p_user_id: employeeId,
            },
          );
          const profile = mapEmployee({
            ...profileRow,
            ...((Array.isArray(privateRows) ? privateRows[0] : null) || {}),
          });
          await Promise.all(
            rows.map((row) =>
              syncStaffAllowancesForAttendance({
                employee: profile,
                status: "present",
                date: row.date,
              }).catch(() => undefined)
            )
          );
        }
      } catch {
        // Allowance sync must never break the validation result.
      }

      return rows.length;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["attendance"] });
      qc.invalidateQueries({ queryKey: ["expenses"] });
    },
  });
}

/**
 * Called after a completed sale. Once the cashier reaches the minimum number
 * of transactions for today, mark today Present if it is still unmarked.
 * Days below the threshold stay untouched for manual attendance entry.
 */
/**
 * Count this person's sales for one day: the head count of rows stamped with
 * their id, plus rows stamped with another (or no) id whose name snapshot
 * belongs to them. Rows already counted by id are excluded, so no sale can be
 * counted twice and the threshold never trips early.
 */
export function countEmployeeSalesForDay(
  idCount: number,
  rows: { cashier_id?: string | null; cashier_name?: string | null }[],
  employeeId: string,
  employeeName: string,
): number {
  return (
    idCount +
    rows.filter(
      (row) =>
        String(row.cashier_id || "") !== employeeId &&
        samePerson(String(row.cashier_name || ""), employeeName),
    ).length
  );
}

export async function autoValidateAttendanceFromSales(opts: {
  employeeId?: string | null;
  employeeName: string;
}): Promise<boolean> {
  const employeeName = (opts.employeeName || "").trim();
  const employeeId = opts.employeeId;
  if (!employeeId) return false;
  const today = localISODate(new Date());

  const { data: existing } = await supabase
    .from("attendance")
    .select("id")
    .eq("employee_id", employeeId)
    .eq("date", today)
    .maybeSingle();
  if (existing?.id) return false;

  let q = supabase
    .from("sales")
    .select("id", { count: "exact", head: true })
    .eq("cashier_id", employeeId)
    .gte("created_at", new Date(`${today}T00:00:00`).toISOString())
    .lte("created_at", new Date(`${today}T23:59:59.999`).toISOString());
  const bid = currentBusinessId();
  if (bid) q = q.eq("business_id", bid);
  const { count: cashierCount, error } = await q;
  if (error) return false;

  // Sales stamped with another (or no) cashier id still belong to this person
  // when the name snapshot is theirs. Only that remainder has to be read, and
  // only when the id count alone cannot reach the threshold, so a normal day
  // costs one head request. The rows already counted by id are excluded, so a
  // sale is never counted twice.
  let count = cashierCount || 0;
  if (count < ATTENDANCE_AUTO_MIN_TRANSACTIONS && employeeName) {
    let nameQuery = supabase
      .from("sales")
      .select("cashier_id, cashier_name")
      .or(`cashier_id.is.null,cashier_id.neq.${employeeId}`)
      .gte("created_at", new Date(`${today}T00:00:00`).toISOString())
      .lte("created_at", new Date(`${today}T23:59:59.999`).toISOString());
    if (bid) nameQuery = nameQuery.eq("business_id", bid);
    const { data: namedRows } = await nameQuery;
    count = countEmployeeSalesForDay(
      count,
      (namedRows || []) as { cashier_id?: string | null; cashier_name?: string | null }[],
      employeeId,
      employeeName,
    );
  }
  if (count < ATTENDANCE_AUTO_MIN_TRANSACTIONS) return false;

  const { error: insertErr } = await supabase.from("attendance").insert(
    withBusiness({
      employee_id: employeeId,
      employee_name: employeeName,
      date: today,
      status: "present",
      hours: ATTENDANCE_META.present.hours,
      notes: `Auto-validated from ${count} transactions`,
    })
  );
  return !insertErr;
}

type UpsertAttendance = {
  id?: string;
  employeeId: string;
  employeeName: string;
  date: string;
  status: AttendanceStatus;
  hours?: number;
  clockIn?: string | null;
  clockOut?: string | null;
  notes?: string | null;
};

export function useUpsertAttendance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (a: UpsertAttendance) => {
      const payload: Record<string, unknown> = {
        employee_id: a.employeeId,
        employee_name: a.employeeName,
        date: a.date,
        status: a.status,
        hours: a.hours ?? ATTENDANCE_META[a.status].hours,
        clock_in: a.clockIn || null,
        clock_out: a.clockOut || null,
        notes: a.notes || null,
      };
      // Check if attendance for this day exists
      const bid = currentBusinessId();
      let existingQ = supabase
        .from("attendance")
        .select("id")
        .eq("employee_id", a.employeeId)
        .eq("date", a.date);
      if (bid) existingQ = existingQ.eq("business_id", bid);
      const { data: existing } = await existingQ.maybeSingle();

      let record: AttendanceRecord;
      if (existing?.id) {
        const { data, error } = await supabase
          .from("attendance")
          .update(payload)
          .eq("id", existing.id)
          .select()
          .single();
        if (error) throw error;
        record = mapAttendance(data);
      } else {
        const { data, error } = await supabase
          .from("attendance")
          .insert(withBusiness(payload))
          .select()
          .single();
        if (error) throw error;
        record = mapAttendance(data);
      }

      // Auto-create staff-allowance expenses for daily-payCycle allowances
      // when the day is marked Present or Half-day. Idempotent via the
      // AUTO_ALLOWANCE marker in the expense notes.
      if (a.status === "present" || a.status === "halfday") {
        try {
          const { data: profileRow } = await supabase
            .from("user_profiles")
            .select(
              "id,email,username,display_name,full_name,role,permissions,active,branch_id,avatar_url,hire_date,notes,created_at",
            )
            .eq("id", a.employeeId)
            .maybeSingle();
          if (profileRow) {
            const { data: privateRows } = await supabase.rpc(
              "employee_private_profiles",
              {
                p_business_id: currentBusinessId(),
                p_user_id: a.employeeId,
              },
            );
            const employee = mapEmployee({
              ...profileRow,
              ...((Array.isArray(privateRows) ? privateRows[0] : null) || {}),
            });
            await syncStaffAllowancesForAttendance({
              employee,
              status: a.status,
              date: a.date,
            });
          }
        } catch (err) {
          // Silent: allowance sync must never break attendance marking.
          if (import.meta.env.DEV) console.warn("staff-allowance sync failed:", err);
        }
      }

      return record;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["attendance"] });
      qc.invalidateQueries({ queryKey: ["expenses"] });
    },
  });
}

export function attendanceStats(records: AttendanceRecord[]) {
  const stats = {
    present: 0,
    absent: 0,
    halfday: 0,
    leave: 0,
    holiday: 0,
    totalHours: 0,
  };
  for (const r of records) {
    if (r.status === "present" || r.status === "absent" || r.status === "halfday" || r.status === "leave" || r.status === "holiday") {
      stats[r.status] += 1;
    }
    stats.totalHours += r.hours || 0;
  }
  return stats;
}

