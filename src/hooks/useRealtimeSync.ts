import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { mapSale } from "@/lib/mappers";
import {
  applyRowDelta,
  debounce,
  isSalesQueryKey,
  type RowEvent,
} from "@/lib/realtimeSync";
import type { Sale } from "@/types";

type ChangePayload = {
  eventType: "INSERT" | "UPDATE" | "DELETE";
  new: Record<string, unknown>;
  old: Record<string, unknown>;
};

/**
 * Keep the cache live from Realtime instead of polling.
 *
 * Mounted once by AppLayout. One channel per business carries small table
 * changes; sales are patched into every cached sales list (one row, not the
 * whole table), and the few derived caches are refreshed on a debounce.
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

  // A hidden tab costs nothing: no socket, no events, no re-renders.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onChange = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  useEffect(() => {
    if (!businessId || !visible) return;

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

    const onSale = (payload: ChangePayload) => {
      try {
        const event = payload.eventType as RowEvent;
        const row = event === "DELETE" ? payload.old : payload.new;
        if (!row?.id) return;
        const sale = mapSale(row) as Sale;
        qc.setQueriesData<Sale[] | undefined>(
          {
            predicate: (query) => isSalesQueryKey(query.queryKey),
          },
          (list) => applyRowDelta(list, sale, event)
        );
        refreshDerived();
      } catch {
        // A malformed payload must never break the channel.
      }
    };

    const channel = supabase
      .channel(`sync:${businessId}`)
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
        () => refreshItems()
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notifications", filter: `business_id=eq.${businessId}` },
        () => refreshNotifications()
      )
      .subscribe();

    return () => {
      refreshDerived.cancel();
      refreshHeldTickets.cancel();
      refreshItems.cancel();
      refreshNotifications.cancel();
      void supabase.removeChannel(channel);
    };
  }, [businessId, visible, qc]);
}
