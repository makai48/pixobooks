import type { QueryClient } from "@tanstack/react-query";
import {
  applyRowBatch,
  changesForBranch,
  isSalesQueryKey,
  type PendingRow,
} from "@/lib/realtimeSync";
import type { Sale } from "@/types";

/**
 * Patch every cached sales list with a batch of changes.
 *
 * One place for both writers of the sales cache (Realtime events and the
 * checkout mutation), so a list is always patched with rows it can actually
 * show: the right business, the right branch, in the query's own order, and
 * never longer than its limit.
 *
 * Returns true when at least one list changed.
 */
export function patchSalesCache(
  qc: QueryClient,
  changes: ReadonlyMap<string, PendingRow<Sale>>,
  businessId?: string | null
): boolean {
  if (changes.size === 0) return false;
  let changed = false;

  for (const query of qc.getQueryCache().findAll({ queryKey: ["sales"] })) {
    if (!isSalesQueryKey(query.queryKey)) continue;
    // Never leak a row into another business's cached feed.
    if (businessId && query.queryKey[1] !== businessId) continue;

    const branchId = query.queryKey[3] as string | null | undefined;
    const current = query.state.data as Sale[] | undefined;

    // A sale that moved branch belongs to neither list's patch: the old list
    // still has it, the new one does not. Refetch both rather than leave a
    // ghost on one side and a missing row on the other.
    const cachedBranch = new Map(current?.map((s) => [s.id, s.branchId]));
    const moved = [...changes.values()].some((change) => {
      if (change.event === "DELETE" || !branchId) return false;
      if (cachedBranch.has(change.row.id)) {
        return cachedBranch.get(change.row.id) !== change.row.branchId;
      }
      // Only an UPDATE of an unseen row can mean "moved into this list";
      // an INSERT is simply a new row here.
      return change.event === "UPDATE" && change.row.branchId === branchId;
    });
    if (moved) {
      void qc.invalidateQueries({ queryKey: query.queryKey });
      continue;
    }

    const forList = changesForBranch(changes, branchId);
    if (forList.size === 0) continue;

    const merged = applyRowBatch(current, forList);
    if (!merged || merged === current) continue;

    // Mirror useSales: created_at desc, id asc, windowed to `limit`. Only an
    // insert can break the order (an update keeps its position), so the sort
    // runs just for those batches.
    const hasInsert = [...forList.values()].some(
      (change) => change.event === "INSERT"
    );
    let next = hasInsert
      ? [...merged].sort(
          (a, b) =>
            String(b.createdAt).localeCompare(String(a.createdAt)) ||
            a.id.localeCompare(b.id)
        )
      : merged;
    // A row that moved to another branch no longer belongs to this list.
    if (branchId) next = next.filter((sale) => sale.branchId === branchId);
    const limit = Number(query.queryKey[2]);
    if (Number.isFinite(limit) && limit > 0 && next.length > limit) {
      next = next.slice(0, limit);
    }

    qc.setQueryData(query.queryKey, next);
    changed = true;

    // A delete leaves a windowed list short (the server would have returned
    // one more row). Length is not a reliable signal - an insert in the same
    // batch can mask the hole - so any delete of a row we had cached refills.
    const cachedIds = new Set(current?.map((s) => s.id));
    const removedFromWindow = [...forList.values()].some(
      (change) => change.event === "DELETE" && cachedIds.has(change.row.id)
    );
    if (removedFromWindow && Number.isFinite(limit) && limit > 0) {
      void qc.invalidateQueries({ queryKey: query.queryKey });
    }
  }

  return changed;
}
