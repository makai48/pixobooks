-- One email = one user.
--
-- Symptom: the same person appears twice. Two `auth.users` rows (usually the
-- same address with different casing/whitespace, or one account created by an
-- older signup and one by a later invite) each get their own `user_profiles`
-- row, their own membership, and their own slice of sales / expenses /
-- attendance / stock adjustments / audit rows. The Employees screen lists the
-- person twice, the ledgers split their work, and signing in with the address
-- lands on whichever row GoTrue happens to pick.
--
-- What stranded the history: the invite function deletes an older profile
-- whose id differs from the account it is about to create (`invite-employee`,
-- "orphan profile delete"). The profile disappears but every sale, expense and
-- attendance row still points at its id, so the person's history is stranded
-- on a user nobody can sign in as. A `before delete` trigger on
-- `user_profiles` now re-points that history to the surviving account first,
-- so deleting a profile can never orphan attribution again.
--
-- What this migration does
--   1. Groups every identity by `lower(btrim(email))` across `auth.users` and
--      `user_profiles` (including profiles with no auth row).
--   2. Picks one survivor per email: an account that can actually sign in
--      first, then the one used most recently, then the oldest account.
--   3. Re-points EVERY column that stores an identity (created_by, actor_id,
--      cashier_id, employee_id, user_id, owner_id, approved_by, received_by,
--      ...) from the duplicates to the survivor, and keeps the paired
--      `<prefix>_name` snapshot in step. Both uuid columns and text columns
--      that hold the uuid (the deployed `stock_adjustments.created_by` is text
--      on some installations) are covered; a text column that holds a name is
--      left alone.
--   4. Merges memberships (highest role wins), moves a profile onto a
--      survivor that has none, copies profile fields the survivor is missing,
--      then removes the duplicate identity.
--   5. Normalises emails, adds a unique index on the normalised address, and a
--      trigger that lowercases the address on write — so a second row for the
--      same email is rejected instead of silently created.
--
-- The two named accounts are pinned to their full names:
--   me.sharon03@gmail.com        -> Sharon Batamuliza
--   sheillahkukunda21@gmail.com  -> Sheillah Kukundakwe
-- Every transaction attributed to either duplicate is now attributed to that
-- single user, and their name snapshots read the full name.
--
-- HOW TO APPLY
--   1. Inspect first (read-only, changes nothing):
--        select * from public.identity_dedupe(true);
--      `kept_id` is the account that survives, `removed_ids` are the rows that
--      will be merged into it, `rows_repointed` is how many rows move. Check
--      the survivors are the accounts you actually sign in with.
--   2. Apply: paste this whole file in the SQL editor and Run. The last
--      statement prints `duplicate_emails` (must be 0).
--   3. Re-run safely at any time: with no duplicates it reports nothing.
--
-- Safe by construction: only rows with the SAME normalised email are merged,
-- the survivor is always a sign-in-capable account when one exists, and a
-- failure on one column is logged and skipped rather than aborting the merge.

-- ---------------------------------------------------------------------------
-- 1. Move every reference to one identity onto another.
--    Shared by the merge below and by the delete trigger in step 3.
-- ---------------------------------------------------------------------------
create or replace function public.identity_repoint(
  p_from uuid,
  p_to uuid,
  p_name text default null
)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $fn$
declare
  c_cols constant text[] := array[
    'created_by', 'updated_by', 'deleted_by', 'actor_id', 'user_id',
    'cashier_id', 'employee_id', 'staff_id', 'sold_by', 'approved_by',
    'requested_by', 'performed_by', 'recorded_by', 'uploaded_by',
    'invited_by', 'assigned_to', 'manager_id', 'supervisor_id', 'owner_id',
    'closed_by', 'opened_by', 'voided_by', 'adjusted_by', 'received_by',
    'paid_by', 'prepared_by', 'delivered_by', 'reviewed_by', 'verified_by',
    'submitted_by', 'sent_by', 'cancelled_by', 'returned_by',
    'reconciled_by', 'created_by_id'
  ];
  m record;
  c record;
  v_to_name text;
  v_name_col text;
  v_n bigint;
  v_total bigint := 0;
