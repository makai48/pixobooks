/**
 * App-shell maintenance: refresh the cached app and clear cached data.
 *
 * Both actions are deliberately conservative about what they touch:
 *   • Cached data = the service-worker shell/route caches, the persisted
 *     React Query snapshots and the POS draft/resume hints. All of it is
 *     re-fetched from Supabase or rebuilt locally.
 *   • NEVER removed: the Supabase auth session (sign-in), the active
 *     business selection, or the IndexedDB offline queue (unsynced
 *     transactions). Deleting those would log people out or lose writes
 *     that never reached the server.
 */
import { clearPersistedSnapshots } from "./queryPersist";
import { POS_DRAFT_STORAGE_KEY } from "./posDraft";

/** sessionStorage hint written by Held Tickets before navigating to the POS. */
const RESUME_HINT_KEY = "pixobooks:resume";

export type CacheClearReport = {
  /** Service-worker cache buckets deleted. */
  cacheBuckets: number;
  /** Persisted React Query snapshots removed. */
  snapshots: number;
  /** Other known local cache keys removed (POS draft, resume hint). */
  localKeys: number;
};

async function deleteServiceWorkerCaches(): Promise<number> {
  if (typeof caches === "undefined") return 0;
  const names = await caches.keys();
  await Promise.all(names.map((name) => caches.delete(name)));
  return names.length;
}

/**
 * Clear every cache the app can rebuild itself, keeping identity and
 * unsynced work. Returns what was removed so the UI can report it.
 */
export async function clearAppCaches(): Promise<CacheClearReport> {
  const cacheBuckets = await deleteServiceWorkerCaches().catch(() => 0);
  const snapshots = clearPersistedSnapshots();
  let localKeys = 0;
  try {
    if (localStorage.getItem(POS_DRAFT_STORAGE_KEY) !== null) {
      localStorage.removeItem(POS_DRAFT_STORAGE_KEY);
      localKeys += 1;
    }
  } catch {
    // storage may be blocked; nothing else to clear
  }
  try {
    if (sessionStorage.getItem(RESUME_HINT_KEY) !== null) {
      sessionStorage.removeItem(RESUME_HINT_KEY);
      localKeys += 1;
    }
  } catch {
    // ignore
  }
  return { cacheBuckets, snapshots, localKeys };
}

/**
 * Hard refresh: drop the service worker and its caches, then reload so
 * the browser fetches the current app shell from the network. The worker
 * re-registers itself on the next load.
 */
export async function hardRefreshApp(
  reload: () => void = () => window.location.reload(),
): Promise<void> {
  try {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((r) => r.unregister()));
    }
  } catch {
    // unregistering is best-effort; the cache clear + reload still help
  }
  await deleteServiceWorkerCaches().catch(() => 0);
  reload();
}
