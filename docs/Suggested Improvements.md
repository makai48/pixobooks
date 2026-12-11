# Suggested Improvements

**Source:** 12-agent read-only codebase audit of PixoBooks, run 2026-12-10.
**Scope:** 277 `.ts/.tsx` files (219 source + 58 test), 931 tracked files, ~67k source lines.
**Status of the codebase at audit time:** 605/605 tests passing, `tsc -b` exit 0, ESLint exit 0 with 14 warnings, zero circular imports.
**Nothing was modified by the audit.** This document is the backlog; every item must be re-verified before implementation.

How to use this file:

- Work top-down by tier. Tier A items protect data and accounts; they come first.
- Each item lists evidence (file:line), why it matters, and a safe fix.
- "Safe" means: identical behaviour for valid data, no change to the math engines, ledger semantics or permission model except where the item is explicitly about fixing that model.
- A "Real bug" label means a failing scenario was described; reproduce it as a test before patching.
- Check a box only when the fix is merged and verified.

---

## 0. Baseline and guardrails

### Verified baseline

| Check | Result |
|---|---|
| Tests | 58 files / 605 tests, all passing (~56 s) |
| Typecheck | `tsc -b` exit 0 |
| Lint | `eslint .` exit 0, 14 warnings (10 `any`, 3 react-refresh, 1 exhaustive-deps) |
| Import graph | 219 modules, 1020 edges, 0 circular imports |
| `@ts-ignore` / `as any` | none |
| Docs drift | AGENTS.md says Vite 5; `package.json` installs Vite ^7.3.7. "277 source files" actually counts tests too (219 source). |

### What must be protected (do not "fix" these)

1. **Offline-first checkout** with idempotent document numbers and explicit conflict status.
2. **Transactional stock ledger** (`stock_movements` + RPCs); `items.stock` is only a cache.
3. **The UOM + BOM/kit/service engine** (conversions, precision, purchase/sale/base units).
4. **All-in-one SME coverage** (POS, inventory, purchasing, expenses, payroll/HR, client billing, statements, audit log).
5. **Trust foundations**: identity de-duplication, per-recipient notification RLS, audit log.

Any change that touches money math, stock quantities or authorization must keep these invariants and be covered by a test that fails before the change.

---

## 1. Priority summary (20 recommendations)

Effort: **S** ≈ days · **M** ≈ 1–3 weeks · **L** ≈ a month+.

| # | Recommendation | Tier | Effort | Impact |
|---|---|---|---|---|
| 1 | Authorize the service-role edge functions | A | M | Critical |
| 2 | Stop self-escalation through `user_profiles` | A | M | Critical |
| 3 | Stop shipping PIN/salary/contacts to every client | A | S–M | Critical |
| 4 | Close the cross-tenant backup hole | A | S | High |
| 5 | Permission-aware, non-client-writable ledgers | A | M | High |
| 6 | Recompute sale totals server-side | A | M | High |
| 7 | Fix sale-engine edge bugs (doc-number collision, loyalty) | A | M | High |
| 8 | Stop persisting PII in localStorage | A | S–M | High |
| 9 | Server-enforce password-change/approval; real lockout | A | M | High |
| 10 | Reports read aggregates; SUM-RPC opening balance | B | M | High |
| 11 | Trim the boot path (columns, lazy chunks, fonts, persistence) | B | M | High |
| 12 | Remove the N+1s | B | S | Medium-High |
| 13 | Respect the app's own polling rule | B | S | Medium |
| 14 | Fix the render layer (memo, context, stable options) | B | M–L | High |
| 15 | One Dialog primitive + a11y sweep | C | M | High |
| 16 | Stabilize the phone design language (targets, type, contrast) | C | M | Medium-High |
| 17 | Cover empty/error/touch states | C | M | Medium |
| 18 | Consolidate duplication, delete dead weight | D | M | Medium |
| 19 | Add the missing quality gates (CI, coverage, TZ) | D | S–M | High leverage |
| 20 | Reduce structural debt incrementally | D | M–L | Medium |

---

# Tier A — Integrity & security

## A1. Authorize the service-role edge functions

**Severity:** Critical · **Effort:** M · [ ]

**Evidence**
- `supabase/functions/invite-employee/index.ts:55-60` verifies only that the caller is authenticated; `:88-101` checks rank only when `businessId` is supplied; `:109` takes `role`/`permissions` from the body; `:130-142` calls service-role `admin_create_or_reset_user`; `:210-242` writes the supplied role; `:307-317` returns the temp password.
- `supabase/functions/reset-employee-password/index.ts:57-67` checks only authentication; `:74-90` loads any pending request by ID; `:228-237` returns the new temp password.
- `supabase/functions/request-password-reset/index.ts:20-47` is unauthenticated and reveals whether an email exists; `:65-81` returns the request row including its `id`.
- `supabase/functions/delete-employee/index.ts:31-73` verifies only the session; `:75-79` takes `userId` from the body; `:86-88` calls service-role `admin_delete_user`.
- `supabase/functions/generate-monthly-invoices/index.ts:72-100` checks caller role, but `:112-117` reads all tenants' accounts and `:192-225` writes across them.

**Why it matters**
Any staff account can reset the owner's password (and receives the new one), delete any account, grant itself Admin, or generate invoices for another business.

**Safe fix**
Require owner/admin (or the specific permission key) of the target business in every function; resolve and verify target membership and rank; never reset an existing account's password through an invite; ignore caller-supplied roles/permissions; allowlist invitable roles below the caller; make the anonymous reset request return a generic response with rate limiting; never return a temp password to an arbitrary caller; filter every read/write by `business_id`.

---

## A2. Stop self-escalation through `user_profiles`

**Severity:** Critical · **Effort:** M · [x] Implemented 2026-12-10

**Evidence**
- `supabase/migrations/20251006000012_tenant_rls.sql:299-306` lets a user update their own profile with no column restriction; `supabase/migrations/20251025000001_user_profile_insert_fix.sql:59-61` allows self-insert.
- `src/hooks/useAuth.tsx:196-200` trusts `role`/`permissions` from that row.
- RPC permission checks read the same row (`supabase/migrations/20261207000001_adjust_stock_repair.sql:267-274`, `supabase/migrations/20261108000004_void_sale_deleted_items.sql:36-42`).

**Why it matters**
`update user_profiles set role='Admin', permissions='["sales.void","inventory.adjust"]' where id=auth.uid()` unlocks the UI and the stock/void RPC checks. `business_members` is unchanged, but most authorization reads `user_profiles`.

**Safe fix**
Remove self-update of security columns via column privileges or a guard trigger; expose role/permission changes only through an admin RPC; derive client capabilities from server-issued state, not a user-writable row.

---

## A3. Stop shipping every employee's PIN, salary and contacts

**Severity:** Critical/High · **Effort:** S–M · [x] Implemented 2026-12-10

**Evidence**
- `supabase/migrations/20251006000012_tenant_rls.sql:295-297` lets any co-member read any profile in the business.
- `src/hooks/useEmployees.ts:29` selects `*`; `src/lib/mappers.ts:304-316` maps `pin`, `salary`, phone, address, emergency contacts.
- Mounted globally by `src/components/layout/AppLayout.tsx:100`.

