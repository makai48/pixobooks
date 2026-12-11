import { useEffect, useId, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CloudUpload,
  DatabaseBackup,
  Download,
  Loader2,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import {
  backupAllToStorage,
  categoryRowCount,
  deleteBackup,
  downloadBackup,
  listBackups,
  restorableCategories,
  restoreBackup,
  type RestoreReport,
  type StoredBackup,
} from "@/lib/backup";
import { EXPORT_CATEGORIES, type ExportCategory } from "@/lib/export";
import { parseImportFile } from "@/lib/import";
import { markBackupDone } from "@/lib/onboarding";
import { useDialogA11y } from "@/lib/useDialogA11y";
import { formatBytes } from "@/lib/egress";
import { formatDateTime, toErrorMessage } from "@/lib/utils";
import type { ImportBackupActor } from "./ImportDataModal";

const CATEGORY_LABEL = new Map(EXPORT_CATEGORIES.map((c) => [c.key, c.label]));

function backupTitle(b: StoredBackup): string {
  return b.name.replace(/^pixobooks-full-/, "").replace(/\.json$/, "");
}

function backupWhen(b: StoredBackup): string {
  return b.createdAt ? formatDateTime(b.createdAt) : backupTitle(b);
}

/**
 * Cloud backups: list, download, restore and delete the files the backup job
 * writes to the private `backups` bucket.
 *
 * Storage policies scope everything to `<businessId>/`, so this panel can only
 * ever see the active business's own files. Restore reuses the import path -
 * it upserts by id and never deletes rows created after the backup.
 */
export default function BackupManager({ actor }: { actor?: ImportBackupActor }) {
  const qc = useQueryClient();
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  const [restoreTarget, setRestoreTarget] = useState<StoredBackup | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StoredBackup | null>(null);

  const backups = useQuery({
    queryKey: ["cloud_backups", businessId],
    queryFn: listBackups,
    enabled: !!businessId,
    staleTime: 30_000,
  });
  const list = backups.data ?? [];

  const create = useMutation({
    mutationFn: backupAllToStorage,
    onSuccess: (out) => {
      markBackupDone();
      toast.success(`Backup saved (${formatBytes(out.bytes)})`);
      void qc.invalidateQueries({ queryKey: ["cloud_backups"] });
    },
    onError: (err) => toast.error(toErrorMessage(err, "Backup failed")),
  });

  const remove = useMutation({
    mutationFn: deleteBackup,
    onSuccess: () => {
      toast.success("Backup deleted");
      setDeleteTarget(null);
      void qc.invalidateQueries({ queryKey: ["cloud_backups"] });
    },
    onError: (err) => toast.error(toErrorMessage(err, "Could not delete the backup")),
  });

  const totalBytes = list.reduce((s, b) => s + b.bytes, 0);

  return (
    <div className="data-panel">
      <div className="data-panel-head">
        <div className="data-panel-badge is-export">
          <CloudUpload className="h-4 w-4" />
        </div>
        <div className="data-panel-heading min-w-0 flex-1">
          <div className="data-panel-title">Cloud backups</div>
          <div className="data-panel-sub">
            {list.length
              ? `${list.length} file${list.length === 1 ? "" : "s"} · ${formatBytes(totalBytes)} in the private backups bucket`
              : "Timestamped full copies of this business, kept off the device"}
          </div>
        </div>
        <button
          type="button"
          onClick={() => create.mutate()}
          disabled={create.isPending || !businessId}
          className="btn btn-primary btn-sm shrink-0"
        >
          {create.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <DatabaseBackup className="h-3.5 w-3.5" />
          )}
          <span className="hidden sm:inline">{create.isPending ? "Backing up…" : "Back up now"}</span>
        </button>
      </div>

      {!businessId ? (
        <div className="data-panel-empty">Select a business to manage its backups.</div>
      ) : backups.isLoading ? (
        <div className="data-panel-empty">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading backups…
        </div>
      ) : backups.isError ? (
        <div className="picker-notice is-error">
          <span className="picker-notice-dot" />
          <span className="min-w-0">{toErrorMessage(backups.error, "Could not list backups.")}</span>
          <button type="button" className="btn btn-outline btn-sm ml-auto shrink-0" onClick={() => void backups.refetch()}>
            Try again
          </button>
        </div>
      ) : list.length === 0 ? (
        <div className="data-panel-empty">
          <DatabaseBackup className="h-4 w-4" />
          No cloud backups yet. “Back up now” creates the first one.
        </div>
      ) : (
        <div className="overflow-hidden rounded-md border border-line/60">
          {list.map((b) => (
            <div key={b.path} className="data-row flex-wrap gap-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12px] font-semibold md:text-[12.5px]" title={b.name}>
                  Full backup
                </div>
                <div className="mt-0.5 text-[10.5px] text-ink-mute md:text-[11px]">
                  {backupWhen(b)} · {formatBytes(b.bytes)}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  className="btn btn-outline btn-sm h-7 px-2 md:h-8 md:px-3"
                  aria-label={`Download backup ${backupWhen(b)}`}
                  title="Download"
                  onClick={() => void download(b)}
                >
                  <Download className="h-3.5 w-3.5" />
                  <span className="hidden md:inline">Download</span>
                </button>
                <button
                  type="button"
                  className="btn btn-outline btn-sm h-7 px-2 md:h-8 md:px-3"
                  aria-label={`Restore backup ${backupWhen(b)}`}
                  title="Restore"
                  onClick={() => setRestoreTarget(b)}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span className="hidden md:inline">Restore</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost-danger btn-sm h-7 px-2 md:h-8 md:px-3"
                  aria-label={`Delete backup ${backupWhen(b)}`}
                  title="Delete"
                  onClick={() => setDeleteTarget(b)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span className="hidden md:inline">Delete</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {restoreTarget && (
        <RestoreDialog
          backup={restoreTarget}
          actor={actor}
          onClose={() => setRestoreTarget(null)}
          onRestored={() => void qc.invalidateQueries()}
        />
      )}
      {deleteTarget && (
        <DeleteDialog
          backup={deleteTarget}
          busy={remove.isPending}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => remove.mutate(deleteTarget.path)}
        />
      )}
    </div>
  );
}

async function download(b: StoredBackup) {
  try {
    const blob = await downloadBackup(b.path);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = b.name;
    a.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    toast.error(toErrorMessage(err, "Download failed"));
  }
}

type Preview = {
  file: File;
  counts: Partial<Record<ExportCategory, number>>;
  categories: ExportCategory[];
};

function RestoreDialog({
  backup,
  actor,
  onClose,
  onRestored,
}: {
  backup: StoredBackup;
  actor?: ImportBackupActor;
  onClose: () => void;
  onRestored: () => void;
}) {
  const titleId = useId();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [selected, setSelected] = useState<Set<ExportCategory>>(new Set());
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ label: string; done: number; total: number; category: string } | null>(null);
  const [report, setReport] = useState<RestoreReport | null>(null);
  // Escape must not abandon a restore mid-write: the dialog stays until the
  // running loop reports. `onClose` is read through a ref by the hook, so this
  // closure always sees the current `running`.
  const panelRef = useDialogA11y<HTMLDivElement>(() => {
    if (!running) onClose();
  });

  // Read the file once: download, parse, count rows per category.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const blob = await downloadBackup(backup.path);
        const file = new File([blob], backup.name, { type: "application/json" });
        const payload = await parseImportFile(file);
        const categories = restorableCategories(payload);
        if (!categories.length) throw new Error("This backup has no restorable rows.");
        const counts: Partial<Record<ExportCategory, number>> = {};
        for (const c of categories) counts[c] = categoryRowCount(payload, c);
        if (cancelled) return;
        setPreview({ file, counts, categories });
        setSelected(new Set(categories));
      } catch (err) {
        if (!cancelled) setPreviewError(toErrorMessage(err, "Could not read the backup"));
      } finally {
        if (!cancelled) setPreviewLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [backup.path, backup.name]);

  const toggle = (c: ExportCategory) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(c)) next.delete(c);
      else next.add(c);
      return next;
    });

  const run = async () => {
    if (!preview || selected.size === 0) return;
    setRunning(true);
    setReport(null);
    try {
      const result = await restoreBackup({
        file: preview.file,
        categories: [...selected],
        actor,
        onProgress: (p) =>
          setProgress({
            label: CATEGORY_LABEL.get(p.category) || p.category,
            category: p.category,
            done: p.progress.rowsDone,
            total: p.progress.rowsTotal,
          }),
      });
      setReport(result);
      onRestored();
      if (result.errors === 0) {
        toast.success(`Restore finished — ${result.inserted} new, ${result.updated} updated`);
      } else {
        toast.warning(`Restore finished with ${result.errors} issue${result.errors === 1 ? "" : "s"}`);
      }
    } catch (err) {
      toast.error(toErrorMessage(err, "Restore failed"));
    } finally {
      setRunning(false);
      setProgress(null);
    }
  };

  const pct = progress && progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;

  return (
    <div className="st picker-root" onClick={running ? undefined : onClose}>
      <div className="picker-backdrop" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="picker-window is-wide"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="picker-head">
          <div className="picker-head-icon">
            <RotateCcw className="h-5 w-5" />
          </div>
          <div className="picker-head-copy">
            <div className="picker-eyebrow">CLOUD BACKUP</div>
            <div id={titleId} className="picker-title">Restore backup</div>
            <div className="picker-sub truncate" title={backup.name}>
              {backupWhen(backup)} · {formatBytes(backup.bytes)}
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={running}
            className="picker-close tap-target"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="picker-body" style={{ padding: "16px 20px", overflowY: "auto", flex: "1 1 auto" }}>
          {previewLoading ? (
            <div className="flex items-center gap-2 text-sm text-ink-mute">
              <Loader2 className="h-4 w-4 animate-spin" /> Reading the backup…
            </div>
          ) : previewError ? (
            <div className="picker-notice is-error">
              <span className="picker-notice-dot" />
              <span className="min-w-0">{previewError}</span>
            </div>
          ) : report ? (
            <div className="data-cat-list">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5 shrink-0 text-success" />
                <div className="text-sm">
                  <span className="font-semibold">Restore finished</span>
                  <span className="text-ink-mute">
                    {" "}
                    {report.inserted} new · {report.updated} updated · {report.errors} error
                    {report.errors === 1 ? "" : "s"}
                  </span>
                </div>
              </div>
              {report.results.some((r) => r.result.totalErrors > 0) && (
                <div className="rounded-md border border-warning/30 bg-warning/10 p-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-warning-ink">
                    <AlertTriangle className="h-3.5 w-3.5" /> Some rows were skipped
                  </div>
                  <ul className="mt-1 max-h-28 list-disc overflow-auto pl-5 text-xs text-ink-mute">
                    {report.results
                      .flatMap((r) => r.result.results.flatMap((t) => t.errors))
                      .slice(0, 15)
                      .map((e, i) => (
                        <li key={i}>{e}</li>
                      ))}
                  </ul>
                </div>
              )}
            </div>
          ) : running ? (
            <div className="data-cat-list">
              <div className="flex items-center gap-2 text-sm">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-ink-mute" />
                <span className="font-semibold">Restoring {progress?.label ?? "…"}</span>
              </div>
              <div className="h-2 overflow-hidden rounded bg-ink/10">
                <div
                  className="h-full bg-magenta-reg transition-all duration-200"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="text-xs tabular-nums text-ink-mute">
                {progress
                  ? `${progress.done.toLocaleString()} of ${progress.total.toLocaleString()} rows · ${progress.category}`
                  : "Starting…"}
              </div>
              <div className="field-hint">
                Keep this window open until it finishes. Each category is written through the
                same import path as a manual import.
              </div>
            </div>
          ) : preview ? (
            <div className="data-cat-list">
              <div className="picker-notice">
                <span className="picker-notice-dot" />
                <span>
                  Restore <strong>merges by id</strong>: rows from the backup come back and are
                  updated. Rows created after the backup are <strong>not deleted</strong>.
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] uppercase tracking-widest text-ink-mute">
                <span>{selected.size} of {preview.categories.length} categories</span>
                <span className="flex gap-2">
                  <button
                    type="button"
                    className="underline"
                    onClick={() => setSelected(new Set(preview.categories))}
                  >
                    All
                  </button>
                  <button type="button" className="underline" onClick={() => setSelected(new Set())}>
                    None
                  </button>
                </span>
              </div>
              {preview.categories.map((c) => (
                <label key={c} className="data-cat-row cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selected.has(c)}
                    onChange={() => toggle(c)}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-semibold">{CATEGORY_LABEL.get(c) || c}</div>
                    <div className="text-[11px] text-ink-mute">
                      {(preview.counts[c] || 0).toLocaleString()} rows
                    </div>
                  </div>
                </label>
              ))}
            </div>
          ) : null}
        </div>

        <div className="picker-foot">
          <div className="picker-foot-hint">
            {report ? "The lists refresh automatically." : "A restore never deletes existing data."}
          </div>
          {report ? (
            <button type="button" className="btn btn-primary h-11" onClick={onClose}>
              Done
            </button>
          ) : (
            <>
              <button type="button" className="btn btn-ghost h-11" onClick={onClose} disabled={running}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary h-11"
                onClick={() => void run()}
                disabled={running || !preview || selected.size === 0}
              >
                {running ? "Restoring…" : "Restore selected"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function DeleteDialog({
  backup,
  busy,
  onCancel,
  onConfirm,
}: {
  backup: StoredBackup;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const panelRef = useDialogA11y<HTMLDivElement>(onCancel);
  return (
    <div className="st picker-root" onClick={onCancel}>
      <div className="picker-backdrop" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="picker-window"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="picker-head">
          <div className="picker-head-icon">
            <Trash2 className="h-5 w-5" />
          </div>
          <div className="picker-head-copy">
            <div className="picker-eyebrow">CLOUD BACKUP</div>
            <div id={titleId} className="picker-title">Delete this backup?</div>
            <div className="picker-sub">
              {backupWhen(backup)} · {formatBytes(backup.bytes)}. This cannot be undone.
            </div>
          </div>
          <button onClick={onCancel} className="picker-close tap-target" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="picker-foot">
          <div className="picker-foot-hint">Download it first if you may need it later.</div>
          <button type="button" className="btn btn-ghost h-11" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-danger h-11" onClick={onConfirm} disabled={busy}>
            {busy ? "Deleting…" : "Delete backup"}
          </button>
        </div>
      </div>
    </div>
  );
}
