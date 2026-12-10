import { supabase } from "./supabase";

/**
 * Create the signed-in user's own `user_profiles` row if it does not exist.
 *
 * WHY THIS EXISTS IN THE APP, NOT A TRIGGER
 * ----------------------------------------
 * `user_profiles` had no INSERT policy, so any insert not made by the service
 * role was rejected. An earlier fix added an `on_auth_user_created` trigger,
 * but GoTrue runs that trigger inside the user-creation transaction — any error
 * in it aborts the whole signup with `500 "Database error saving new user"`.
 * A trigger also cannot be made schema-agnostic from the app, so it is safer
 * to let the app create the row, where we can read the real columns back
 * first and only write the ones that exist.
 *
 * Idempotent: safe to call on every sign-in.
 */
export async function ensureOwnProfile(user: { id: string; email?: string | null }) {
  if (!user?.id) return;

  const { data: existing, error: readErr } = await supabase
    .from("user_profiles")
    .select("id")
    .eq("id", user.id)
    .maybeSingle();

  // RLS or a transient failure — never block sign-in on this.
  if (readErr || existing) return;

  // Read one real row to learn the actual column set (the schema is not
  // available to us at build time).
  const { data: sample } = await supabase
    .from("user_profiles")
    .select("id,email,username,role,active,approval_status")
    .limit(1)
    .maybeSingle();
  const cols = sample ? Object.keys(sample) : ["id", "email", "username", "role"];

  const row: Record<string, unknown> = { id: user.id };
  if (cols.includes("email")) row.email = user.email || "";
  if (cols.includes("username")) row.username = (user.email || "user").split("@")[0];
  if (cols.includes("role")) row.role = "Staff";
  if (cols.includes("active")) row.active = true;
  if (cols.includes("approval_status")) row.approval_status = "approved";

  const { error } = await supabase.from("user_profiles").insert(row);
  if (error) {
    // Not fatal: the account exists, only the profile row is missing. The
    // admin's invite flow will create it.
    console.warn("[auth] could not create own profile:", error.message);
  }
}

export const authService = {
  /** data = onboarding metadata attached to the auth user (fanned out to profile + shop by trigger). */
  async sendOtp(email: string, data?: Record<string, unknown>) {
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: { shouldCreateUser: true, ...(data ? { data } : {}) },
    });
    if (error) throw error;
  },

  async verifyOtpAndSetPassword(
    email: string,
    token: string,
    password: string,
    username?: string,
    contact?: { displayName?: string; phone?: string }
  ) {
    const { data, error } = await supabase.auth.verifyOtp({
      email,
      token,
      type: "email",
    });
    if (error) throw error;

    // Display name + phone land in Supabase user metadata (visible in the
    // dashboard Users list) AND on user_profiles (via trigger + update below).
    // IMPORTANT: never clobber the invite-time username / display name unless
    // the caller explicitly supplied a new one. Blindly writing metadata here
    // used to overwrite user_profiles.username via the auth trigger — the
    // "user accounts kept losing their name / matched admin" bug.
    // display_name/full_name are only ever written here (invites set
    // username/role/permissions), so they can always be stored. username
    // stays conditional to preserve invite-time names (see above).
    const displayName =
      contact?.displayName?.trim() || username?.trim() || email.split("@")[0];
    const meta: Record<string, unknown> = {
      display_name: displayName,
      full_name: displayName,
    };
    if (username && username.trim()) meta.username = username.trim();
    if (contact?.phone) meta.phone = contact.phone;
    const payload: { password: string; data?: Record<string, unknown> } = {
      password,
      data: meta,
    };
    const { error: updErr } = await supabase.auth.updateUser(payload);
    if (updErr) throw updErr;
    return data.user;
  },

  /** Sign in through GoTrue; failed-password throttling belongs to Auth. */
  async signIn(email: string, password: string) {
    const trimmed = email.trim().toLowerCase();

    const { data, error } = await supabase.auth.signInWithPassword({
      email: trimmed,
      password,
    });

    if (error) throw error;
    // Success — make sure a profile row exists.
    if (data.user) {
      // Best-effort: a self-registered account has no invite to create its
      // profile row, so create it here. Never blocks sign-in on failure.
      await ensureOwnProfile({
        id: data.user.id,
        email: data.user.email ?? null,
      });
    }
    return data.user;
  },

  async signOut() {
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
  },
};