**Why it matters**
Any staff member can read the owner's PIN, salary and emergency contacts (and they are persisted offline too).

**Safe fix**
Split a minimal public directory (name, role, avatar) from private profile data; restrict salary/PIN/contacts to self or owner/admin; select explicit columns in the client; verify PINs behind an RPC.

---

## A4. Close the cross-tenant backup hole

**Severity:** High · **Effort:** S · [x] Implemented 2026-12-10

**Evidence**
- `supabase/migrations/20251006000001_backups.sql:9-17` and `20251006000002_backups_update.sql:6-16` gate storage only on `bucket_id = 'backups'`.
- `src/lib/backup.ts:9-35` uploads a full export with no tenant prefix.
- `src/lib/export.ts:35,187-201` includes employees with salaries and permissions.

**Why it matters**
Any signed-in user can list, download, overwrite or delete every shop's backup.

**Safe fix**
Prefix objects with the business id; enforce a path/membership policy for owner/admin; consider signed URLs or per-tenant buckets.

---

## A5. Permission-aware, non-client-writable ledgers

**Severity:** High · **Effort:** M · [x] Implemented 2026-12-10

**Evidence**
- `supabase/migrations/20251006000012_tenant_rls.sql:138-156` creates member-wide insert/update/delete policies on `sales`, `items`, `purchase_orders`, `held_tickets`.
- `supabase/migrations/20261108000002_sale_timestamp_default.sql:24-27` checks only auth + membership.
- `src/pages/Dashboard.tsx:349-398` checks out without a `pos.sell` gate; pay buttons `:1253-1269` are ungated.
- `src/App.tsx:63-69,111-131` guards routes only by `user`; the sidebar filter (`src/components/layout/Sidebar.tsx:183-190`) is cosmetic.

**Why it matters**
A staff member without `pos.sell` can ring a sale, and any member can call REST directly to delete or alter sales, items, POs and held tickets. Previously noted: direct DML on `sales` bypasses `commit_sale`/`void_sale`.

**Safe fix**
Revoke table DML on `sales`/`sale_payments` from `authenticated` and keep the SECURITY DEFINER RPCs; enforce permission keys in RLS/RPCs (`pos.sell`, `sales.void`, `po.*`, `inventory.*`); add a route-level permission guard with page early-returns.

---

## A6. Recompute sale totals server-side

**Severity:** High · **Effort:** M · [x] Implemented 2026-12-10

**Evidence**
- `supabase/migrations/20261108000002_sale_timestamp_default.sql:18-22` reads `total`, `loyalty_earned`, `loyalty_redeemed` from the payload; `:32-40` inserts the payload verbatim; `:65-72` updates customer spend/loyalty with it.
- `src/pages/Dashboard.tsx:340-347` computes totals in the browser.

**Why it matters**
A forged/replayed payload can declare `total: 0`, mint loyalty, set arbitrary line prices or another employee's `cashier_id`, while stock still moves.

**Safe fix**
Recompute prices/discounts/tax/total in SQL from item IDs and server rules; reject mismatches beyond one minor unit; assert `0 ≤ amount_paid ≤ total` and `loyalty_redeemed ≤ balance`; derive the cashier from `auth.uid()`.

---

## A7. Sale-engine edge bugs

**Severity:** High · **Effort:** M · [x] Implemented 2026-12-10

**7a. A document-number collision is silently treated as success (Real bug).**
`supabase/migrations/20261108000002_sale_timestamp_default.sql:29-31` returns the existing row as `duplicate`; `src/lib/saleWrite.ts:323-338` treats it as success; `src/lib/syncEngine.ts:281-283` marks the queued op synced. Two tills can draw the same number in the same second (`src/lib/docNumber.ts:60-63,136-143`). The second sale, payment and movements are never written, and the user sees the first sale's receipt.
Fix: compare the returned sale with this attempt (id/lines/total) and raise a typed conflict on mismatch; keep the valid-duplicate retry path.

**7b. Loyalty can be double-spent or go negative (Real bug).**
`:64-66` does `points + earned - redeemed` with no floor; the POS only validates against the cached list (`src/pages/Dashboard.tsx:368`). Two tills can both redeem 100 points → −100.
Fix: `update … where coalesce(loyalty_points,0) >= v_redeemed` and raise when no row updates, inside the sale transaction.

**7c. Redeeming more points than the cart is worth burns them (Real bug).**
`src/lib/pos.ts:36` clamps the payable at 0 but the full `loyalty_redeemed` is committed. Cap redeemable points to `floor(afterDiscounts / dollarPerPoint)` in the POS and reject over-redemption in the RPC.

---

## A8. Stop persisting PII in localStorage

**Severity:** High · **Effort:** S–M · [x] Implemented 2026-12-10

**Evidence**
- `src/main.tsx:99-100` seeds/persists the query cache.
- `src/lib/queryPersist.ts:8` gives snapshots a 7-day TTL; `:27-55` whitelists employees, customers, sales, client accounts/invoices, expenses.
- `src/hooks/useAuth.tsx:31-52` stores the full profile including PIN and salary; `:158-162` clears only the profile on sign-out.

**Why it matters**
On a shared POS device, the next user or any XSS can read the previous user's data. Old tenant snapshots can even be seeded before the next business resolves.

**Safe fix**
Drop employee/security and customer PII keys from persistence; clear all snapshots and the query client on sign-out; scope storage to the user; expire aggressively.

---

## A9. Server-enforce forced password change, approval, lockout

**Severity:** High · **Effort:** M · [x] Implemented 2026-12-10

**Evidence**
- `src/App.tsx:63-69` checks only for a session; `src/pages/Login.tsx:175-183` redirects to `/change-password`, but `src/pages/ChangePassword.tsx:37-39` only redirects when mounted; `:73-79` clears `must_change_password` with a normal client update.
- `src/lib/auth.ts:112-152` does a pre-auth profile read (blocked by RLS) and stores lockout in the self-writable row.

**Why it matters**
A user with a temp password can navigate to `/`, or clear the flag. Lockout is effectively never enforced and can be bypassed by calling GoTrue directly.

**Safe fix**
Use a server-issued claim/RLS for `must_change_password` and approval state; revoke the session until changed; move lockout/rate limiting to GoTrue hooks or server-side, not the profile row.

---

# Tier B — Performance & egress

## B1. Reports read aggregates; opening balance via SUM

**Severity:** High · **Effort:** M · [ ]

**Status (2026-12-10, Tier B):** deferred. A `cash_ledger_report(date)` aggregate was
drafted and then withdrawn before shipping: the deployed schema is not in this
repo, the membership/timezone helper shapes could not be verified, and the client
attributes cash to the *browser-local* day (`localISODate`) while SQL would
attribute it to the shop timezone — a different b/f around midnight. Moving a cash
figure without proof is worse than a heavy read, so B1 stays open until it can be
validated against the real schema and a fixed day-boundary contract.