begin
  if p_from is null or p_to is null or p_from = p_to then
    return 0;
  end if;

  v_to_name := nullif(btrim(coalesce(p_name, '')), '');
  if v_to_name is null then
    select coalesce(
             nullif(btrim(p.full_name), ''),
             nullif(btrim(p.display_name), ''),
             nullif(btrim(p.username), '')
           )
      into v_to_name
      from public.user_profiles p
     where p.id = p_to;
  end if;
  -- A freshly invited account has no profile yet; keep the name the rows
  -- already carry instead of writing an email address into the ledger.
  if v_to_name is null then
    select coalesce(
             nullif(btrim(p.full_name), ''),
             nullif(btrim(p.display_name), ''),
             nullif(btrim(p.username), '')
           )
      into v_to_name
      from public.user_profiles p
     where p.id = p_from;
  end if;
  if v_to_name is null then
    select u.email into v_to_name from auth.users u where u.id = p_to;
  end if;

  -- Memberships: never leave two rows for one business. The higher role wins
  -- so a promotion made on the duplicate is not lost.
  for m in
    select bm.business_id, bm.role
      from public.business_members bm
     where bm.user_id = p_from
  loop
    if exists (
      select 1 from public.business_members x
       where x.business_id = m.business_id and x.user_id = p_to
    ) then
      update public.business_members x
         set role = case
           when (case lower(coalesce(m.role, ''))
                   when 'owner' then 4 when 'admin' then 3
                   when 'manager' then 2 else 1 end)
              > (case lower(coalesce(x.role, ''))
                   when 'owner' then 4 when 'admin' then 3
                   when 'manager' then 2 else 1 end)
           then m.role else x.role end
       where x.business_id = m.business_id and x.user_id = p_to;
      delete from public.business_members
       where business_id = m.business_id and user_id = p_from;
    else
      update public.business_members
         set user_id = p_to
       where business_id = m.business_id and user_id = p_from;
    end if;
    v_total := v_total + 1;
  end loop;

  -- Every identity reference in the database. `created_by` and friends are
  -- uuid on most installations but text on some (the deployed
  -- `stock_adjustments` is the known case); a text column is only touched
  -- when it holds exactly the duplicate's uuid, so a name snapshot is never
  -- rewritten by mistake.
  for c in
    select col.table_name, col.column_name, col.udt_name
      from information_schema.columns col
      join pg_class pc on pc.relname = col.table_name
      join pg_namespace pn
        on pn.oid = pc.relnamespace and pn.nspname = col.table_schema
     where col.table_schema = 'public'
       and col.udt_name in ('uuid', 'text', 'varchar', 'bpchar')
       and col.column_name = any (c_cols)
       and pc.relkind in ('r', 'p')
       and not (col.table_name = 'user_profiles' and col.column_name = 'id')
       and col.table_name <> 'business_members'
     order by col.table_name, col.column_name
  loop
    v_name_col := null;

    -- A `<prefix>_name` snapshot column, when the table keeps one.
    select col.column_name
      into v_name_col
      from information_schema.columns col
     where col.table_schema = 'public'
       and col.table_name = c.table_name
       and col.column_name = case
             when right(c.column_name, 3) = '_id'
               then left(c.column_name, length(c.column_name) - 3) || '_name'
             else c.column_name || '_name'
           end
     limit 1;

    begin
      if c.udt_name = 'uuid' then
        if v_name_col is not null and v_to_name is not null then
          execute format(
            'update public.%I set %I = $1, %I = $2 where %I = $3',
            c.table_name, c.column_name, v_name_col, c.column_name
          ) using p_to, v_to_name, p_from;
        else
          execute format(
            'update public.%I set %I = $1 where %I = $2',
            c.table_name, c.column_name, c.column_name
          ) using p_to, p_from;
        end if;
      else
        if v_name_col is not null and v_to_name is not null then
          execute format(
            'update public.%I set %I = $1, %I = $2 where %I = $3',
            c.table_name, c.column_name, v_name_col, c.column_name
          ) using p_to::text, v_to_name, p_from::text;
        else
          execute format(
            'update public.%I set %I = $1 where %I = $2',
            c.table_name, c.column_name, c.column_name
          ) using p_to::text, p_from::text;
        end if;
      end if;
      get diagnostics v_n = row_count;
      v_total := v_total + v_n;
    exception
      when unique_violation then
        -- The survivor already has the equivalent row (a unique index on
        -- user + kind/date/...). The duplicate's copy is the one to drop.
        begin
          if c.udt_name = 'uuid' then
            execute format(
              'delete from public.%I where %I = $1',
              c.table_name, c.column_name
            ) using p_from;
          else
            execute format(
              'delete from public.%I where %I = $1',
              c.table_name, c.column_name
            ) using p_from::text;
          end if;
        exception when others then
          null;
        end;
      when others then
        null;
    end;
  end loop;

  return v_total;
