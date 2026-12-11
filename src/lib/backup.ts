import { supabase } from "@/lib/supabase";
import { buildExport, EXPORT_CATEGORIES, type ExportCategory } from "@/lib/export";
import {
  countImportRows,
  importData,
  parseImportFile,
  type ImportPayload,
  type ImportProgress,
  type ImportResult,
} from "@/lib/import";
import { currentBusinessId } from "@/lib/tenant";
import { toErrorMessage } from "@/lib/utils";

/**
 * Full off-site backup: builds every export category and uploads a single
 * timestamped JSON to the `backups` storage bucket (create it as private).
 * Call from Settings → Data or a nightly cron/edge function.
 */
export async function backupAllToStorage(): Promise<{ path: string; bytes: number }> {
  const businessId = currentBusinessId();
  if (!businessId) {
    throw new Error("Select a business before creating a backup.");
  }
  // Derived from the category list so a newly added dataset can never be
  // silently left out of the off-site backup.
  const cats: ExportCategory[] = EXPORT_CATEGORIES.map((c) => c.key);
  const payload: Record<string, unknown> = {
    exportedAt: new Date().toISOString(),
    app: "pixobooks",
    categories: {},
  };
  for (const c of cats) {
    try {
      (payload.categories as Record<string, unknown>)[c] = await buildExport(c);
    } catch (e) {
      (payload.categories as Record<string, unknown>)[c] = {
        error: toErrorMessage(e, "export failed"),
      };
    }
  }
  const body = JSON.stringify(payload);
  // Unique per run: same-day re-backups must not collide on one path.
  // (Collisions turn the upload into an UPDATE, which needs a separate
  // storage policy — see supabase/migrations/*_backups*.sql.)
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const path = `${businessId}/pixobooks-full-${stamp}.json`;
  const { error } = await supabase.storage
    .from("backups")
    .upload(path, new Blob([body], { type: "application/json" }), { upsert: false });
  if (error) {
    throw new Error(
      `Backup upload failed (${error.message || "storage error"}). ` +
        `Check the private "backups" bucket and its storage policies.`
    );
  }
  return { path, bytes: body.length };
}

export const BACKUP_BUCKET = "backups";

/** One file in the private bucket, already scoped to the active business. */
export type StoredBackup = {
  name: string;
  /** Full object path (`<businessId>/<name>`) for download/delete. */
  path: string;
  bytes: number;
  /** ISO timestamp of the upload, when Storage reports one. */
  createdAt: string | null;
};

/**
 * The business's backups, newest first.
 *
 * Objects live under `<businessId>/`, which is exactly what the storage
 * policies check, so an unprivileged member sees nothing and never another
 * shop's file. `list` is per folder, not recursive.
 */
export async function listBackups(): Promise<StoredBackup[]> {
  const businessId = currentBusinessId();
  if (!businessId) return [];
  const { data, error } = await supabase.storage.from(BACKUP_BUCKET).list(businessId, {
    limit: 200,
    sortBy: { column: "created_at", order: "desc" },
  });
  if (error) {
    throw new Error(toErrorMessage(error, "Could not list backups."));
  }
  return (data || [])
    .filter((o) => o.name.endsWith(".json"))
    .map((o) => ({
      name: o.name,
      path: `${businessId}/${o.name}`,
      bytes: Number((o.metadata as { size?: number } | null)?.size ?? 0),
      createdAt: o.created_at ?? o.updated_at ?? null,
    }))
    .sort((a, b) => (b.createdAt || b.name).localeCompare(a.createdAt || a.name));
}

export async function downloadBackup(path: string): Promise<Blob> {
  const { data, error } = await supabase.storage.from(BACKUP_BUCKET).download(path);
  if (error || !data) {
    throw new Error(toErrorMessage(error, "Could not download the backup."));
  }
  return data;
}

export async function deleteBackup(path: string): Promise<void> {
  const { error } = await supabase.storage.from(BACKUP_BUCKET).remove([path]);
  if (error) {
    throw new Error(toErrorMessage(error, "Could not delete the backup."));
  }
}

/**
 * Dependency-safe restore order: parents before the rows that reference them.
 * `receipts` is deliberately absent - the import maps it to the same
 * `sales` + `sale_payments` rows as `sales`, so restoring both would process
 * every sale twice. `statistics` is derived and not importable.
 */
export const RESTORE_ORDER: ExportCategory[] = [
  "inventory",
  "suppliers",
  "customers",
  "employees",
  "boms",
  "purchases",
  "sales",
  "loyalty",
  "expenses",
  "client_billing",
  "financial_statements",
  "audit",
];

/** Categories a backup can actually restore, in the order they run. */
export function restorableCategories(payload: ImportPayload): ExportCategory[] {
  return RESTORE_ORDER.filter((c) => categoryRowCount(payload, c) > 0);
}

export function categoryRowCount(payload: ImportPayload, category: ExportCategory): number {
  return countImportRows(payload, category);
}

export type RestoreActor = { id: string; name: string; role?: string };

export type RestoreProgress = {
  category: ExportCategory;
  index: number;
  total: number;
  progress: ImportProgress;
};

export type RestoreReport = {
  results: { category: ExportCategory; result: ImportResult }[];
  inserted: number;
  updated: number;
  errors: number;
  warnings: number;
};

/**
 * Restore selected categories from a backup file.
 *
 * Rows are upserted by id through the same `importData` path as the manual
 * import: the backup's rows come back and are updated, but rows created after
 * the backup are NOT deleted. Each category is independent, so one failure is
 * reported and the rest still run.
 */
export async function restoreBackup(opts: {
  file: File;
  categories: ExportCategory[];
  actor?: RestoreActor | null;
  onProgress?: (p: RestoreProgress) => void;
}): Promise<RestoreReport> {
  const payload = await parseImportFile(opts.file);
  const order = RESTORE_ORDER.filter((c) => opts.categories.includes(c));
  const report: RestoreReport = {
    results: [],
    inserted: 0,
    updated: 0,
    errors: 0,
    warnings: 0,
  };

  for (let i = 0; i < order.length; i++) {
    const category = order[i];
    if (countImportRows(payload, category) === 0) continue;
    try {
      const result = await importData(
        category,
        payload,
        opts.actor ?? undefined,
        (progress) =>
          opts.onProgress?.({ category, index: i, total: order.length, progress }),
        { keepOriginalDates: true },
      );
      report.results.push({ category, result });
      report.inserted += result.totalInserted;
      report.updated += result.totalUpdated;
      report.errors += result.totalErrors;
      report.warnings += result.totalWarnings;
    } catch (err) {
      // Keep the category in the report with the real reason, then continue.
      const message = toErrorMessage(err, "Restore failed");
      report.results.push({
        category,
        result: {
          category,
          results: [{ table: category, inserted: 0, updated: 0, errors: [message], warnings: [] }],
          totalInserted: 0,
          totalUpdated: 0,
          totalErrors: 1,
          totalWarnings: 0,
        },
      });
      report.errors += 1;
    }
  }
  return report;
}
