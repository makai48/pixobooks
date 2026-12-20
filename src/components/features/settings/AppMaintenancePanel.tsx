import { useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  Loader2,
  RefreshCw,
  Trash2,
  Wrench,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  clearAppCaches,
  hardRefreshApp,
  type CacheClearReport,
} from "@/lib/appMaintenance";
import { OfflineQueue } from "@/lib/offlineQueue";
import { toErrorMessage } from "@/lib/utils";

type Phase = "idle" | "running" | "done" | "error";

/**
 * Hidden maintenance drawer (Settings → Import & Backup).
 *
 * Low-frequency, high-consequence actions stay collapsed behind one
 * quiet disclosure so they never compete with day-to-day controls:
 *   • Hard refresh - re-download the app shell after an update.
 *   • Delete cached data - purge rebuildable caches only, with an
 *     inline confirmation that states exactly what is kept.
 * Nothing here deletes business data; the Wipe panel owns that.
 */
export default function AppMaintenancePanel() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [report, setReport] = useState<CacheClearReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingOps, setPendingOps] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Count unsynced queue entries when the confirmation opens, so the copy
  // can promise (truthfully) that they survive.
  useEffect(() => {
    if (!confirming) return;
    let live = true;
    OfflineQueue.getAll()
      .then((ops) => live && setPendingOps(ops.length))
      .catch(() => live && setPendingOps(null));
    return () => {
      live = false;
    };
  }, [confirming]);

  const openConfirm = () => {
    setReport(null);
    setError(null);
    setPhase("idle");
    setPendingOps(null);
    setConfirming(true);
  };

  const runClear = async () => {
    setPhase("running");
    setError(null);
    try {
      const result = await clearAppCaches();
      qc.clear();
      setReport(result);
      setPhase("done");
      setConfirming(false);
    } catch (err) {
      setError(toErrorMessage(err, "Cached data could not be cleared."));
      setPhase("error");
    }
  };

  const runRefresh = async () => {
    setRefreshing(true);
    await hardRefreshApp();
  };

  return (
    <div className="data-panel">
      <button
        type="button"
        className="data-panel-head w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded-md"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls="app-maintenance-body"
      >
        <div className="data-panel-badge is-export">
          <Wrench className="w-4 h-4" />
        </div>
        <div className="data-panel-heading flex-1">
          <div className="data-panel-title">App maintenance</div>
          <div className="data-panel-sub">
            Refresh the app shell or clear cached data. Collapsed on purpose
            — you rarely need it.
          </div>
        </div>
        <ChevronDown
          className={`w-4 h-4 shrink-0 text-ink-mute transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div id="app-maintenance-body" className="data-cat-list">
          <div className="flex flex-col gap-2 border-t pt-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-sm font-semibold">
                <RefreshCw className="w-3.5 h-3.5 text-ink-mute" aria-hidden="true" />
                Hard refresh
              </div>
              <div className="field-hint mt-0.5">
                Re-downloads the app after an update, bypassing the cached
                shell. Your data and sign-in stay.
              </div>
            </div>
            <button
              type="button"
              className="btn btn-outline btn-sm w-full shrink-0 sm:w-auto min-h-11 sm:min-h-0"
              onClick={() => void runRefresh()}
              disabled={refreshing}
            >
              {refreshing ? (
                <Loader2 className="icon animate-spin" style={{ width: 13, height: 13 }} />
              ) : (
                <RefreshCw className="icon" style={{ width: 13, height: 13 }} />
              )}
              {refreshing ? "Refreshing…" : "Refresh app"}
            </button>
          </div>

          <div className="flex flex-col gap-2 border-t pt-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-sm font-semibold">
                <Trash2 className="w-3.5 h-3.5 text-ink-mute" aria-hidden="true" />
                Delete cached data
              </div>
              <div className="field-hint mt-0.5">
                Clears the offline app shell, saved query snapshots and POS
                draft hints. They rebuild on the next load. Sign-in and
                unsynced transactions are kept.
              </div>
            </div>
            {!confirming && (
              <button
                type="button"
                className="btn btn-outline btn-sm w-full shrink-0 sm:w-auto min-h-11 sm:min-h-0"
                onClick={openConfirm}
                disabled={phase === "running"}
              >
                <Trash2 className="icon" style={{ width: 13, height: 13 }} />
                Delete cached data
              </button>
            )}
          </div>

          {confirming && (
            <div
              className="rounded-md border border-danger/30 bg-danger/5 p-3 space-y-2"
              role="group"
              aria-labelledby="cache-confirm-title"
            >
              <div id="cache-confirm-title" className="text-sm font-semibold text-danger">
                Clear cached data?
              </div>
              <div className="text-xs text-ink-soft">
                Removes the offline app shell and saved snapshots; the app
                reloads them from the server.
                {pendingOps != null && pendingOps > 0
                  ? ` ${pendingOps} unsynced transaction${pendingOps === 1 ? "" : "s"} stay in the offline queue and will still sync.`
                  : " Your sign-in stays."}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn btn-outline btn-sm flex-1 sm:flex-none min-h-11 sm:min-h-0"
                  onClick={() => setConfirming(false)}
                  disabled={phase === "running"}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm flex-1 sm:flex-none min-h-11 sm:min-h-0"
                  onClick={() => void runClear()}
                  disabled={phase === "running"}
                >
                  {phase === "running" ? "Clearing…" : "Yes, delete"}
                </button>
              </div>
            </div>
          )}

          {phase === "done" && report && (
            <div className="flex items-start gap-2 text-xs text-ink-soft" role="status">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-success" aria-hidden="true" />
              <span>
                Cached data cleared — {report.cacheBuckets} cache bucket
                {report.cacheBuckets === 1 ? "" : "s"}, {report.snapshots} saved
                snapshot{report.snapshots === 1 ? "" : "s"}
                {report.localKeys > 0
                  ? `, ${report.localKeys} local hint${report.localKeys === 1 ? "" : "s"}`
                  : ""}
                . Data reloads from the server.
              </span>
            </div>
          )}

          {phase === "error" && error && (
            <div className="picker-notice is-error" role="alert">
              <span className="picker-notice-dot" />
              <span>{error}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