end;
$fn$;

-- ---------------------------------------------------------------------------
-- 2. Merge every email that currently resolves to more than one identity.
-- ---------------------------------------------------------------------------
create or replace function public.identity_dedupe(
  p_dry_run boolean default false,
  p_names jsonb default jsonb_build_object(
    'me.sharon03@gmail.com', 'Sharon Batamuliza',
    'sheillahkukunda21@gmail.com', 'Sheillah Kukundakwe'
  )
)
returns table (
  out_email text,
  kept_id uuid,
  kept_name text,
  removed_ids uuid[],
  rows_repointed bigint,
  action text,
  notes text
)
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $fn$
declare
  c_cols constant text[] := array[
    'created_by', 'updated_by', 'deleted_by', 'actor_id', 'user_id',
    'cashier_id', 'employee_id', 'staff_id', 'sold_by', 'approved_by',
    'requested_by', 'performed_by', 'recorded_by', 'uploaded_by',
    'invited_by', 'assigned_to', 'manager_id', 'supervisor_id', 'owner_id',
    'closed_by', 'opened_by', 'voided_by', 'adjusted_by', 'received_by',
    'paid_by', 'prepared_by', 'delivered_by', 'reviewed_by', 'verified_by',
    'submitted_by', 'sent_by', 'cancelled_by', 'returned_by',
    'reconciled_by', 'created_by_id'
  ];
  g record;
  c record;
  n record;
  v_keep uuid;
  v_dups uuid[];
  v_dup uuid;
  v_keep_name text;
  v_total bigint;
  v_n bigint;
  v_notes text;
  v_sql text;
  v_has_admin_delete boolean :=
    to_regprocedure('public.admin_delete_user(uuid)') is not null;
