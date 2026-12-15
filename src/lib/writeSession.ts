import { supabase } from "./supabase";
import { toErrorMessage } from "./utils";

/** Default copy when a write reaches PostgREST without a valid session. */
export const SESSION_EXPIRED_MESSAGE =
  "Your session has expired. Sign in again, then retry.";

type ErrorLike = {
  code?: unknown;
  message?: unknown;
  details?: unknown;
  hint?: unknown;
};

function errorText(error: unknown): string {
  const e = (error ?? {}) as ErrorLike;
  return [e.message, e.details, e.hint, toErrorMessage(error, "")]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ");
}

/**
 * A Postgres `42501` whose hint names the `anon` role means PostgREST ran the
 * request without a signed-in session - not that the table needs a grant to
 * `anon`. Granting anon would be both useless (RLS has no anon policy) and
 * unsafe, so the app must ask the user to sign in again instead.
 */
export function isAnonPrivilegeError(error: unknown): boolean {
  const e = error as ErrorLike | null;
  if (e?.code !== "42501") return false;
  const text = errorText(error);
  return /permission denied/i.test(text) && /\bTO anon\b/i.test(text);
}

/**
 * Refuse to write without a real session.
 *
 * A stored session can be expired (or cleared) while the UI still shows the
 * cached profile, in which case every request silently runs as `anon`.
 * Refreshing up front either fixes it or fails with an actionable message
 * instead of Postgres' "GRANT ... TO anon" hint.
 */
export async function requireWriteSession(
  message: string = SESSION_EXPIRED_MESSAGE,
): Promise<void> {
  const { data, error } = await supabase.auth.getSession();
  let session = data.session;
  if (error || !session?.access_token) throw new Error(message);
  const expiresAtMs = session.expires_at ? session.expires_at * 1000 : null;
  if (expiresAtMs !== null && expiresAtMs <= Date.now() + 10_000) {
    const refreshed = await supabase.auth.refreshSession();
    session = refreshed.data.session;
    if (refreshed.error || !session?.access_token) throw new Error(message);
  }
}

/**
 * Turn a write failure into a message that says what the reader can do.
 *
 * The raw PostgREST hint is never shown: it suggests granting table access to
 * `anon`, which would be a security hole. A missing grant for `authenticated`
 * is an administrator task, and a row-level-security refusal is reported with
 * its real detail.
 */
/**
 * The `items.is_active` column ships in its own migration
 * (20261215000008). Until it is applied - or while PostgREST's schema
 * cache still predates it - reads fall back to "every item active" but a
 * deactivate/reactivate write fails with PGRST204 ("Could not find the
 * 'is_active' column of 'items' in the schema cache"). That is an
 * administrator task, not a user error, so it gets actionable copy
 * instead of the raw PostgREST text.
 */
export const ITEM_ACTIVE_FLAG_MISSING_MESSAGE =
  "The items.is_active column is missing from the deployed database. Apply migration 20261215000008_item_active_flag.sql in the SQL editor (its verdict row must print column_present = true), then reload the app. Until then items stay active and cannot be deactivated.";

export function isMissingActiveFlagError(error: unknown): boolean {
  const e = error as ErrorLike | null;
  if (!e) return false;
  const text = errorText(error);
  if (!text.includes("is_active")) return false;
  if (e.code === "PGRST204" || e.code === "42703") return true;
  return /could not find|does not exist|schema cache/i.test(text);
}

/**
 * A table/column that does not exist in the deployed schema yet
 * (migration not applied, or PostgREST cache predates it): PGRST205 for
 * a missing table, 42P01 from Postgres, 42703/PGRST204 for a column.
 * Used to degrade an OPTIONAL read source to its exact pre-migration
 * emptiness (e.g. channel_transfers before 20261215000011) instead of
 * letting one missing table fail the whole screen. Never use it to
 * swallow errors on a table the feature requires.
 */
export function isMissingRelationError(error: unknown, relation: string): boolean {
  const e = error as ErrorLike | null;
  if (!e) return false;
  const text = errorText(error);
  if (!text.includes(relation)) return false;
  if (e.code === "PGRST205" || e.code === "42P01" || e.code === "42703" || e.code === "PGRST204") {
    return true;
  }
  return /could not find|does not exist|schema cache/i.test(text);
}

export function explainWriteError(
  error: unknown,
  opts: { resource: string; action?: string; sessionMessage?: string },
): Error {
  const action = opts.action ?? "saved";
  if (isAnonPrivilegeError(error)) {
    return new Error(opts.sessionMessage ?? SESSION_EXPIRED_MESSAGE);
  }
  const detail = toErrorMessage(error, "unknown database error");
  const e = error as ErrorLike | null;
  if (e?.code === "42501" && /permission denied for table/i.test(detail)) {
    return new Error(
      `${opts.resource} could not be ${action}: your account lacks table write permission. Ask an administrator to apply the table privileges migration.`,
    );
  }
  return new Error(`${opts.resource} could not be ${action}: ${detail}`);
}