**Evidence**
- `src/hooks/useSales.ts:35` default `limit = 500`; `:49-66` pages 1000 rows at a time with `select("*")`; `src/lib/mappers.ts:159-190` reads `lines` per row. Consumers: `src/pages/SalesReport.tsx:55`, `Statistics.tsx:70`, `FinancialStatements.tsx:70`, `ClientBilling.tsx:724`.
- `public.sales_daily_summary_report(from,to)` (`supabase/migrations/20261209000001_egress_aggregates_realtime.sql:219`) has **zero** references in `src/` (verified).
- `src/hooks/useDailyBalancing.ts:136-198` pages all `sale_payments`, cash sales, expenses and deposits (`MAX_ROWS = 500_000`) to compute one opening balance; invalidated on every sale/expense/deposit (`useSales.ts:183`, `useExpenses.ts:79,93`, `useBankDeposits.ts:84`, `useRealtimeSync.ts:112`).

**Estimated cost:** 5–10 MB per cold report load; tens of MB per session for the opening balance on a 50k-sale shop.

**Safe fix**
Reports call the aggregate RPC; list pages use date-bounded queries with explicit columns. Compute b/f server-side or from the last `daily_balancing` snapshot plus subsequent days.

---

## B2. Trim the boot path

**Severity:** High · **Effort:** M · [x]