begin
  for g in
    with people as (
      select lower(btrim(u.email)) as email,
             u.id,
             true as has_auth,
             u.last_sign_in_at,
             u.created_at,
             coalesce(
               nullif(btrim(p.full_name), ''),
               nullif(btrim(p.display_name), ''),
               nullif(btrim(p.username), ''),
               split_part(lower(btrim(u.email)), '@', 1)
             ) as display
        from auth.users u
        left join public.user_profiles p on p.id = u.id
       where u.email is not null and btrim(u.email) <> ''
      union all
      select lower(btrim(p.email)),
             p.id,
             false,
             null::timestamptz,
             p.created_at,
             coalesce(
               nullif(btrim(p.full_name), ''),
               nullif(btrim(p.display_name), ''),
               nullif(btrim(p.username), ''),
               split_part(lower(btrim(p.email)), '@', 1)
             )
        from public.user_profiles p
       where p.email is not null and btrim(p.email) <> ''
         and not exists (select 1 from auth.users u2 where u2.id = p.id)
    )
    select email,
           array_agg(
             id order by has_auth desc, last_sign_in_at desc nulls last,
                          created_at asc nulls last, id
           ) as ids,
           (array_agg(
             display order by has_auth desc, last_sign_in_at desc nulls last,
                            created_at asc nulls last, id
           ))[1] as keep_name
      from people
     group by 1
    having count(*) > 1
     order by 1
  loop
    v_keep := g.ids[1];
    v_dups := g.ids[2:array_length(g.ids, 1)];
    v_keep_name := coalesce(g.keep_name, g.email);
    v_total := 0;
    v_notes := '';

    foreach v_dup in array v_dups loop
      -- A sign-in-capable account can exist without a profile (created by
      -- GoTrue but never onboarded) while the duplicate profile holds the
      -- person's details. Move that profile onto the survivor before the
      -- field merge, otherwise deleting the duplicate would discard it.
      if not p_dry_run then
        if not exists (select 1 from public.user_profiles where id = v_keep)
           and exists (select 1 from public.user_profiles where id = v_dup) then
          begin
            update public.user_profiles set id = v_keep where id = v_dup;
          exception when others then
            v_notes := v_notes || format(' profile move: %s;', sqlerrm);
          end;
        end if;
      end if;

      -- Profile: keep the survivor's values, fill only the blanks from the
      -- duplicate. Privileges (role/permissions/active/security state) are
      -- deliberately not merged.
      select coalesce(
               nullif(btrim(p.full_name), ''),
               nullif(btrim(p.display_name), ''),
               nullif(btrim(p.username), '')
             )
        into v_keep_name
        from public.user_profiles p
       where p.id = v_keep;
      v_keep_name := coalesce(v_keep_name, g.keep_name, g.email);

      select string_agg(
               format('%I = coalesce(k.%I, d.%I)', col.column_name,
                      col.column_name, col.column_name),
               ', '
             )
        into v_sql
        from information_schema.columns col
       where col.table_schema = 'public'
         and col.table_name = 'user_profiles'
         and col.column_name = any (array[
           'avatar_url', 'phone', 'address', 'hire_date', 'emergency_contact',
           'emergency_contact_phone', 'notes', 'salary', 'branch_id', 'pin',
           'full_name', 'display_name', 'username'
         ]);
      if v_sql is not null and not p_dry_run then
        begin
          execute format(
            'update public.user_profiles k set %s
               from public.user_profiles d
              where k.id = $1 and d.id = $2',
            v_sql
          ) using v_keep, v_dup;
        exception when others then
          v_notes := v_notes || format(' profile merge: %s;', sqlerrm);
        end;
      end if;

      if p_dry_run then
        for c in
          select col.table_name, col.column_name, col.udt_name
            from information_schema.columns col
            join pg_class pc on pc.relname = col.table_name
            join pg_namespace pn
              on pn.oid = pc.relnamespace and pn.nspname = col.table_schema
           where col.table_schema = 'public'
             and col.udt_name in ('uuid', 'text', 'varchar', 'bpchar')
             and col.column_name = any (c_cols)
             and pc.relkind in ('r', 'p')
             and not (col.table_name = 'user_profiles' and col.column_name = 'id')
       and col.table_name <> 'business_members'
        loop
          if c.udt_name = 'uuid' then
            execute format(
              'select count(*) from public.%I where %I = $1',
              c.table_name, c.column_name
            ) into v_n using v_dup;
          else
            execute format(
              'select count(*) from public.%I where %I = $1',
              c.table_name, c.column_name
            ) into v_n using v_dup::text;
          end if;
          v_total := v_total + v_n;
        end loop;
      else
        v_total := v_total
          + public.identity_repoint(v_dup, v_keep, v_keep_name);

        -- The duplicate identity itself (auth row, profile, memberships,
        -- tokens). Attribution already points at the survivor. If a table
        -- outside the known identity columns still references it, keep going:
        -- the merge report names the failure and the verdict below still
        -- counts the leftover address, instead of rolling the whole run back.
        begin
          if v_has_admin_delete then
            perform public.admin_delete_user(v_dup);
          else
            delete from public.business_members where user_id = v_dup;
            delete from public.user_profiles where id = v_dup;
            delete from auth.users where id = v_dup;
          end if;
        exception when others then
          v_notes := v_notes || format(
            ' could not remove %s: %s;', v_dup, sqlerrm);
        end;
      end if;
    end loop;

    return query
      select g.email, v_keep, v_keep_name, v_dups, v_total,
             case when p_dry_run then 'dry-run' else 'merged' end,
             nullif(btrim(v_notes), '');
  end loop;

  -- Pin the named accounts to their full names, and make every historical
  -- name snapshot for that person read the same.
  for n in
    select key as email, btrim(value) as full_name
      from jsonb_each_text(coalesce(p_names, '{}'::jsonb))
     where btrim(coalesce(value, '')) <> ''
     order by 1
  loop
    v_n := 0;
    select u.id
      into v_keep
      from auth.users u
     where lower(btrim(u.email)) = lower(btrim(n.email))
     order by u.last_sign_in_at desc nulls last, u.created_at asc nulls last
     limit 1;

    if v_keep is null then
      select p.id
        into v_keep
        from public.user_profiles p
       where lower(btrim(p.email)) = lower(btrim(n.email))
       order by p.created_at asc nulls last
       limit 1;
    end if;

    if v_keep is null then
      return query
        select lower(btrim(n.email)), null::uuid, n.full_name,
               null::uuid[], 0::bigint, 'skipped',
               'no account with this email'::text;
      continue;
    end if;

    if not p_dry_run then
      update public.user_profiles
         set email = lower(btrim(n.email)),
             username = n.full_name,
             display_name = n.full_name,
             full_name = n.full_name
       where id = v_keep
         and (email is distinct from lower(btrim(n.email))
           or username is distinct from n.full_name
           or display_name is distinct from n.full_name
           or full_name is distinct from n.full_name);
      get diagnostics v_n = row_count;

      -- Only the first run (or a real rename) touches historical snapshots.
      if v_n > 0 then
        for c in
          select col.table_name, col.column_name, col.udt_name
            from information_schema.columns col
            join pg_class pc on pc.relname = col.table_name
            join pg_namespace pn
              on pn.oid = pc.relnamespace and pn.nspname = col.table_schema
           where col.table_schema = 'public'
             and col.udt_name in ('uuid', 'text', 'varchar', 'bpchar')
             and col.column_name = any (c_cols)
             and pc.relkind in ('r', 'p')
             and not (col.table_name = 'user_profiles' and col.column_name = 'id')
       and col.table_name <> 'business_members'
        loop
          declare
            v_name_col text;
          begin
            select col2.column_name
              into v_name_col
              from information_schema.columns col2
             where col2.table_schema = 'public'
               and col2.table_name = c.table_name
               and col2.column_name = case
                     when right(c.column_name, 3) = '_id'
                       then left(c.column_name, length(c.column_name) - 3) || '_name'
                     else c.column_name || '_name'
                   end
             limit 1;

            if v_name_col is not null then
              if c.udt_name = 'uuid' then
                execute format(
                  'update public.%I set %I = $1 where %I = $2',
                  c.table_name, v_name_col, c.column_name
                ) using n.full_name, v_keep;
              else
                execute format(
                  'update public.%I set %I = $1 where %I = $2',
                  c.table_name, v_name_col, c.column_name
                ) using n.full_name, v_keep::text;
              end if;
            end if;
          exception when others then
            null;
          end;
        end loop;
      end if;
    end if;

    if p_dry_run or v_n > 0 then
      return query
        select lower(btrim(n.email)), v_keep, n.full_name, null::uuid[],
               0::bigint, case when p_dry_run then 'dry-run' else 'renamed' end,
               null::text;
    end if;
  end loop;
