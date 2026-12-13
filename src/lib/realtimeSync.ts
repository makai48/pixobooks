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
 * A polled row is stale when it differs from the cached row.
 *
 * Two different code paths write a cached list - the REST fetch (explicit
 * columns) and the Realtime patch (the full row from the WAL) - and without
 * this check `setQueryData` replaces the array even when the values are
 * identical, re-rendering the whole screen for a no-op heartbeat.
 */
export function rowsEqual<T extends Record<string, unknown>>(a: T, b: T): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((k) => Object.is(a[k], b[k]));
}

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
  if (list[index] === row || rowsEqual(list[index] as unknown as Record<string, unknown>, row as unknown as Record<string, unknown>)) return list;
  const next = list.slice();
  next[index] = row;
  return next;
}

/** True for a React Query key that holds the sales list(s). */
export function isSalesQueryKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === "sales" && typeof queryKey[1] !== "undefined";
}

/** Last probe observation per business. `at: ""` means "known empty". */
export type ProbeState = { businessId: string | null; at: string | null };

/**
 * Decide what a cheap change-probe should do.
 *
 * The probe reads only the newest `created_at` (~200 bytes). It never
 * refreshes on the first observation (that is just a baseline - the page's own
 * fetch already has the data), and only refreshes when the newest row actually
 * changed. An empty table baselines to `""`, so the FIRST sale afterwards is
 * still detected.
 */
export function probeDecision(
  prev: ProbeState,
  businessId: string,
  newest: string | null
): { action: "baseline" | "refresh" | "idle"; next: ProbeState } {
  if (prev.businessId !== businessId || prev.at === null) {
    return { action: "baseline", next: { businessId, at: newest ?? "" } };
  }
  if (newest) {
    return newest !== prev.at
      ? { action: "refresh", next: { businessId, at: newest } }
      : { action: "idle", next: prev };
  }
  // The feed became empty: refresh once, then settle on the empty baseline.
  return prev.at === ""
    ? { action: "idle", next: prev }
    : { action: "refresh", next: { businessId, at: "" } };
}

/** One changed row waiting to be merged. */
export type PendingRow<T> = { row: T; event: RowEvent };

/**
 * Fold a newer event for the same row into the pending one.
 *
 * A row inserted and then updated within one batch must stay an INSERT: the
 * batch merge only adds rows on INSERT, so collapsing it to UPDATE would drop
 * a brand-new row. A later DELETE always wins.
 */
export function mergePendingEvent<T>(
  prev: PendingRow<T> | undefined,
  next: PendingRow<T>
): PendingRow<T> {
  if (!prev) return next;
  if (prev.event === "INSERT" && next.event === "UPDATE") {
    return { row: next.row, event: "INSERT" };
  }
  return next;
}

/**
 * Keep only the changes a branch-filtered list can show.
 *
 * A cached `["sales", business, limit, branchId]` list must never receive a
 * sale from another branch - and the server query is `.eq("branch_id", ...)`,
 * so a sale with no branch is not in that list either. React Query would
 * otherwise treat the list as freshly updated and skip the refetch that would
 * have corrected it. An unfiltered list accepts everything.
 */
export function changesForBranch<T extends { branchId?: string | null }>(
  changes: ReadonlyMap<string, PendingRow<T>>,
  branchId: string | null | undefined
): ReadonlyMap<string, PendingRow<T>> {
  if (!branchId) return changes;
  const filtered = new Map<string, PendingRow<T>>();
  for (const [id, change] of changes) {
    // A delete only carries the primary key, so it cannot be branch-checked -
    // and removal by id is harmless in a list that never had the row.
    if (change.event === "DELETE" || change.row.branchId === branchId) {
      filtered.set(id, change);
    }
  }
  return filtered;
}

/**
 * Apply a batch of changes in one pass: O(list + changes) and one new array,
 * instead of one array copy and one render per event. A bulk import of
 * thousands of rows therefore costs one re-render, not thousands.
 */
export function applyRowBatch<T extends { id: string }>(
  list: T[] | undefined,
  changes: ReadonlyMap<string, PendingRow<T>>
): T[] | undefined {
  if (!list || changes.size === 0) return list;
  const index = new Map<string, number[]>();
  list.forEach((row, i) => {
    const at = index.get(row.id);
    if (at) at.push(i);
    else index.set(row.id, [i]);
  });

  const next = list.slice();
  const removed = new Set<number>();
  const added: T[] = [];
  let dirty = false;

  for (const [id, change] of changes) {
    const positions = index.get(id);
    if (change.event === "DELETE") {
      if (positions) {
        // Every copy, like applyRowDelta - the two merge paths must agree.
        for (const i of positions) removed.add(i);
        dirty = true;
      }
      continue;
    }
    if (positions) {
      for (const i of positions) {
        if (next[i] !== change.row && !rowsEqual(next[i] as unknown as Record<string, unknown>, change.row as unknown as Record<string, unknown>)) {
          next[i] = change.row;
          dirty = true;
        }
      }
    } else if (change.event === "INSERT") {
      added.push(change.row);
      dirty = true;
    }
  }

  if (!dirty) return list;
  const kept = next.filter((_, i) => !removed.has(i));
  // Newest first: events arrive oldest -> newest within a batch.
  return added.length ? [...added.reverse(), ...kept] : kept;
}

/**
 * Collapse a burst of events (bulk import, sync replay) into one call.
 *
 * `maxWaitMs` bounds the delay: a continuous stream can no longer starve the
 * call forever. Returns a cancel function; timers are cleared on unmount.
 */
export function debounce<A extends unknown[]>(
  fn: (...args: A) => void,
  waitMs: number,
  maxWaitMs = 0
): ((...args: A) => void) & { cancel: () => void; flush: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let pending: A | undefined;

  const run = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
    timer = undefined;
    maxTimer = undefined;
    const args = pending;
    pending = undefined;
    if (args) fn(...args);
  };

  const debounced = (...args: A) => {
    pending = args;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(run, waitMs);
    if (maxWaitMs > 0 && maxTimer === undefined) {
      maxTimer = setTimeout(run, maxWaitMs);
    }
  };

  debounced.cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
    timer = undefined;
    maxTimer = undefined;
    pending = undefined;
  };

  /** Run the pending call now (used when an effect is being torn down). */
  debounced.flush = () => {
    if (pending !== undefined) run();
  };

  return debounced;
}
