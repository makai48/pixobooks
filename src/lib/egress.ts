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

export function createEgressMeter(): EgressMeter {
  const byPath = new Map<string, EgressEntry>();
  return {
    record(url, bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return;
      const path = pathOf(url);
      const entry = byPath.get(path) || { path, bytes: 0, calls: 0 };
      entry.bytes += bytes;
      entry.calls += 1;
      byPath.set(path, entry);
    },
    summary() {
      return [...byPath.values()].sort((a, b) => b.bytes - a.bytes);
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
 */
export function installEgressMeter(opts?: {
  fetchImpl?: typeof fetch;
  match?: (url: string) => boolean;
}): EgressMeter {
  const meter = createEgressMeter();
  const base = opts?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const match = opts?.match ?? (() => true);

  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    const response = await base(...args);
    try {
      const url =
        typeof args[0] === "string"
          ? args[0]
          : args[0] instanceof Request
            ? args[0].url
            : String(args[0]);
      if (match(url)) {
        const length = Number(response.headers.get("content-length") || 0);
        if (length > 0) {
          meter.record(url, length);
        } else if (
          /json|text/i.test(response.headers.get("content-type") || "")
        ) {
          // Gzip responses usually omit content-length; read a clone instead.
          const text = await response.clone().text();
          meter.record(url, new TextEncoder().encode(text).length);
        }
      }
    } catch {
      // Measurement must never break a request.
    }
    return response;
  };

  return meter;
}