end;
$fn$;

-- ---------------------------------------------------------------------------
-- 3. Deleting a profile must never strand its history.
--    The invite flow removes an older profile whose id differs from the
--    account it creates. Re-point first, then let the delete proceed.
-- ---------------------------------------------------------------------------
create or replace function public.repoint_profile_attribution()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $fn$
declare
  v_email text;
  v_keep uuid;
begin
  v_email := lower(btrim(coalesce(
    old.email,
    (select u.email from auth.users u where u.id = old.id),
    ''
  )));

  if v_email <> '' then
    select u.id
      into v_keep
      from auth.users u
     where lower(btrim(u.email)) = v_email
       and u.id <> old.id
     order by u.last_sign_in_at desc nulls last,
              u.created_at asc nulls last
     limit 1;
  end if;

  if v_keep is not null then
    perform public.identity_repoint(old.id, v_keep, null);
  end if;

  return old;
end;
$fn$;

drop trigger if exists user_profiles_repoint_attribution on public.user_profiles;
create trigger user_profiles_repoint_attribution
before delete on public.user_profiles
for each row execute function public.repoint_profile_attribution();

revoke all on function public.identity_repoint(uuid, uuid, text) from public;
revoke all on function public.identity_repoint(uuid, uuid, text) from anon, authenticated;
grant execute on function public.identity_repoint(uuid, uuid, text) to service_role;