**Status (2026-12-10, Tier B):** implemented except the two items noted below.
- `useItems` / `useCustomers` now select explicit columns instead of `*`.
- `UomManagerModal` (InventoryTabs) and `ItemModal` (Inventory) are `React.lazy`.
- Supabase is its own `manualChunks` entry; the entry chunk no longer carries it.
- `processImageFile` always uploads to Storage — the 100 KB base64-inline path is
  gone, so new images never sit in a list row. **Cost:** the `shop-images` bucket
  must accept authenticated inserts and serve public URLs (already required for
  every file over 100 KB, and by `uploadImage`'s `getPublicUrl`).
- `queryPersist` writes are coalesced onto an idle callback and flushed on
  `pagehide`/`visibilitychange`, so a burst of query successes no longer stringifies
  the whole cache on the main thread, and a close still persists.
- **Still open:** `auth.css` stays eager (the `/register` Suspense fallback needs it
  before the route chunk loads; moving it produced an unstyled first paint) and the
  font list is unchanged (fonts are fetched only when a weight is used, so trimming
  the query saves little). Legacy rows that already hold inline base64 images keep
  that weight until those images are re-uploaded — an owner data task, not a code one.

**Evidence**
- Boot JS is ~717 KB (entry 505.8 KB + vendor 211.7 KB) plus 151.3 KB CSS. `vite.config.ts:51-58` splits only react, react-dom, react-router-dom, react-query; Supabase and lucide live in the entry.
- `AppLayout.tsx:6` → `InventoryTabs.tsx:5` statically imports `UomManagerModal` (56 KB JS + 34 KB CSS in the boot stylesheet).
- `index.html:60` loads DM Sans, Inter, JetBrains Mono, Fraunces and Manrope with many weights, render-blocking.
- `src/App.tsx:9` eagerly imports `auth.css` (35 KB) although auth pages are lazy and import it again; `TopBar.tsx:8` → `NotificationBell.tsx:15` pulls `notifications.css` (16.5 KB) into the boot CSS.
- `src/lib/queryPersist.ts:75-83,201-210` synchronously `JSON.stringify`s up to 1.5 MB on every successful query (`MAX_BYTES` at `:13`), then discards it if over the cap; `:146-171` parses all snapshots before first paint.
- `src/hooks/useItems.ts:17`, `useCustomers.ts:15`, `useEmployees.ts:29`, `useSuppliers.ts:15` do `select("*")`, including image/avatar columns (`imageUpload.ts:5` keeps images inline as base64).

**Safe fix**
Explicit columns without image columns; `React.lazy` the UOM and item modals; add Supabase to `manualChunks`; defer/self-host/subset fonts; move `auth.css` and the notification skin off the eager path; persist on idle/`pagehide`, not on every query; drop unbounded keys from persistence.

**Secondary:** `vite.config.ts:48` sets `chunkSizeWarningLimit: 600`, hiding the 505.8 KB entry. `public/flags` is 2.7 MB across 196 SVGs (some 100–249 KB) rendered per dial option (`CountryDialPicker.tsx:142`) — use a sprite or filter the list. `ItemModal` (81 KB) is statically imported into the Inventory route (`Inventory.tsx:24`) even when never opened.

---

## B3. Remove the N+1s

**Severity:** Medium-High · **Effort:** S · [x]

**Evidence**
- `src/hooks/usePurchaseOrders.ts:202-208`: a loop with `await supabase.from("items").select("stock, cost").eq("id", …).single()` per received line.
- `src/hooks/useSales.ts:171-179` → `useAttendance.ts:182-197`: re-selects all of today's sales after every checkout to count cashier rows.
- `src/pages/SalesReport.tsx:54-55` mounts `useSales(500)` and `useSales(5000)` simultaneously (two caches, 5,500 rows on a cold load).

**Safe fix**
Fetch items once with `.in("id", ids)` and build a Map; check today's attendance row first, then use a filtered `count` head query; derive the list from the large snapshot and drop the second query.

**Status (2026-12-10, Tier B):** implemented. The received lines read `id, stock, cost`
in one `.in(...)`; the attendance check reads the attendance row first, then counts
today's rows with `cashier_id = employee` (head request) and only when that cannot
reach the threshold reads the remainder with another/missing id and matches it with
the same `samePerson` predicate — id-counted rows are excluded, so nothing is
double-counted (`src/hooks/useAttendance.test.ts` pins it). `SalesReport` mounts one
5,000-row feed, painted from the persisted snapshot.

---

## B4. Respect the app's own polling rule

**Severity:** Medium · **Effort:** S · [x]

**Evidence**
`src/lib/egress.ts:19` says queries over ~100 rows should use `POLL.off`, and AGENTS.md requires a comment on every `refetchInterval`. Polling is set on 500-row/unbounded queries: `useCustomers.ts:21`, `useSuppliers.ts:21`, `useEmployees.ts:44`, `useExpenses.ts:29`, `useBankDeposits.ts:27`, `useNotifications.ts:50`, `useClients.ts:60,152,400`. Only `useSales`/`useItems` have the required comment.

**Safe fix**
`POLL.off` for the large ones (mutation + Realtime already keeps them fresh); add the justification comment wherever a poll stays.

**Status (2026-12-10, Tier B):** `POLL.off` on customers, suppliers, employees,
expenses, bank deposits, client accounts/services/billing periods, account
approvals and the client billing list. One deliberate exception: the
password-reset queue keeps `POLL.live` (30 s) because a waiting employee is a
time-sensitive event and the queue is capped at 200 small rows; the comment names
that reason. Small config tables (`shop_settings`, `uoms`, …) keep their polls.

---

## B5. Fix the render layer

**Severity:** High · **Effort:** M–L · [~]

The repo has **zero** `React.memo` and zero `useDeferredValue`/`useTransition`.

**Evidence and fixes**
- **Status (2026-12-10, Tier B):** the cheap, uniform wins shipped — `AppLayout`
  applies the date/number formats and the person register inside keyed
  `useMemo`s (first paint uses the shop's format; the setters no longer run on
  every render), the `<Outlet context>` object is memoized, `formatMoneyWithFormat`
  caches `Intl.NumberFormat` per locale/currency/precision, and `glassFitWidth`
  caches measurements with a shared canvas (invalidated when the webfont lands),
  which immunizes every inline `options` array at once. **Still open:** the
  Settings context split and the POS `ProductTile`/`CartLineRow` extraction —
  both are multi-file refactors, and neither changes a figure, so they belong in a
  pass with screenshots and a keystroke-latency measurement, not folded into an
  egress change.
- **Settings:** `src/pages/Settings.tsx:513-560` builds a new context value every render and wraps all ten sections (`:567`); any keystroke re-renders 1,885 lines of section JSX, and `fitControlWidths()` runs on every change (`:101-103`). Split actions vs form context, memoize sections, scope width fitting.
- **POS:** `src/pages/Dashboard.tsx:195-204` recomputes `filtered` every render; the grid does `cart.find` per product (`:735,775,812`) and `stockLabelFor` per product (`:766,787,813` → `src/lib/pos.ts:87-112` walks the BOM). Extract memoized `ProductTile`/`CartLineRow` with primitive props, a `Map<itemId, line>` cart, precomputed stock labels, `useDeferredValue(query)`.
- **GlassSelect:** `src/components/ui/GlassSelect.tsx:83-99` memoizes on `options`, but ~39 call sites pass inline arrays (`POModal.tsx:306-315`, `MoneySection.tsx:64,163,213`, `Register.tsx:451-538`, `Employees.tsx:930,1879,2065`, …), each miss re-measuring every label via canvas (`glassFit.ts:12-21`); `:291,295` does `indexOf` per option (O(n²)). Hoist arrays; use the index. *(Measurement cache shipped; the `indexOf` pass and array hoisting remain.)*
- **AppLayout render-phase mutations:** `AppLayout.tsx:85,89-95,101` call global setters in the render body; `setActiveNumberFormat` mutates a singleton in place (`lib/numberFormat.ts:32,42-57`), so identity never changes and dependent effects miss updates. *(Settled with keyed `useMemo`s rather than a layout effect: children render after the parent's memo in the same pass, whereas a layout effect runs after their render and would leave them formatted with the defaults until a later re-render.)*
- **Outlet context:** `AppLayout.tsx:168` creates `{collapsed, setCollapsed}` fresh each render → every page re-renders on sidebar/socket state changes. *(Memoized.)*
- **Intl:** `formatMoneyWithFormat` constructs `new Intl.NumberFormat` per call (`lib/numberFormat.ts:121`), called per tile/row. *(Cached.)*

---

# Tier C — UI/UX & accessibility

## C1. One Dialog primitive + a11y sweep

**Severity:** High · **Effort:** M · [x] Implemented 2026-12-10

**Status (2026-12-10, Tier C):** `src/lib/useDialogA11y.ts` is the shared dialog contract
(Escape, Tab trap, focus move and restore, topmost-panel stack for nested dialogs) and
`trapTabKey` is exported for panels that keep their own dismiss logic (the notification
bell). Applied to `AuthModal` (and therefore the customer/supplier sheets and the
login/register dialogs), `LoyaltyDialog`, `ExpenseCategoryManagerModal`,
`POViewDetailsModal`, `POModal`, `ReceivePOModal`, `QuoteModal`,
`ClientBillingImportModal`, `ImportDataModal`, `ItemModal` (main dialog plus the clone and
duplicate prompts), `UomManagerModal` and `NotificationBell` (`aria-modal`). `ItemModal`'s
dialog heading is now an `sr-only` `h2` instead of an input. Icon-only close buttons across
the app carry `aria-label`/`title`; search inputs are labelled; the POS per-row discount
inputs are labelled; the `ItemModal` validation toast is `role="status" aria-live="polite"`.
Inline errors already used `aria-invalid`/`aria-describedby` in `Login` and `WipeDataPanel`.

**Evidence**
- ~20 modals are `fixed inset-0` divs without `role="dialog"`, `aria-modal`, an accessible name, focus move/trap/restore or Escape: `POModal.tsx:204-205`, `LoyaltyDialog.tsx:19-20`, `ImportModal.tsx:266-267`, `ExpenseCategoryManagerModal.tsx:126-127`, `POViewDetailsModal.tsx:66`, `ReceivePOModal.tsx:146`, `QuoteModal.tsx`, `SupplierModal.tsx`, `ClientBillingImportModal.tsx:302-303`, `ImportDataModal.tsx:536-538`. `ItemModal.tsx:919` has `role="dialog"` but no Escape/restore; `UomManagerModal.tsx:83-86` has Escape but no trap.
- `ItemModal.tsx:916` points `aria-labelledby` at an input (`:930`), so the dialog has no name.
- `ItemModal.tsx:1892-1894` validation toast has no `role`/`aria-live` → every form error is silent.
- `ChangePassword.tsx:150-157` show-password toggle is unlabeled and `tabIndex={-1}`.
- `Dashboard.tsx:1018,1049` (and the fork `:912-915,951-955`) POS discount inputs are unlabeled per row.
- Icon-only buttons with no name: `TopBar.tsx:92-101` (sign-out on phones), `Employees.tsx:787,1328,1956,2460`, `FinancialStatements.tsx:629,1318`, `StockTaking.tsx:1255,1455`, `ClientBilling.tsx:1763,1971,2388,2680,2948,3090`, `LoyaltyDialog.tsx:30`, `ExpenseCategoryManagerModal.tsx:135`.
- Notification panel: `NotificationBell.tsx:97` has `role="dialog"` but no `aria-modal` and no focus move/trap (`:54-76`).
- Expenses rows: `Expenses.tsx:421-433` put `role="button"` around a nested delete button (`:456`).
- Inline errors not tied to inputs: only `Login.tsx:256-265` and `WipeDataPanel.tsx:235` use `aria-invalid`/`aria-describedby`.
- Search inputs labelled only by placeholder: `SalesReport.tsx:479`, `Expenses.tsx:327`, `Suppliers.tsx:68-71`, `HeldTickets.tsx:73-76`, `Customers.tsx:93-96`, `ExpenseCategoryManagerModal.tsx:141-146`.

**Safe fix**
Extend `AuthModal` into a shared `Dialog` (role, `aria-modal`, `aria-labelledby` on a heading, focus into the first control, Tab trap, Escape, focus restore) and migrate each modal. Add `aria-label`/`title` to icon-only buttons, `role="status"`/`aria-live` to validation toasts, per-row `aria-label` on POS discount inputs, `aria-invalid`/`aria-describedby` on inline errors, and labels on search inputs.

---

## C2. Stabilize the phone design language

**Severity:** Medium-High · **Effort:** M · [~] Partly implemented 2026-12-10

**Status (2026-12-10, Tier C):** shipped the `--warning-ink` token (12 theme blocks) with
`text-warning` → `text-warning-ink` where warning text sits on paper, the `themeColor()`
helper so Statistics chart lines resolve the active skin instead of literal hex, `break-all`
on supplier emails, `formatNumber` for stock quantities (Inventory, Stock Taking, PO details,
PO receipt, Customers), a `.tap-target` coarse-pointer hit-area utility applied to dialog
close buttons, and a 10 px floor on `StatCard`'s phone label/value. **Deferred:** the
global 7–9 px → 10 px floor and two phone control tokens. The 7–9 px scale is a frozen
baseline in `docs/traditional-design.md` and `docs/stock-design.md`; a blind global change
touches 177 labels in pinned-height rows and this environment has no browser to verify the
layout at 320/390 px. Do it with visual review, not blind.

**Evidence**
- **Touch targets:** global phone sizing gives `.btn` 40 px and `.btn-sm` 28 px (`src/index.css:875-878`). Sales rows are 21 px tall on phones with a 16×21 px void button (`SalesReport.tsx:696,802,805`); similar 20–34 px actions in `Inventory.tsx:497,542,552`, `HeldTickets.tsx:213,232`, `Employees.tsx:550,573`, `StockTaking.tsx:846`, `Suppliers.tsx:169,183`, `ClientBilling.tsx:1212,1225,1453,1550`, `Statistics.tsx:526`, `sheet.css:86-88`.
- **Micro-type:** 229 occurrences of 7–9 px text (e.g. `StatCard.tsx:67`, `HeldTickets.tsx:261`, `StockTaking.tsx:493,867`, `POModal.tsx:346`, `Statistics.tsx:476,488`, `SalesReport.tsx:704`).
- **Contrast:** `--warning` text on paper ≈ 2.8:1 (`index.css:27` vs `:9`) used meaningfully in `Inventory.tsx:381,532`, `Dashboard.tsx:1164`, `StockTaking.tsx:53`; `text-danger/70` ≈ 3.2:1 (`Expenses.tsx:441,471`); white on `--reg-magenta` ≈ 2.5–3:1 in dark skins (`Dashboard.tsx:757,837,853,857,893`, `DashboardPosRedesign.tsx:775,779,815`); `MoneyText.tsx:38` dims the currency with `brightness-[0.77]` in every theme.
- **Chart colours:** `Statistics.tsx` passes literal hex (`:492,502,729,748-822`) while the legend uses `bg-magenta-reg` (`:482`) → line and swatch differ in every skin.
- **Emails truncated:** `Customers.tsx:177-179` (mobile), `Suppliers.tsx:146-148` (`max-w-[200px]`). Rule says wrap with `break-all` (as `Employees.tsx:1674` does).
- **Number format bypass:** stock quantities use browser locale (`Inventory.tsx:373,376,382,487,489,493`, `StockTaking.tsx:817-834,976,1005`, `POViewDetailsModal.tsx:75,80,147,152,166-167`, `ReceivePOModal.tsx:188-196`, `Customers.tsx:86`, `ItemModal.tsx:910`).
- **Control-height drift:** the same chip/action is 20/24/28/32/33/34/40/44 px across pages.

**Safe fix**
Keep the visual box but expand the hit area with a pseudo-element (`::after { inset: -8px }`) or `min-height/min-width: 44px` below 768 px; floor micro-type at 10 px; add a `--warning-ink` token and use semantic tokens for chart lines and POS badges; `break-all` for emails; route quantities through `formatNumber`; define two phone control tokens.

---

## C3. Cover empty/error/touch states

**Severity:** Medium · **Effort:** M · [x] Implemented 2026-12-10

**Status (2026-12-10, Tier C):** every list named in the evidence (Customers, Suppliers,
Inventory, Sales Report, Expenses, Held Tickets, Quotes, Purchase Orders, Payroll History,
Audit Log) now reads `isError` and renders `QueryErrorState`
(`src/components/common/QueryErrorState.tsx`) with the real `toErrorMessage` text and a
retry before the empty state. `StatCard` expands on tap/Enter/Space (`role="button"`,
`aria-expanded`) as well as double-click. Audit Log has a stacked phone layout below `md`.
The Sales Report receipt surface uses `paper-card`/`ink`/`line` tokens. `animate-fade-in`
is disabled under `prefers-reduced-motion`.

**Evidence**
- No page reads `isError`; a failed fetch renders the empty state: `Customers.tsx:128-136`, `Suppliers.tsx:102-110`, `Inventory.tsx:260-284`, `SalesReport.tsx:567-583`, `Expenses.tsx:402-415`, `HeldTickets.tsx:120-129`, `Quotes.tsx:226-227`, `PurchaseOrders.tsx:192-193`, `PayrollHistory.tsx:178-181`, `AuditLog.tsx:84-95`. `ClientBilling.tsx:244-256` is the only page that distinguishes them.
- `StatCard.tsx:46-59,74` exposes the exact value only via double-click/title → unreachable on touch while amounts are compacted.
- `AuditLog.tsx:72-121` shows six nowrap columns at 320 px.
- `SalesReport.tsx:864-943` hardcodes a white surface (`bg-white`, `text-gray-*`) in dark themes.
- `animate-fade-in` ignores reduced motion (`index.css:917-920`), unlike the scoped stylesheets.

**Safe fix**
Add an error branch before the empty branch in each list (same card, `AlertCircle`, `toErrorMessage(err)`, retry). Make `StatCard` expand on tap. Hide non-priority Audit Log columns below `md`. Swap hardcoded whites for `paper-card`/`ink`/`line`. Guard the fade with `prefers-reduced-motion`.

---

# Tier D — Code health & quality gates

## D1. Consolidate duplication and delete dead weight

**Severity:** Medium · **Effort:** M · [~] Partly implemented 2026-12-10

**Status (2026-12-10, Tier D):** deleted the orphan
`src/components/features/inventory/ImportModal.tsx` (verified: zero importers), the
unreferenced Debtors/Creditors type block and `isSaleVoided` in `src/types/index.ts`, and 15
unreferenced exports (`hexToHslString`, `startOfWeek/Month/Year`, `BARCODE_FORMATS`,
`SAMPLE_BARCODE`, `NON_IMPORTABLE_CATEGORIES`, `longestCategoryLabel`, `mapLoyaltyTx`,
`hasHistoryDeps`, `getActivePersonDirectory`, `personKey`, `useDismissNotification`,
`usePurgeDemoData`, `postStockMovements`). **Kept deliberately:** `DashboardPosRedesign.tsx`
is a real routed alternate POS (`/pos-redesign`) that already implements 44 px hit areas,
so it is not dead code; the documented fix there is to extract the shared checkout first.
The legacy extraction folders and root design artifacts are that author's design source
and were not deleted. The remaining duplication (RequestCard/StatusBadge, sub-nav arrays,
PDF `money()`, overlay dismiss) is deferred with D3.

**Evidence**
- `DashboardPosRedesign.tsx` is ~93% identical to `Dashboard.tsx` (46 insertions / 124 deletions by diff) and its route `src/App.tsx:112` is linked from nowhere (verified: only App.tsx and `index.css:959-1056` mention it). The CSS itself says "POS redesign (duplicate page)".
- Orphan `src/components/features/inventory/ImportModal.tsx` (448 lines, never imported — verified).
- Unreferenced type module: Debtors/Creditors types at `src/types/index.ts:1187-1356`; `isSaleVoided` at `:536`.
- Unreferenced exports (verified by grep): `usePurgeDemoData` (`useItems.ts:173`), `useDismissNotification` (`useNotifications.ts:92`), `postStockMovements` (`stockLedger.ts:61`), `hasHistoryDeps` (`uomDependencies.ts:131`), `getActivePersonDirectory`/`personKey` (`personIdentity.ts:345,361`), `BARCODE_FORMATS`/`SAMPLE_BARCODE` (`barcode.ts:20,83`), `NON_IMPORTABLE_CATEGORIES`/`longestCategoryLabel` (`import.ts:16,978`), `mapLoyaltyTx` (`mappers.ts:515`), `startOfWeek/startOfMonth/startOfYear/hexToHslString` (`utils.ts:204,211,218,167`). ~50 more exports survive only because tests import them (e.g. deprecated `convertUnit`, `pos.ts:232`).
- ~282 tracked legacy/extraction files (`Legacy UI pages/` 255, `New UI/` 27) duplicating `public/` assets; root artifacts `login-screen.html/.css`, `sales-report-ui-extraction.html`, `pixobooks-shared.css`, `RPB-C261028W154738A.pdf` are unreferenced by `src/`.
- ~50 dead CSS classes (e.g. `settings.css` ~40, `barcode-scan.css`, `uom-manager.css:470`, `customers.css`, `financial-statements.css`, `surface-soft` `index.css:327`).
- Copied-not-shared components: `RequestCard`/`StatusBadge` in `AccountApprovals.tsx` and `PasswordResets.tsx` (301 identical lines); sub-nav arrays repeated in ten pages; `money()` in two PDF modules; overlay scroll-lock/Escape reimplemented in 7 files.

**Safe fix**
Decide the POS fork (extract shared cart/checkout into components or a hook, then delete one page and its CSS). Delete the orphan modal and dead types/exports after a final grep. Move legacy folders to an archive branch or `docs/archive/`, delete the duplicated flags/assets, remove root artifacts, add `*.pdf` to `.gitignore`. Extract shared cards/sub-navs/PDF helpers and a `useDismissableOverlay` hook.

---

## D2. Add the missing quality gates

**Severity:** High leverage · **Effort:** S–M · [x] Implemented 2026-12-10

**Status (2026-12-10, Tier D):** `vitest.config.ts` now merges `vite.config.ts` (alias,
React plugin, dedupe, `__APP_BUILD_ID__`) and runs Node by default with per-file
`@vitest-environment jsdom`; `TZ=UTC` is pinned; a jsdom canvas/matchMedia stub removes the
"Not implemented" noise; coverage (`@vitest/coverage-v8`) is on with floors just under the
measured baseline and a `test:coverage` script. `.github/workflows/ci.yml` runs
`npm ci` → typecheck → lint → test → build on Node 22. The forbidden
`err instanceof Error ? err.message : …` ternary was migrated to `toErrorMessage` across
34 files. **Limitation:** Deno is not installed on this machine, so the edge functions in
`supabase/functions/` still get no local typecheck or lint; the CI job does not pretend
they passed.

**Evidence**
- No `.github/`, no CI workflow; `vercel.json:5` only runs `npm run build`. (`dist/` and `*.tsbuildinfo` are correctly gitignored.)
- `vitest.config.ts:4-8` has no coverage block; no `@vitest/coverage-v8`; no `test:coverage` script.
- 167 of 219 source files have no same-name test; 40 pages and 35 of 36 hooks untested. No tests import `executeSaleWrite` (the duplicate-replay branch, `saleWrite.ts:301-358`), `void_sale`, `uomDependencies`, the PDF builders, push, or `useAuth`.
- Timezone-dependent tests: `TZ=Pacific/Kiritimati` → 8 failed / 597 passed (e.g. `cashLedger.test.ts:121` expects 80, gets −45; `analytics.test.ts` trendBundle). Root cause: `cashLedger.ts:106` buckets by local day while fixtures use UTC.
- DOM tests assert existence (`toBeTruthy`) rather than behaviour; no jest-dom/user-event (`GlassSelect.test.tsx:45-47`, `SaleCompletion.test.tsx:46-48`).
- `eslint.config.js:8` ignores `supabase/functions/**`; `tsconfig.app.json:29` includes only `src`, so ~2,000 lines of auth edge code get no checks. `:30` keeps `no-explicit-any` as warn; `npm run lint` has no `--max-warnings 0`; the config is not type-aware.
- The forbidden `err instanceof Error ? err.message : …` pattern appears **82 times across 37 files** (e.g. `Employees.tsx:771`, `FinancialStatements.tsx:617`, `ClientBillingImportModal.tsx:84`, `useEmployees.ts:287`) despite `toErrorMessage` (`utils.ts:97-110`) being the documented rule.
- No `setupFiles`: 323 canvas "Not implemented" noise lines per run.
- `vitest.config.ts` duplicates the alias instead of merging `vite.config.ts` (missing React plugin, dedupe, `__APP_BUILD_ID__` define).

**Safe fix**
Add a GitHub Actions workflow (`npm ci` → typecheck → lint → test, Node 22). Add coverage + thresholds. Pin `TZ=UTC`. Add a jsdom setup stub. Add an ESLint `no-restricted-syntax` rule for the `instanceof Error` ternary and migrate the 82 sites. Add a `tsconfig`/lint for edge functions. Assert behaviour with jest-dom/user-event. Merge the Vitest config.

---

## D3. Reduce structural debt incrementally

**Severity:** Medium · **Effort:** M–L · [~] Partly implemented 2026-12-10

**Status (2026-12-10, Tier D):** shipped `.env.example` and a typed `ImportMetaEnv`
(`src/vite-env.d.ts`), an honest `initMonitoring` (the non-functional Sentry branch is
gone), `RouteErrorBoundary` + a single `<Lazy>` route wrapper replacing the repeated
`<Suspense>` blocks, and a disposer from `startFitControlWidths` so Settings no longer
leaks a resize listener per visit. **Deferred:** the `src/types` split, extracting
ClientBilling tabs/modals and `useClients` domain logic, generated Supabase types,
lazy modal drafts and stable line ids. These are L-effort refactors of large untested
files; doing them in the same pass as an a11y sweep would trade a verified change for an
unverified one. They are the next structural pass.

**Evidence**
- `src/types/index.ts` is 1,566 lines with 98 type exports plus runtime constants (`ITEM_TYPE_META:36`, `ALL_PERMISSIONS:255`, `THEME_PRESETS:1051`, `CURRENCIES:1028`), business logic (`computeEmployeeSalary:1145`, `numberToWords:1641`, `amountInWords:1671`) and a hardcoded admin email (`ADMIN_EMAIL:1117`). 121 files import `@/types`.
- Giant files with no tests: `ClientBilling.tsx` (3,888 lines, 8 tabs + 9 modals), `Employees.tsx` (2,447), `useClients.ts` (1,132, containing pure domain logic such as `reserveInvoiceNumber:452` with a 1.1 s sleep loop), `Dashboard.tsx` (one 1,367-line component with 20 hooks).
- Layering violation: `src/lib/documentPdf.ts:17` imports a React component (`DocumentView`); `src/lib/clientInvoicePdf.ts:14` imports its types; `vitest.config.ts:6` is `node`.
- `src/lib/mappers.ts:62-63` uses `DbRow = Record<string, any>`; no generated `database.types.ts`.
- `.env.example` is referenced (`README.md:11`, `src/lib/supabase.ts:4,14`, `src/main.tsx:38`) but does not exist; code reads five `VITE_*` vars while the README lists three; `vite-env.d.ts` declares no `ImportMetaEnv`.
- Sentry is documented but not installed: `src/lib/monitoring.ts:16-22` dynamically imports `"@sentry/" + "react"` behind `@vite-ignore`, and `@sentry/react` is absent from `package.json`, so the `.catch(() => undefined)` hides that it does nothing.
- Only a boot-level error boundary (`src/main.tsx:15,107-115`); no per-route boundary; 22 hand-repeated `<Suspense>` wrappers (`src/App.tsx:99-133`).
- `src/lib` is a flat 98-file grab-bag; import style mixes 951 `@/` imports with 144 relative ones.
- Modal forms copy props into state via effects (`QuoteModal.tsx:40-48`, `POModal.tsx:63-72`, `CustomerModal.tsx:46-56`, `SupplierModal.tsx:79`, `ExpenseModal.tsx:100-118`) → blank first paint and edit-reset risk. Index keys in editable line lists (`POModal.tsx:319`, `QuoteModal.tsx:195`, `Suppliers.tsx:219`, `ReceivePOModal.tsx:178`). `Settings.tsx:97-99` leaks a window resize listener per visit. `ExpenseModal.tsx:121-139` can overwrite manual edits when the employee list refreshes.

**Safe fix**
Split types into `src/types/domain/*` and runtime modules (`lib/permissions`, `lib/moneyWords`, `lib/theme`, `config/admin`) behind a barrel. Extract ClientBilling tabs/modals and move `useClients` domain logic into `src/lib/clientBilling.ts` with tests. Inject a render function into `documentPdf` instead of importing the component. Generate Supabase types and tighten `DbRow` per table. Add `.env.example` + `ImportMetaEnv`. Install `@sentry/react` (normal dynamic import) or delete the branch. Add a `RouteErrorBoundary` and a single `<Lazy>` helper. Initialize modal drafts lazily with `key={entity?.id ?? "new"}`. Give line items stable ids. Return a disposer from `startFitControlWidths`.

---

# 2. Inventory & stock ledger (edge defects)

The spine is sound (no `.update({ stock })` in `src/`; all movements via RPCs). These edges are worth fixing:

| # | Finding | Severity | Evidence | Safe fix |
|---|---|---|---|---|
| S1 | A stock level of zero can never be recorded | High | `validateTransactionQty` rejects `<= 0` (`uom.ts:348`) but is used for absolute levels in `StockTaking.tsx:1200,1412` | Add `validateStockLevel` (`>= 0`) for absolute levels |
| S2 | Inventory restore drops every item row carrying stock | High | `import.ts:176-177,298-328` upserts `stock`, rejected by `guard_item_stock_insert` / `guard_item_stock_write` | Strip `stock`, open the balance through `adjust_stock`/`import_stock` |
| S3 | "Adjust by" clamps an oversold balance and invents stock | High | `StockTaking.tsx:1404` `Math.max(0, stock + value)`; also `stockWrite.ts:31,61`, SQL `greatest(0,…)` | Post exactly `value` in add mode; allow negative targets through the writer |
| S4 | Services appear in the count-sheet upload | Medium | `StockTaking.tsx:1143-1146` filters raw `itemType`, not `tracksStock` | Use `tracksStock(i)` |
| S5 | A missing conversion silently posts sale-unit qty as base units | Medium | `saleWrite.ts:150` `unitFactor: f ? f.value : 1`; `pos.ts:147,194` `?? qty` | Refuse the line when `fromUOM !== baseUOM` and no conversion resolves |
| S6 | `ItemModal` rebuilds `units[]` with only the base unit on save | Medium | `ItemModal.tsx:706` discards item-local ratios used at `pos.ts:144-147` | Merge the base unit into existing entries |
| S7 | PO receipt delta and `:seq` are computed outside the locked RPC | Medium | `usePurchaseOrders.ts:169-177,193,234-240`; `receive_purchase_order` locks only at `20261103000005:289` | Derive delta and sequence inside the function from the `for update` row |
| S8 | `receiptDeltas` pairs lines by array index | Medium-Low | `stockLedger.ts:152-160,175-186` | Pair by a stable line id; keep the original index as `sourceLine` |
| S9 | The `boms` import category can never import a BOM | Medium | `import.ts:179-180` maps it to `items`, but export rows are `{item_id,item_name,sku,base_unit,suppliers,bom}` (`export.ts:136-151`) | Resolve `item_id` and upsert only `bom` |
| S10 | Offline `item.create` does not roll back when opening stock fails | Medium | `syncEngine.ts:58-80` vs the online rollback at `useItems.ts:135-149` | Mirror the online rollback |
| S11 | Cross-shop import writes the catalog row before the stock RPC | Medium-Low | `ImportModal.tsx:183-200,223-240` | Roll back the created item, or report the partial state per row |
| S12 | Receipt unit cost mixes ordered-unit price with receiving-unit qty | Medium-Low | `ReceivePOModal.tsx:106,115` → `usePurchaseOrders.ts:214-225` | Convert `unitCost` into the receiving unit first |
| S13 | `averageInventoryCost` clamps negative on-hand to 0 | Low | `uom.ts:553` | Keep the signed stock in the weighting, or skip the blend when stock ≤ 0 |
| S14 | The low-stock stat and tab disagree | Low | `Inventory.tsx:85-88` vs `:101-103` | Use `tracksStock` in both |
| S15 | The pre-ledger fallback attributes a PO's full cumulative receipt to one date | Low | `StockTaking.tsx:238-249,299-307` | Use per-movement dates when available |

Also verified good: `reconcileItem` (`stockReconcile.ts:32-47`) is consistent with the signed ledger identity, and voids reverse the exact original movements (`useSales.ts:249-273`).

---

# 3. Receipts, tax and POS display (from the sale-engine audit)

These do not change stored figures; they make printed documents reconcile.

| # | Finding | Evidence | Fix |
|---|---|---|---|
| R1 | Receipts omit the loyalty deduction though the total includes it | `DocumentView.tsx:234-267,508-540`, `receiptPdf.ts:415-426,618-635`, `printing/receipt.ts:183-191` | Print a `Loyalty (N pts) −X` row in all renderers |
| R2 | Reprints label tax with today's rate | No tax rate stored on the sale; renderers read `settings.taxRate` (`DocumentView.tsx:257,534`, `receiptPdf.ts:418`) | Snapshot `tax_rate` on the sale; fall back for legacy rows |
| R3 | Cash tendered/change can never be captured | `saleWrite.ts:101-117` sets `paid = total`; `Dashboard.tsx:1423` refuses `amount >= total`; change rows are dead code | Add a tendered field and store `amount_tendered`/`change` |
| R4 | Order-discount % is unclamped | `Dashboard.tsx:1203`; only the base is clamped (`pos.ts:36`) | Clamp to 100 like amount mode |
| R5 | Amount-mode order discount is lost on hold/resume | Hold saves only the pct (`Dashboard.tsx:493`), resume restores only the pct (`:510`) | Persist the mode and raw amount, or resolve to a stored amount |
| R6 | Held tickets are unowned/claimable by two tills | `held_tickets` member-writable; `useHeldTickets.ts:84` deletes any id; `Dashboard.tsx:502-518` | Claim on resume (`resumed_by/at`), restrict update/delete to the holder |
| R7 | Void refund rows are detached from the sale | `20261108000007_void_sale_direct_uuid_writer.sql:85-95` inserts `sale_id` NULL; `useSales.ts:84` filters by `sale_id` | Keep `sale_id` on the refund row and mark it as a refund |
| R8 | POS COGS preview disagrees with stored cost | `Dashboard.tsx:1247` `cost * qty` vs `computeCartCost` (`pos.ts:49-72`, `saleWrite.ts:89-94`) | Render the preview with `computeCartCost` |
| R9 | Cart merge ignores unit and price | `Dashboard.tsx:224-243` merges by `itemId` | Merge only when unit and unit price match |
| R10 | Sub-cent float money with no rounding boundary | `pos.ts:29-39`, `saleWrite.ts:172-179` | **Product decision first**: round once at documented boundaries; add a test that displayed lines sum to the displayed total |

---

# 4. Product opportunities (market gaps)

Ranked for PixoBooks' positioning. Best-seller parity first, then differentiators.

| # | Opportunity | Why it matters | Effort | Builds on |
|---|---|---|---|---|
| 1 | Mobile money (MTN MoMo, Airtel) with reconciliation | Dominant tender is rung as "cash"; the till never reconciles | L | POS checkout, `sale_payments`, Financial Statements |
| 2 | Multi-tender splits, tips, cash rounding | Mixed baskets are the norm in retail, bars, salons | M | `SaleCompletion`, POS, `saleWrite` |
| 3 | Gift cards and store credit | Standard in Square/Loyverse; solves refunds without cash | M | Customers, loyalty, `sale_payments` |
| 4 | Customer statements, credit notes, AR aging | Required for wholesale/B2B credibility | M | Client billing, statements, receivables |
| 5 | Branch stock transfers and supplier returns | Multi-branch is modelled but stock cannot move between shops | M | Inventory, POs, branches |
| 6 | Cashier shifts and till sessions (X/Z reports) | Theft control; every serious POS has it | M | Daily balancing, sales, employees |
| 7 | Batch/expiry, serial/IMEI, variants | Required by pharmacies, electronics, cosmetics, fashion | L | Item model, inventory, stock taking |
| 8 | VAT return workbook and filing export | VAT rate is captured but there is no return | S | Financial statements, export |
| 9 | Reorder suggestions → one-click PO | Turns low-stock data into working capital | S | Inventory, POs |
| 10 | WhatsApp/SMS receipts and campaigns | Cheapest retention channel in the region | M | Notifications, customers, receipts |
| 11 | Sales commissions | Small build, high perceived value | S | Employees/payroll, sales |
| 12 | Bank statement import and reconciliation | Closes the loop between till, bank and books | M | Financial statements, bank deposits |
| 13 | Public API, webhooks, QuickBooks/Xero export | How suites get chosen by accountants | M | Supabase backend, export |
| 14 | Card/QR acquiring | Needed for hotels and high-ticket retail; can be a partnership | L | Checkout, `sale_payments` |
| 15 | EFRIS e-invoicing (Uganda) | Mandatory for VAT-registered businesses; defensible | L | Receipt numbering, settings, VAT |

Deferred but real: e-commerce sync, restaurant table mode, weigh-scale items, layaway, native Android/iOS shells, multi-currency, multi-language, white-label, AP aging, AI demand forecasting/anomaly detection (valuable once the data above exists).

**Status (2026-12-10): the no-external-setup subset is built.** #8 VAT return workbook is the VAT tab in Financial Statements (`src/lib/vat.ts`, `src/components/features/finance/VatWorkbook.tsx`); #9 reorder suggestions → one-click PO is the collapsible panel on Purchase Orders (`src/lib/reorder.ts`, `POModal`'s `initial` draft); the AR-aging part of #4 is the aging strip on Client Billing → Receivables (`src/lib/receivablesAging.ts`). Still internal-only and queued: gift cards/store credit, customer statements and credit notes, multi-tender splits, tips/cash rounding, till sessions, batch/expiry/IMEI, bank reconciliation, commission. Needs an external account, partnership or certification before it can ship: #1 live mobile money (MTN/Airtel), #10 SMS/campaigns, #13 hosted API/webhooks/accounting OAuth, #14 card/QR acquiring, #15 EFRIS filing. #5 branch transfers and #6 shifts are internal but need ledger/table migrations; #7 needs an item-model migration.

---

# 5. Suggested execution order

1. **Weeks 1–2:** A1–A4 and A8. Small, isolated diffs with the highest exposure reduction.
2. **Weeks 3–6:** A5–A7 and A9. Server enforcement and sale-engine edges; write the failing test first for each "Real bug".
3. **Weeks 6–10:** B1–B5. Egress and rendering; measure with `__egressSummary()` in dev before/after.
4. **Ongoing:** C1–C3 (a shared Dialog primitive once, then migrate), then D1–D3.
5. **Product:** items 1–3 of the opportunity table are the strongest revenue levers after the parity gaps close.

# 6. Verification checklist

Before checking off any item:

- [ ] Reproduce the finding (a failing test for "Real bug" items).
- [ ] Confirm the fix changes nothing for valid data (golden tests on totals, stock quantities, permissions).
- [ ] `npm run typecheck`, `npm run lint`, `npm run test`, `npm run build` all pass.
- [ ] For UI items: verify at 320, 390, 768, 1024 and 1440 px, including empty, loading and error states.
- [ ] For data items: confirm no new poll, no `select("*")` on a hot path, no unbounded fetch.
- [ ] Update AGENTS.md / DESIGN docs if a reusable pattern changed.

# 7. Evidence caveats

- Payload sizes and row counts are estimates from row shape, not measurements; use them directionally and re-measure with the egress meter.
- Every file:line reference reflects the audit date (2026-12-10); re-locate before editing.
- Contrast ratios were computed from the token values in `src/index.css`.
- The audit was read-only: no schema, code or setting was changed.
