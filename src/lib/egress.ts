/**
 * Egress policy and measurement.
 *
 * Two jobs:
 *  1. `POLL` - the only allowed polling cadences, so a new hook cannot quietly
 *     reintroduce a 5-second full-table poll. Anything larger than a screenful
 *     must be event-driven (realtime) or on-demand.
 *  2. A dev-only byte meter that records how much each Supabase endpoint
 *     actually returns, so an egress regression is visible immediately
 *     (console: `__egressSummary()`).
 */

/**
 * Cadence policy for `refetchInterval`, in milliseconds.
 * - `live`:    tiny, user-facing state (held tickets, approvals, resets).
 * - `normal`:  standard tables that change during the day.
 * - `catalog`: slow-changing configuration and registers.
 * - `off`:     do not poll - refresh after a mutation or a realtime event.
 * A query returning more than ~100 rows should use `off`.
 */
export const POLL = {
  live: 30_000,
  normal: 120_000,
  catalog: 300_000,
  off: false,
} as const;

export type EgressEntry = {
  /** Request path (origin removed) so pages and RPCs group together. */
  path: string;
  bytes: number;
  calls: number;
};

export type EgressMeter = {
  record(url: string, bytes: number): void;
  /** Largest first. */
  summary(): EgressEntry[];
  totalBytes(): number;
  reset(): void;
};

function pathOf(url: string): string {
  try {
    const u = new URL(url, "http://local");
    return u.pathname;
  } catch {
    return url;
  }
}

/**
 * Meter bookkeeping.
 *
 * Every entry counts calls; `bytes` is the measured payload size. A zero-byte
 * response (204/304) is a real call with no payload, so it counts as a call
 * without inflating the byte total.
 */
export function createEgressMeter(): EgressMeter {
  const byPath = new Map<string, EgressEntry>();
  return {
    record(url, bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return;
      const path = pathOf(url);
      const entry = byPath.get(path) || { path, bytes: 0, calls: 0 };
      entry.bytes += bytes;
      entry.calls += 1;
      byPath.set(path, entry);
    },
    summary() {
      // Copies: a caller must not be able to mutate the meter's state.
      return [...byPath.values()]
        .sort((a, b) => b.bytes - a.bytes)
        .map((entry) => ({ ...entry }));
    },
    totalBytes() {
      let total = 0;
      for (const e of byPath.values()) total += e.bytes;
      return total;
    },
    reset() {
      byPath.clear();
    },
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Wrap `fetch` to measure response sizes. Dev-only: never call it in
 * production. `match` limits measurement to the Supabase origin so Vite's own
 * assets do not drown the signal.
 *
 * Units: text/JSON is measured as the decoded payload (gzip responses usually
 * omit `content-length`, and mixing wire and payload sizes would be
 * misleading); binary bodies use `content-length`, which is their real size.
 * Installing twice returns the existing meter instead of nesting wrappers.
 */
const METERED = Symbol.for("pixobooks.egress");
/** Never buffer more than this from a response when measuring. */
const MAX_MEASURED_BYTES = 2 * 1024 * 1024;

/**
 * Count a body without ever buffering more than `cap` bytes.
 * Uses the stream reader so an endless body is cancelled, not awaited forever.
 */
async function measureBody(response: Response, cap: number): Promise<number> {
  const reader = response.body?.getReader();
  if (!reader) return (await response.arrayBuffer()).byteLength;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? 0;
      if (total >= cap) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
  return total;
}

export function installEgressMeter(opts?: {
  fetchImpl?: typeof fetch;
  match?: (url: string) => boolean;
}): EgressMeter {
  const already = (globalThis.fetch as typeof fetch & { [METERED]?: EgressMeter })[
    METERED
  ];
  if (already) return already;

  const meter = createEgressMeter();
  const base = opts?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const match = opts?.match ?? (() => true);

  const wrapped = (async (...args: Parameters<typeof fetch>) => {
    const response = await base(...args);
    try {
      const input = args[0];
      const url =
        typeof input === "string"
          ? input
          : input instanceof Request
            ? input.url
            : String(input);
      const method = (
        input instanceof Request
          ? input.method
          : (args[1] as RequestInit | undefined)?.method
      )?.toUpperCase();

      if (match(url) && method !== "HEAD") {
        const status = response.status;
        const type = response.headers.get("content-type") || "";
        if (status === 204 || status === 304) {
          meter.record(url, 0);
        } else if (/event-stream/i.test(type)) {
          // A stream never ends: reading it would buffer forever.
        } else {
          const length = Number(response.headers.get("content-length") || 0);
          if (Number.isFinite(length) && length > 0) {
            // The header is the true transferred size - no body read at all.
            meter.record(url, length);
          } else if (/json|text/i.test(type)) {
            // No length (chunked/gzip): measure a bounded clone in the
            // BACKGROUND so the caller is never delayed.
            void measureBody(response.clone(), MAX_MEASURED_BYTES)
              .then((bytes) => meter.record(url, bytes))
              .catch(() => undefined);
          }
        }
      }
    } catch {
      // Measurement must never break a request.
    }
    return response;
  }) as typeof fetch & { [METERED]?: EgressMeter };

  wrapped[METERED] = meter;
  globalThis.fetch = wrapped;

  return meter;
}