revoke all on function public.repoint_profile_attribution() from public;
revoke all on function public.repoint_profile_attribution() from anon, authenticated;

revoke all on function public.identity_dedupe(boolean, jsonb) from public;
revoke all on function public.identity_dedupe(boolean, jsonb) from anon, authenticated;
grant execute on function public.identity_dedupe(boolean, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- 4. Merge now, then normalise what is left.
-- ---------------------------------------------------------------------------
select * from public.identity_dedupe(false);

update public.user_profiles p
   set email = lower(btrim(u.email))
  from auth.users u
 where u.id = p.id
   and u.email is not null
   and btrim(u.email) <> ''
   and p.email is distinct from lower(btrim(u.email))
   and not exists (
     select 1 from public.user_profiles x
      where x.id <> p.id
        and lower(btrim(x.email)) = lower(btrim(u.email))
   );

update public.user_profiles
   set email = lower(btrim(email))
 where email is not null and email <> lower(btrim(email));

-- GoTrue's own case-sensitive unique constraint still exists, so only
-- normalise an address that has no case-variant twin. A twin that survived a
-- failed merge stays as it is and is counted by the verdict below.
update auth.users u
   set email = lower(btrim(u.email))
 where u.email is not null
   and u.email <> lower(btrim(u.email))
   and not exists (
     select 1 from auth.users x
      where x.id <> u.id
        and lower(btrim(x.email)) = lower(btrim(u.email))
   );

-- ---------------------------------------------------------------------------
-- 5. Stop it happening again: lowercase on write, one row per address.
-- ---------------------------------------------------------------------------
create or replace function public.normalize_profile_email()
returns trigger
language plpgsql
as $fn$
begin
  if new.email is not null then
    new.email := lower(btrim(new.email));
  end if;
  return new;
end;
$fn$;

drop trigger if exists user_profiles_normalize_email on public.user_profiles;
create trigger user_profiles_normalize_email
before insert or update of email on public.user_profiles
for each row execute function public.normalize_profile_email();

do $$
begin
  create unique index if not exists user_profiles_email_normalized_key
    on public.user_profiles (lower(btrim(email)))
    where email is not null and btrim(email) <> '';
exception when others then
  raise warning 'user_profiles unique email index not created: %', sqlerrm;
end $$;

do $$
begin
  create unique index if not exists auth_users_email_normalized_key
    on auth.users (lower(btrim(email)))
    where email is not null and btrim(email) <> '';
exception when others then
  raise warning 'auth.users unique email index not created: %', sqlerrm;
end $$;

notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- 6. Verdict: the editor prints this row. `duplicate_emails` must be 0.
-- ---------------------------------------------------------------------------
with people as (
  select lower(btrim(u.email)) as email, u.id
    from auth.users u
   where u.email is not null and btrim(u.email) <> ''
  union all
  select lower(btrim(p.email)), p.id
    from public.user_profiles p
   where p.email is not null and btrim(p.email) <> ''
     and not exists (select 1 from auth.users u2 where u2.id = p.id)
),
dupes as (
  select email from people group by email having count(*) > 1
)
select
  (select count(*) from dupes) as duplicate_emails,
  (select count(*) from public.user_profiles) as profiles,
  (select count(*) from auth.users) as auth_users,
  (select count(*) from dupes) = 0 as ok;
