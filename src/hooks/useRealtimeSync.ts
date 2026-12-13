import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { supabase, freshClient } from "@/lib/supabase";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { mapItem, mapSale } from "@/lib/mappers";
import {
  applyRowDelta,
  debounce,
  mergePendingEvent,
  probeDecision,
  type PendingRow,
  type ProbeState,
  type RowEvent,
} from "@/lib/realtimeSync";
import { patchSalesCache } from "@/lib/salesCache";
import type { Item, Sale } from "@/types";

type ChangePayload = {
  eventType: "INSERT" | "UPDATE" | "DELETE";
  new: Record<string, unknown>;
  old: Record<string, unknown>;
};

/** How long a hidden tab may stay paused before lists are reconciled. */
const HIDDEN_RECONCILE_MS = 10 * 60_000;

/**
 * Keep the cache live from Realtime instead of polling.
 *
 * Mounted once by AppLayout. One channel per business carries small table
 * changes; sales are batched and patched into every cached sales list (one
 * row, not the whole table), and the few derived caches are refreshed on a
 * debounce.
 *
 * Fully optional: without a Realtime publication (or offline) no events
 * arrive and the app keeps working from its cache and mutation invalidation.
 * Nothing here throws into the UI.
 */
export function useRealtimeSync(): void {
  const qc = useQueryClient();
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden"
  );
  const [status, setStatus] = useState<string>("idle");
  /** Unique per effect run: a leaving channel must never be reused. */
  const channelRun = useRef(0);
  /** Status carried into a run: lets a watchdog recreate force a new run. */
  const statusRef = useRef<string>("idle");
  /** Times the watch effect has re-created a dead channel in this run. */
  const resubscribeAttempts = useRef(0);
  /** A throwaway client for a dead socket; null while the shared one is fine. */
  const retryClient = useRef<ReturnType<typeof freshClient> | null>(null);
  /** Last probe observation, shared across effect runs. */
  const lastSeen = useRef<ProbeState>({ businessId: null, at: null });
  const probeInFlight = useRef(false);
  const probeFailures = useRef(0);
  const hiddenAt = useRef<number | null>(
    typeof document !== "undefined" && document.visibilityState === "hidden"
      ? Date.now()
      : null
  );

  // A hidden tab costs nothing: no socket, no events, no re-renders. On return
  // the lists are reconciled once.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onChange = () => {
      const nowVisible = document.visibilityState !== "hidden";
      if (!nowVisible) {
        hiddenAt.current = Date.now();
      } else {
        const hiddenFor =
          hiddenAt.current === null ? 0 : Date.now() - hiddenAt.current;
        hiddenAt.current = null;
        // Events that arrived while hidden were missed (the socket is
        // paused). Sales catch up when stale - but only after a real absence:
        // an alt-tab of a few seconds must not re-download the feed.
        if (hiddenFor > 30_000) {
          void qc.refetchQueries({
            queryKey: ["sales"],
            type: "active",
            stale: true,
          });
        }
        // Events that arrived while hidden were missed. A long absence also
        // reconciles the catalog and held tickets, whose deletes cannot be
        // recovered from a change event.
        if (hiddenFor > HIDDEN_RECONCILE_MS) {
          // No mounted sales view means nothing was refetched: mark it stale
          // so the next mount reads the truth.
          void qc.invalidateQueries({ queryKey: ["sales"] });
          void qc.invalidateQueries({ queryKey: ["items"] });
          void qc.invalidateQueries({ queryKey: ["held_tickets"] });
        }
      }
      setVisible(nowVisible);
    };
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, [qc]);

  useEffect(() => {
    if (!businessId || !visible) return;
    // A new run starts unknown: a stale SUBSCRIBED from the previous channel
    // must not suppress the probe fallback.
    const isRecreate = statusRef.current === "recreating";
    if (isRecreate) {
      resubscribeAttempts.current = 0;
      setStatus("idle");
      statusRef.current = "idle";
      void qc.invalidateQueries({ queryKey: ["sales"] });
    } else {
      setStatus("idle");
    }

    // This run's channel is the only one allowed to report status or patch.
    let alive = true;
    const runId = ++channelRun.current;

    // Derived, small caches only. Never invalidate ["sales"] here - that is
    // the multi-megabyte feed this hook exists to stop re-downloading.
    const refreshDerived = debounce(() => {
      void qc.invalidateQueries({ queryKey: ["daily_balancing"] });
      void qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
      void qc.invalidateQueries({ queryKey: ["sale_payments"] });
    }, 2_000);

    const refreshHeldTickets = debounce(() => {
      void qc.invalidateQueries({ queryKey: ["held_tickets"] });
    }, 2_000);

    const refreshItems = debounce(() => {
      void qc.invalidateQueries({ queryKey: ["items"] });
    }, 2_000);

    const refreshNotifications = debounce(() => {
      void qc.invalidateQueries({ queryKey: ["notifications"] });
    }, 2_000);

    const onItem = (payload: ChangePayload) => {
      try {
        const event = payload.eventType as RowEvent;
        const row = event === "DELETE" ? payload.old : payload.new;
        if (!row?.id) return;
        if (event === "UPDATE") {
          // A stock or price change is one row - patch it instead of
          // re-downloading the whole catalog (images included).
          const item = mapItem(row) as Item;
          qc.setQueriesData<Item[] | undefined>(
            {
              predicate: (query) =>
                query.queryKey[0] === "items" &&
                query.queryKey[1] === businessId,
            },
            (list) => applyRowDelta(list, item, event)
          );
        } else {
          // A new or removed item changes ordering and filters: refresh.
          refreshItems();
        }
      } catch {
        // A malformed payload must never break the channel.
      }
    };

    // Coalesce events (a bulk import emits thousands) into one cache patch and
    // one re-render. 300 ms is still perceived as instant; the 1.5 s ceiling
    // stops a continuous stream from starving the patch.
    const pendingSales = new Map<string, PendingRow<Sale>>();
    const flushSales = debounce(
      () => {
        if (pendingSales.size === 0) return;
        const batch = new Map(pendingSales);
        pendingSales.clear();
        // A refetch started before this patch would overwrite it on arrival.
        // Scoped to this business: teardown must not abort another tenant's fetch.
        void qc.cancelQueries({ queryKey: ["sales", businessId] });
        patchSalesCache(qc, batch, businessId);
        // Even a sale outside every cached window changes the till and the
        // payment ledger, so the derived caches refresh for any real batch.
        refreshDerived();
      },
      300,
      1_500
    );

    const onSale = (payload: ChangePayload) => {
      try {
        const event = payload.eventType as RowEvent;
        const row = event === "DELETE" ? payload.old : payload.new;
        if (!row?.id) return;
        const sale = mapSale(row) as Sale;
        pendingSales.set(
          sale.id,
          mergePendingEvent(pendingSales.get(sale.id), { row: sale, event })
        );
        flushSales();
      } catch {
        // A malformed payload must never break the channel.
      }
    };

    const channel = (retryClient.current ?? supabase)
      .channel(`sync:${businessId}:${runId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "sales", filter: `business_id=eq.${businessId}` },
        (payload) => onSale(payload as unknown as ChangePayload)
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "held_tickets", filter: `business_id=eq.${businessId}` },
        () => refreshHeldTickets()
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "items", filter: `business_id=eq.${businessId}` },
        (payload) => onItem(payload as unknown as ChangePayload)
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notifications", filter: `business_id=eq.${businessId}` },
        () => refreshNotifications()
      )
      .subscribe((next) => {
        // A superseded channel's late callback must not clobber the status.
        if (!alive) return;
        setStatus(next);
        statusRef.current = next;
        if (next === "SUBSCRIBED") resubscribeAttempts.current = 0;
        // Readable from the console in production: __realtimeStatus
        if (typeof window !== "undefined") {
          (window as unknown as { __realtimeStatus?: string }).__realtimeStatus =
            next;
        }
        if (import.meta.env.DEV) console.info("[realtime]", next);
      });

    return () => {
      alive = false;
      // Do not drop a patch that is still waiting in the 300 ms window, and
      // do not drop the derived refresh it schedules.
      flushSales.flush();
      refreshDerived.flush();
      flushSales.cancel();
      refreshDerived.cancel();
      refreshHeldTickets.cancel();
      refreshItems.cancel();
      refreshNotifications.cancel();
      void (retryClient.current ?? supabase).removeChannel(channel);
    };
  }, [businessId, visible, qc]);

  // Watchdog: CHANNEL_ERROR / TIMED_OUT / CLOSED means the socket is dead and
  // will never recover on its own (the client has no reconnect call). Recreate
  // the channel on a fresh client so patches resume, and invalidate the feed
  // once - events in the gap are recovered by a read, not by replay.
  useEffect(() => {
    if (!businessId || !visible) return;
    if (status !== "CHANNEL_ERROR" && status !== "TIMED_OUT" && status !== "CLOSED") return;
    resubscribeAttempts.current += 1;
    if (resubscribeAttempts.current > 3) {
      // Give up on the socket; the probe below keeps the list honest.
      setStatus("idle");
      return;
    }
    if (!retryClient.current) retryClient.current = freshClient();
    const timer = setTimeout(() => {
      // A live channel that has since subscribed wins: only force a new run
      // when we are still watching a dead one.
      statusRef.current = "recreating";
      setStatus((current) =>
        current === "CHANNEL_ERROR" || current === "TIMED_OUT" || current === "CLOSED" || current === "idle"
          ? "recreating"
          : current,
      );
    }, 2_000);
    return () => clearTimeout(timer);
  }, [status, businessId, visible]);

  // Backstop: while the socket is not subscribed (offline, publication
  // missing, auth error) a ~200-byte probe notices a new sale and refreshes
  // the feed. It never runs alongside a healthy Realtime connection.
  useEffect(() => {
    if (!businessId || !visible || status === "SUBSCRIBED") return;
    let stopped = false;
    const probe = async () => {
      if (probeInFlight.current) return;
      probeInFlight.current = true;
      try {
        const { data } = await supabase
          .from("sales")
          .select("created_at")
          .eq("business_id", businessId)
          .order("created_at", { ascending: false })
          .limit(1);
        const newest = (data?.[0]?.created_at as string | undefined) ?? null;
        const decision = probeDecision(lastSeen.current, businessId, newest);
        // Capture the OLD baseline before anything is written: on a failed
        // refresh it is restored so the next probe retries.
        const previous = lastSeen.current;
        if (!stopped && decision.action === "refresh") {
          void qc.invalidateQueries({ queryKey: ["sales"] }).then(() => {
            if (stopped) return;
            // Only this business's visible queries matter; an inactive broken
            // query must not pin the baseline forever.
            const failed = qc
              .getQueryCache()
              .findAll({ queryKey: ["sales", businessId] })
              .some(
                (q) => q.getObserversCount() > 0 && q.state.status === "error"
              );
            if (failed) {
              probeFailures.current += 1;
              // Bounded retry: after three failures accept the baseline rather
              // than refetch the feed every 30 s forever.
              if (probeFailures.current < 3) {
                lastSeen.current = previous;
                return;
              }
            } else {
              probeFailures.current = 0;
            }
            lastSeen.current = decision.next;
          });
        } else if (!stopped) {
          lastSeen.current = decision.next;
          probeFailures.current = 0;
        }
      } catch {
        // Offline or blocked - the next tick retries.
      } finally {
        probeInFlight.current = false;
      }
    };
    void probe();
    const timer = setInterval(() => void probe(), 30_000);
    return () => {
      stopped = true;
      clearInterval(timer);
      // A probe that never settled must not disable the backstop forever.
      probeInFlight.current = false;
    };
  }, [businessId, status, qc, visible]);
}
