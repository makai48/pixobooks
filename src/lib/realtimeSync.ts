/**
 * Realtime delta helpers.
 *
 * WHY THIS EXISTS
 * ---------------
 * Polling a large feed re-downloads every row to discover that one changed.
 * Realtime delivers only the changed row, so the cache is patched in place:
 * an INSERT prepends, an UPDATE replaces, a DELETE removes. These functions are
 * pure so the merge rules are unit-tested without a network or a database.
 *
 * The hooks in `useRealtimeSync` wire them to the Supabase channel; when the
 * channel is unavailable (offline, or the table is not in the publication) the
 * app simply keeps its previous polling/cache behaviour - nothing breaks.
 */

export type RowEvent = "INSERT" | "UPDATE" | "DELETE";

/**
 * Apply one changed row to a cached list.
 *
 * - INSERT: prepend when new, replace when the row is already known.
 * - UPDATE: replace in place; a row outside the cached window is NOT resurrected.
 * - DELETE: remove.
 * Returns the same array reference when nothing changed, so React Query's
 * structural sharing can skip a re-render.
 */
export function applyRowDelta<T extends { id: string }>(
  list: T[] | undefined,
  row: T,
  event: RowEvent
): T[] | undefined {
  if (!list) return list;
  const index = list.findIndex((r) => r.id === row.id);

  if (event === "DELETE") {
    return index === -1 ? list : list.filter((r) => r.id !== row.id);
  }
  if (index === -1) {
    return event === "UPDATE" ? list : [row, ...list];
  }
  if (list[index] === row) return list;
  const next = list.slice();
  next[index] = row;
  return next;
}

/** True for a React Query key that holds the sales list(s). */
export function isSalesQueryKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === "sales" && typeof queryKey[1] !== "undefined";
}

/**
 * Collapse a burst of events (bulk import, sync replay) into one call.
 * Returns a cancel function; the timer is cleared on unmount.
 */
export function debounce<A extends unknown[]>(
  fn: (...args: A) => void,
  waitMs: number
): ((...args: A) => void) & { cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: A | undefined;
  const run = () => {
    timer = undefined;
    const args = pending;
    pending = undefined;
    if (args) fn(...args);
  };
  const debounced = (...args: A) => {
    pending = args;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(run, waitMs);
  };
  debounced.cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  };
  return debounced;
}
