import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Contract tests for the identity-dedupe migration.
 *
 * The merge itself is verified against a real Postgres engine (PGlite) before
 * it ships; that harness is temporary. These assertions pin the promises the
 * app relies on so a later edit cannot quietly remove a guard:
 *   - one profile per normalised email (unique index),
 *   - emails are normalised on write (trigger),
 *   - deleting a profile re-points its history (trigger),
 *   - the two named accounts keep their full names,
 *   - the run ends with a verdict the operator can read.
 */
const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261207000002_identity_dedupe.sql"
  ),
  "utf8"
);

describe("identity dedupe migration", () => {
  it("groups identities by the normalised address", () => {
    expect(sql).toContain("lower(btrim(u.email))");
    expect(sql).toContain("lower(btrim(p.email))");
  });

  it("re-points attribution instead of deleting it", () => {
    expect(sql).toContain("create or replace function public.identity_repoint");
    expect(sql).toContain("public.identity_repoint(v_dup, v_keep");
    expect(sql).toContain("before delete on public.user_profiles");
  });

  it("makes a second profile for one email impossible", () => {
    expect(sql).toContain(
      "create unique index if not exists user_profiles_email_normalized_key"
    );
    expect(sql).toContain(
      "on public.user_profiles (lower(btrim(email)))"
    );
  });

  it("normalises the address on write", () => {
    expect(sql).toContain("before insert or update of email on public.user_profiles");
    expect(sql).toContain("new.email := lower(btrim(new.email));");
  });

  it("pins the two named accounts to their full names", () => {
    expect(sql).toContain("'me.sharon03@gmail.com', 'Sharon Batamuliza'");
    expect(sql).toContain(
      "'sheillahkukunda21@gmail.com', 'Sheillah Kukundakwe'"
    );
  });

  it("ends with a readable verdict and a safe dry run", () => {
    expect(sql).toContain("select * from public.identity_dedupe(false);");
    expect(sql).toContain("as duplicate_emails");
    expect(sql).toContain("p_dry_run boolean default false");
  });
});
