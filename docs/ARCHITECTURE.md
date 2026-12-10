# ComOt Architecture

ComOt is a private project. This document describes the architecture of the ComOt application as it exists in this repository. Counts and behaviours were taken from the code (migrations, workflows, `app.json`, `eas.json`, the `apps/mobile/src` tree). Where something could not be confirmed it is flagged.

## 1. Overview and goals

ComOt is a building-management ("va'ad bayit") app for residential buildings in Israel. A building has a committee and tenants (owners or renters). The app gives them one place for:

- onboarding via an invite code, with committee approval of new members
- chat (a building channel, extra channels, direct messages, per-event channels)
- fault reporting with a status timeline
- events and polls
- budget, monthly fees and payment tracking
- a vendor marketplace, where a committee can match and book a vendor for a fault
- notifications, including scheduled fee reminders
- account deletion, to satisfy App Store guideline 5.1.1(v)

Hebrew is the default language and the UI is right-to-left. English is also supported.

Design goals visible in the code:

1. **One codebase, three targets.** Expo (React Native) produces iOS, Android and a web PWA.
2. **No custom server.** All business rules live in Postgres (RLS, `security definer` RPCs, triggers). The backend is Supabase (Postgres, Auth, Realtime).
3. **Security by the database.** The client holds only a public URL and a publishable key. Client role checks are cosmetic.
4. **Cheap to operate.** There are no Edge Functions, no storage buckets and no server processes of our own.

## 2. System context

```mermaid
flowchart LR
  subgraph Clients
    IOS[iOS app]
    AND[Android app]
    PWA[Web PWA on GitHub Pages]
  end
  subgraph Supabase["Supabase project"]
    REST[PostgREST]
    AUTH[GoTrue Auth]
    RT[Realtime]
    PG[(Postgres: RLS, RPCs, triggers, pg_cron)]
  end
  IOS & AND & PWA -->|supabase-js: from, rpc| REST
  IOS & AND & PWA -->|auth, PKCE OAuth| AUTH
  IOS & AND & PWA -->|postgres_changes| RT
  REST --> PG
  AUTH --> PG
  RT --> PG
  GH[GitHub Actions] -->|deploy-web| PWA
  GH -->|EAS build / submit / update| EAS[Expo EAS]
  EAS --> ASC[App Store Connect / TestFlight]
  EAS --> PLAY[Google Play]
  GH -->|health probe every 6h| AUTH
  OAUTH[Google / Apple / Facebook] --> AUTH
```

External actors are the three OAuth providers, Expo EAS (cloud builds), the two stores, and GitHub (CI, Pages hosting). The repo defines no server of its own that the app talks to.

## 3. Monorepo layout

The repo is a pnpm workspace (`pnpm@10.33.3`) with `node-linker=hoisted`, because Expo and React Native need a flat `node_modules`. Turbo is used only for the `typecheck` and `lint` tasks, not for builds.

| Path | Role |
|---|---|
| `apps/mobile` | The Expo app (iOS, Android, web). |
| `apps/landing` | Static marketing site (`index`, `download`, `privacy`, `support`). No build step. |
| `packages/shared` | `@comot/shared`. Shared TypeScript types, consumed directly from `src/index.ts` with no build step. |
| `supabase/` | `config.toml`, 6 migrations, `seed.sql`, SQL tests. No Edge Functions. |
| `deploy/gcp/` | Alternative Google Cloud backend (Terraform plus SQL). Not the recommended path. |
| `scripts/` | `backend-health.mjs`, `release-check.mjs`. |
| `docs/` | Product spec, tech stack, hosting, distribution and store documents. |
| `.github/workflows/` | 6 workflows: `ci`, `deploy-web`, `backend-health`, `mobile-build`, `mobile-submit`, `mobile-update`. |

## 4. Client architecture

### 4.1 Stack

Expo SDK `~56.0.11`, React Native `0.85.3`, React `19.2.3`, `react-native-web ~0.21`, `expo-router ~56.2.10`, `@supabase/supabase-js ^2.108.1`, `i18next` with `react-i18next`, TypeScript `~6.0.3` in strict mode. `app.json` enables `typedRoutes` and `reactCompiler`. The app has no babel config of its own, so whether the compiler runs at build time was not verified.

Notably absent: React Query or SWR, a UI kit, an icon library, and custom fonts. `expo-font`, `expo-symbols`, `expo-glass-effect` and `expo-system-ui` are declared in `package.json` but not imported.

### 4.2 Routing and guards

`src/app/` is file-based routing (40 route files). Groups: `(auth)`, `(onboarding)`, `(tabs)` (home, chat, events, budget, more), `(vendor)`, and feature folders `tenants`, `chat`, `faults`, `events`, `budget`, `payments`, `reports`, `notifications`.

`_layout.tsx` runs `initI18n()`, wraps the tree in `AuthProvider`, and then `RootNavigator` uses `Stack.Protected` guards instead of manual redirects:

| Guard | Screens that exist in the stack |
|---|---|
| not signed in | `(auth)` |
| `needsOnboarding` (signed in, not an active member, not a vendor) | `(onboarding)` |
| `isVendor` (signed in, not an active member, has a vendor row) | `(vendor)` |
| `isActiveMember` | `(tabs)`, `tenants`, `chat`, `faults`, `events`, `budget`, `payments`, `reports` |
| signed in | `notifications` |

Active membership beats vendor: a user with both lands in the member UI. Committee and tenant users share the same screen set. There is no route-level role gating.

```mermaid
stateDiagram-v2
  [*] --> Loading: app start
  Loading --> SignedOut: no session
  SignedOut --> NeedsOnboarding: sign in, no membership or vendor
  NeedsOnboarding --> ActiveCommittee: create_building
  NeedsOnboarding --> Pending: join_building
  Pending --> ActiveTenant: approve_member then refresh()
  NeedsOnboarding --> Vendor: vendors insert then refresh()
```

### 4.3 Auth context

`lib/auth.tsx` holds `session`, `profile`, `membership` (with its building) and `vendor`. On start it calls `getSession()`, loads the account with `Promise.all` over profile, membership and vendor, and then subscribes to `onAuthStateChange`. Screens that change the user's state (create or join a building, vendor signup, the pending-status check) call `refresh()`, which moves the guards.

Sign-in methods are email and password plus Google, Apple and Facebook. On web, OAuth redirects the browser. On native it uses PKCE through `expo-web-browser` and `exchangeCodeForSession`. There is no native Apple SDK path; Apple sign-in uses the same web OAuth flow.

The model is one building per user: `fetchMyMembership` takes the newest `pending` or `active` membership. A `vendor` is not a role but a separate `vendors` row.

### 4.4 Data-access layer

All Supabase calls live in `apps/mobile/src/lib/` (13 files). Screens never call `supabase.from`, `.rpc` or `.channel` directly. Conventions:

- plain async functions that return types from `@comot/shared` and throw the raw Supabase error
- select strings as module constants with PostgREST joins (for example `profile:profiles (...)`)
- simple writes go directly to tables; anything needing authorisation logic or several writes goes through an RPC
- input is trimmed, and empty optional fields become `null`

The client calls 19 distinct RPCs, listed in section 5.4. `fees.ts` holds pure fee-period arithmetic (`'YYYY-MM'` periods, 12 months of history, cut off at the join month), and `budget.ts` computes summaries on the client.

### 4.5 Data loading and realtime

Each screen keeps its data in `useState` and reloads inside `useFocusEffect`. Independent reads use `Promise.all`, and after a mutation the screen refetches. There is no cache, retry, optimistic update (apart from restoring a chat draft on failure) or pagination. The only limits are 50 messages, 50 notifications and 100 budget entries.

Realtime is used in exactly two places, both `INSERT` listeners:

- `messages:<conversationId>` in the chat thread. The handler refetches the message by id, because the payload lacks the joined sender profile, and de-duplicates by id.
- `notifications:<userId>` on the dashboard, which refreshes the unread badge.

The publication also includes `faults`, `fault_updates`, `poll_votes` and `polls`, but the client does not subscribe to them.

### 4.6 Error handling

`lib/errors.ts` provides `isOfflineError` (any `TypeError` or a "failed to fetch" style message, which also covers a paused free-tier Supabase project), `alertBox` (`window.alert` on web, `Alert.alert` natively) and the `useErrorAlert` hook. Server messages such as `not authorized` reach the user verbatim. Some screens deliberately swallow errors and show an empty state instead (chat load, notifications).

## 5. Backend and data model

The backend is a hosted Supabase project. There is no custom server code. `supabase/README.md` states that the repo does not deploy the database: merging to `main` redeploys the web app and landing page only, and migrations are applied once to a project.

### 5.1 Migrations

| File | Contents |
|---|---|
| `0001_init.sql` | `profiles`, `buildings`, `apartments`, `memberships`, `committee_handovers`; `set_updated_at` and `handle_new_user` triggers; RLS helpers; onboarding and handover RPCs |
| `0002_chat_faults.sql` | conversations, members, messages, faults, fault updates; `get_or_create_dm`, `update_fault_status`; redefined `create_building` that adds a `#general` channel; Realtime |
| `0003_events_polls_budget.sql` | events, polls, options, votes, budget entries, fee payments; poll and fee RPCs |
| `0004_vendors.sql` | `vendors`, `building_vendors`, `fault_bookings`; `match_vendors`, `book_vendor`, `respond_booking` |
| `0005_notifications.sql` | `notifications`, 8 fan-out triggers, `run_fee_reminders` with pg_cron, event channels |
| `0006_account_deletion.sql` | `account_deletion_preview`, `delete_own_account` |

Verified totals: 20 tables (all with RLS), 46 policies (12, 10, 14, 8, 2 and 0 per migration, which I re-counted from `create policy` statements), 8 enums, 23 explicit indexes, 16 triggers and 39 `create function` statements (38 distinct, because `create_building` is redefined). `supabase/README.md` quotes 49 indexes, presumably including implicit key indexes.

### 5.2 Tables by domain

- **Identity and tenancy:** `profiles` (PK references `auth.users`, cascade; language `he` or `en`), `buildings` (unique `invite_code`, fee amount, due day 1 to 28, fee frequency), `apartments` (unique per building and number), `memberships` (unique per building and user; role, tenant type, status), `committee_handovers`.
- **Chat:** `conversations` (channel or DM; nullable unique `event_id`), `conversation_members` (DM participants only), `messages` (body 1 to 4000 chars).
- **Faults:** `faults`, `fault_updates` (a timeline; `status` is null for plain notes).
- **Events and polls:** `events`, `polls`, `poll_options`, `poll_votes` (one vote per user per poll).
- **Money:** `budget_entries` (amount above 0, optional `fault_id`), `fee_payments` (unique per apartment and `YYYY-MM` period).
- **Marketplace:** `vendors` (global, one per user, `categories` as a GIN-indexed `text[]`), `building_vendors`, `fault_bookings` (snapshot columns for fault title, category and city; a partial unique index allows at most one live booking per fault).
- **Notifications:** `notifications` (user, nullable building, free-text `kind`, jsonb `payload`, `read_at`).

Eight enums: `membership_role` (committee, tenant), `tenant_type` (owner, renter), `membership_status` (pending, active, rejected, removed), `conversation_kind`, `fault_status` (reported, in_progress, resolved, closed), `event_kind`, `event_recurrence`, `budget_kind`. Fault, vendor and budget categories, fee frequency, handover, poll and booking statuses are `text` with `CHECK` constraints.

```mermaid
erDiagram
  AUTH_USERS ||--|| PROFILES : "id (cascade)"
  BUILDINGS ||--o{ APARTMENTS : has
  BUILDINGS ||--o{ MEMBERSHIPS : has
  PROFILES ||--o{ MEMBERSHIPS : user_id
  BUILDINGS ||--o{ COMMITTEE_HANDOVERS : has
  BUILDINGS ||--o{ CONVERSATIONS : has
  CONVERSATIONS ||--o{ CONVERSATION_MEMBERS : "DM participants"
  CONVERSATIONS ||--o{ MESSAGES : has
  EVENTS |o--o| CONVERSATIONS : "event_id"
  BUILDINGS ||--o{ FAULTS : has
  FAULTS ||--o{ FAULT_UPDATES : timeline
  BUILDINGS ||--o{ EVENTS : has
  EVENTS |o--o{ POLLS : "event_id"
  POLLS ||--o{ POLL_OPTIONS : has
  POLLS ||--o{ POLL_VOTES : has
  BUILDINGS ||--o{ BUDGET_ENTRIES : has
  FAULTS |o--o{ BUDGET_ENTRIES : "fault_id"
  APARTMENTS ||--o{ FEE_PAYMENTS : "per period"
  PROFILES ||--o| VENDORS : "user_id"
  BUILDINGS ||--o{ BUILDING_VENDORS : book
  VENDORS ||--o{ BUILDING_VENDORS : in
  FAULTS ||--o{ FAULT_BOOKINGS : booked
  VENDORS ||--o{ FAULT_BOOKINGS : receives
  PROFILES ||--o{ NOTIFICATIONS : user_id
```

Foreign keys to `profiles` are cascade or set null, with the audit columns (`created_by`, `added_by`, `marked_by`) set null. This is what makes account deletion a single delete.

### 5.3 Triggers, Realtime and cron

- `set_updated_at` on seven tables.
- `on_auth_user_created` runs `handle_new_user`, which creates the `profiles` row from `full_name` or `name` and `avatar_url` in the user metadata. It covers both email signup and social login.
- Eight notification triggers call `notify_users`: pending member (to committee), member decision (to applicant), fault reported (committee except reporter), fault status (reporter), handover (successor), new poll (active members except creator), new booking (vendor), booking response (committee).
- Realtime: the migrations add tables to `supabase_realtime` inside an existence guard, so they are no-ops on plain Postgres. Published tables are `messages`, `faults`, `fault_updates`, `poll_votes`, `polls`, `notifications`.
- pg_cron: `run_fee_reminders()` runs as job `comot-fee-reminders` at `0 8 * * *`, only if the extension exists. It sends a `fee_due` notification to each active member with an apartment when today equals the building's `fee_due_day`, the fee is above 0, no payment exists for the month and no reminder was already sent.

### 5.4 Security-definer RPCs

All set `search_path = public` and re-check the caller inside the body.

| Domain | RPCs | Authority |
|---|---|---|
| Onboarding | `create_building`, `get_building_by_invite_code`, `join_building` | Any signed-in user. `create_building` makes the caller active committee and creates `#general`. |
| | `approve_member` | Committee |
| Handover | `request_handover` | Committee. The successor must be an active member other than the caller. |
| | `respond_handover` | Successor only. On accept the roles swap. |
| Chat | `get_or_create_dm`, `get_or_create_event_channel` | Active members |
| Faults | `update_fault_status` | Committee. Writes a timeline row. |
| Polls | `create_poll` (at least 2 options), `close_poll` | Committee |
| | `vote`, `poll_results` | Active members. Voting needs an open poll. |
| Budget | `mark_fee_paid` | Committee. Idempotent; writes an income entry only when the payment is new. |
| Vendors | `match_vendors` | Active members. Ranks preferred, then the building's book, then same city. |
| | `book_vendor` | Committee. Sets the fault to `in_progress`. |
| | `respond_booking` | The owning vendor |
| Account | `account_deletion_preview`, `delete_own_account` | The caller |
| Internal | `notify_users`, `committee_ids`, `active_member_ids`, `run_fee_reminders` | Used by triggers and cron, not meant for clients |

### 5.5 Account deletion

`delete_own_account()` requires `auth.uid()`, first checks every building for the blocking condition (the caller is the only active committee member and other active members exist) and raises `committee_handover_required: <names>` if any block it. It then deletes buildings where the caller is the last active member and finally runs `delete from auth.users`, whose cascades remove the rest and drop `auth.sessions`. An issued access token stays valid until it expires, so the client signs out immediately.

### 5.6 Local stack, seed and tests

`supabase/config.toml`: project id `comot`, API 54321, DB 54322 (Postgres 17), Studio 54323, storage disabled, site URL `http://localhost:8081`, redirect allow-list `http://localhost:8081` and `comot://`, minimum password length 4, email confirmation off.

`seed.sql` inserts 16 accounts directly into `auth.users` (7 residents or committee, 9 vendors) with public passwords, so it must never be loaded into a real project. It builds one building with 8 apartments and a representative spread of every domain, using fixed ids.

`supabase/tests/` holds plain SQL run with `psql` on Postgres 16: `setup.sql` stubs the auth environment (including `auth.uid()` reading `test.uid` and an RLS-subject `app_user` role), `smoke.sql` through `smoke6.sql` cover each migration, and `seed_check.sql` verifies the seed. These run in CI; I did not run them while writing this document.

## 6. Security model

**Tenancy.** Multi-tenancy is a `building_id` on every building-scoped row, enforced by RLS. There is no application-side tenant filter.

**Helpers.** All are `security definer`, `stable`, `search_path = public`, keyed off `auth.uid()`, so they read `memberships` without recursing into its own policy: `is_member` (pending or active), `is_active_member`, `is_committee`, `shares_building_with`, `can_access_conversation`.

**Tiers.**

- *Pending members* can read their own membership plus the building and apartments they applied to, and nothing else.
- *Active members* read faults, events, polls, budget, fees and the vendor book, and can insert their own messages, faults and plain fault notes.
- *Committee* adds direct writes to buildings, apartments, memberships, events, polls, poll options, budget entries, building vendors and channels (the `general` channel cannot be deleted).
- Some tables have no insert or update policy, so only RPCs write them: `committee_handovers`, `poll_votes`, `fee_payments`, `fault_bookings`, `notifications`, and DM conversations and members.
- *Notifications* are strictly personal.
- *Vendors* are global: any signed-in user can read, and only the owner can write. A vendor reads bookings through snapshot columns and never needs access to `faults`.
- *Poll privacy:* raw votes are visible to the voter, and to the committee only for non-anonymous polls. Aggregates come from `poll_results()` without identities.

**Keys.** The client has only `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_ANON_KEY`. Both ship in every bundle by design, which is why `apps/mobile/.env` is committed with a header forbidding the service-role key. CI secrets (EAS token, App Store Connect API key, Google service account) are written to a `chmod 700` temp directory during the job and never committed.

**Client checks are cosmetic.** About 12 places test `membership?.role === 'committee'` to show or hide controls. A tenant who navigates to a committee screen still hits RLS and the RPC authority checks.

**Session storage.** Native sessions are in AsyncStorage (unencrypted), not SecureStore. Web uses `localStorage`.

## 7. Key flows

### 7.1 Onboarding

A new user signs in and sees the onboarding index (redirected to `pending` if a pending membership exists). They choose one of: create a building (RPC makes them active committee), join with an invite code (RPC inserts a pending tenant), or register as a vendor (direct insert into `vendors`). Joining leaves the user on the pending screen, where they must press "check status", which calls `refresh()`. There is no polling or realtime there. When the committee runs `approve_member`, the next refresh flips the guard to `(tabs)`.

### 7.2 Realtime chat message

```mermaid
sequenceDiagram
  actor A as Sender
  participant LC as lib/chat.ts
  participant DB as Supabase (RLS, Realtime)
  actor B as Other member
  A->>LC: load() last 50 messages
  A->>LC: subscribeToMessages(id)
  B->>LC: subscribeToMessages(id)
  A->>LC: sendMessage()
  LC->>DB: insert into messages (sender_id = auth user)
  DB-->>B: postgres_changes INSERT (new.id)
  B->>LC: fetchMessageById(id)
  LC-->>B: message with sender, appended if not present
  DB-->>A: same event, de-duplicated by id
```

On a send failure the draft is restored and no alert is shown.

### 7.3 Fault report to resolution

```mermaid
sequenceDiagram
  actor R as Resident
  participant DB as Postgres
  actor C as Committee
  R->>DB: insert into faults
  DB->>DB: trigger notify_fault_reported
  DB-->>C: notifications INSERT, badge refresh
  C->>DB: rpc update_fault_status
  DB->>DB: is_committee check, update fault, insert timeline row
  DB->>DB: trigger notify_fault_status
  DB-->>R: notification
```

The committee can also call `match_vendors` and `book_vendor`. The booking triggers notify the vendor, and the vendor's `respond_booking` notifies the committee.

### 7.4 Monthly fees

The committee marks fees paid from `budget/fees`, which calls `mark_fee_paid` and creates an income budget entry once. Members see their own history on `payments`. On the due day, pg_cron notifies members whose payment is missing.

## 8. i18n, RTL and design system

**i18n.** `lib/i18n.ts` registers `he` and `en` bundles statically, with `fallbackLng` and the default language both `he`. The device locale is deliberately ignored, because deriving language from the device opened a Hebrew building's app in English on an English phone. The choice is saved in AsyncStorage under `comot-lang`. Both locale files have 304 strings and the same 18 top-level namespaces (I compared top-level keys only).

**RTL.** Only `he` is RTL. On web, `applyDirection` sets `dir` and `lang` on the document, and `public/index.html` and the manifest are RTL from the start. On native it calls `I18nManager.allowRTL` and `forceRTL`, and a direction change takes effect only after an app restart. Layout relies on React Native mirroring flex rows. Many styles set `textAlign: 'left'` (around 100 occurrences across screens and `ui.tsx`); how those render in RTL was not tested.

**Design system.** It is hand-built from `StyleSheet`. `src/theme.ts` (the "Clean Ledger" direction from `docs/DESIGN_PROPOSALS.md`) defines 18 colour tokens (primary `#4F46E5`), radii, spacing and typography. `src/components/ui.tsx` exports `Screen`, `Card`, `SectionTitle`, `Button`, `TextField`, `Tag`, `Segmented`, `EmptyState` and `Banner`. Emoji stand in for icons. There is a single light palette and no dark theme, although `app.json` sets `userInterfaceStyle: "automatic"` and the status bar is hard-coded dark.

**Platform split.** The only `.web` file is `date-time-field.web.tsx` (a native `datetime-local` input). The native version uses `@expo/ui` in two steps (date, then time) because `mode="datetime"` drops the time on Android. Other differences are `Platform.OS` branches for alerts, clipboard and keyboard avoidance.

## 9. Build, deploy and environments

**Environments.** Local development uses the Supabase stack at `http://127.0.0.1:54321` through `apps/mobile/.env` (currently an uncommitted modification; the old hosted free-tier project's values are in `.env.cloud.bak`). The deployed web and EAS builds inline whatever `.env` held at build time, and `eas.json` has no `env` blocks. CI database tests use throwaway Postgres 16 containers.

**CI (`ci.yml`)**, on push to `main` and every PR, with three jobs: typecheck and lint; a web export plus `check-web-install.mjs`; and database tests (smoke tests, a GCP deploy-chain test, and seed verification). There are no app unit or end-to-end tests.

**Web (`deploy-web.yml`).** On push to `main`, it exports with `--base /ComotV2/app`, places the landing site at the root and the app at `/app/`, copies the app's `index.html` to `404.html` as an SPA fallback, and deploys to GitHub Pages. `export-web.mjs` rebases absolute paths and stamps the service worker with a build id and the hashed asset list. The service worker (`comot-<build>` cache) makes the PWA installable and offline-capable. URLs: `https://asscobara.github.io/ComotV2` and `.../app/`.

**Native (EAS).** `eas.json` has profiles `base`, `development`, `simulator`, `preview` and `production` (store distribution, auto-increment, remote versioning), and submit profiles `production` and `production-ci` (App Store Connect API key, Google service account, Android internal track as a draft). Three manual workflows drive it: `mobile-build`, `mobile-submit` and `mobile-update` (JS-only OTA). Bundle id and package are both `com.comot.app`, scheme `comot`.

```mermaid
flowchart TD
  PR[Push / PR] --> CI[ci.yml]
  CI -->|merge to main| DW[deploy-web.yml] --> GHP[GitHub Pages: landing + PWA]
  MAN{{workflow_dispatch}} --> MB[mobile-build] & MS[mobile-submit] & MU[mobile-update]
  MB --> EAS[Expo EAS]
  MS --> EAS
  EAS --> TF[TestFlight] & PLAY[Play internal track]
  MU --> OTA[OTA JS update]
  CRON[backend-health every 6h] --> BE[(Backend)]
```

**Manual steps** that automation cannot do: enrol in the Apple Developer Program, create the App Store Connect record, run `eas init` and commit the result, create a Play Console account and service account, complete both store listings, and paste the final store URL into `STORE_LINKS` in `apps/landing/download.html`. `pnpm release:check` lists open blockers.

## 10. Backend hosting decision and deployment topology

**What the app needs:** PostgREST (about 57 `.from()` and `.rpc()` call sites), GoTrue (about 22 `supabase.auth.*` call sites), Realtime for chat and the notification badge, 46 RLS policies, and `pg_cron` for fee reminders. It needs no file storage and no Edge Functions.

**Decision.** `docs/BACKEND_HOSTING.md` compares six options and recommends **Supabase Pro** at about $25 per month. Reasons: no pausing, no application changes, and migrations that apply as written. The nearest region is Frankfurt (`eu-central-1`). The free tier is cheaper but pauses when idle. That pause is why the earlier hosted project stopped resolving, and the client's offline detection mentions it. The user preferred a free host, so the free tier remains an option with that known risk; the health-check workflow reduces but does not remove it.

| Option | Cost per month | Verdict |
|---|---|---|
| Supabase Pro | about $25 | Recommended |
| Supabase Free | $0 | Pauses when idle |
| Self-hosted Supabase on a VPS | about $7 to 12 | More operations work |
| Google Cloud (`deploy/gcp`) | about $10 to 20 plus a gateway | Drops Realtime |
| Neon | about $5 to 20 | Needs an auth rewrite |
| Nhost | from about $25 | Needs a GraphQL rewrite |

**Topology (primary).** A single Supabase project provides the REST, auth and realtime endpoints from one base URL, which is what `supabase-js` requires. Migrations `0001` to `0006` are applied once; the seed is never applied. Auth providers (Google, Apple, Facebook) are enabled in the dashboard, and `comot://` plus the web URL are added to the redirect allow-list. Production clients get the project URL and publishable key through `.env` at build time.

**Alternative topology (`deploy/gcp`).** Terraform (`>= 1.5`, providers google `~> 6.0`, random `~> 3.6`) defines Cloud SQL Postgres 17 (`db-f1-micro`, zonal, point-in-time recovery, 14 backups), a Cloud Run PostgREST service (`comot-api`), a Cloud Run GoTrue service (`comot-auth`), Secret Manager entries and a service account. The migrations need no edits. Limitations: Realtime is dropped, so chat and badges refresh only on focus; both services are public, with security resting on JWT plus RLS; and `supabase-js` has no option for a separate auth host, so a gateway is needed in front, which the Terraform does not define. DB passwords and the SMTP password are passed as plain environment values rather than read from Secret Manager.

**Monitoring.** `backend-health.mjs` probes `/auth/v1/health` and a REST read, checks content rather than only status codes, and exits 1 on failure or 2 on a configuration error. `backend-health.yml` runs it every six hours (cron is not punctual and is disabled after 60 days of repo inactivity). An external uptime monitor is recommended but not configured.

As of this writing, no hosted production backend is recorded in the repo.

## 11. Known gaps and risks

1. **No production backend yet.** The working-tree `.env` points at localhost. A web deploy built from that value would inline `http://127.0.0.1:54321` in the public bundle, so confirm what `HEAD` holds before relying on the deploy.
2. **EAS is not linked.** `app.json` has no `owner` or `extra.eas.projectId`, so all three mobile workflows fail until `eas init` is run and committed. Store credentials and the five GitHub secrets are also needed.
3. **Function privileges.** No migration contains `grant` or `revoke`, so RPCs rely on default execute privileges and on their internal checks. Internal functions such as `notify_users` are therefore executable by clients unless revoked.
4. **Broad membership update.** `memberships_update` lets the committee change any column of a member row in its building, not just `status`.
5. **Transient errors look like "no account".** If the profile or membership fetch fails, the user is routed to onboarding with no retry or error state.
6. **Silent OAuth cancel.** A cancelled or failed native OAuth returns without any message.
7. **Native tokens unencrypted.** Sessions are in AsyncStorage rather than SecureStore.
8. **Weak password policy locally.** The local minimum is 4 characters; check the hosted project's setting.
9. **Limited realtime and no cache.** Faults, events, polls, budget and tenants update only on focus or after the user's own action. The pending screen needs a manual refresh.
10. **No dark mode**, emoji icons, and layout direction that flips only after restart on native.
11. **Test coverage.** There are no app tests, and database coverage is SQL smoke scripts only. `ci.yml` hard-codes the migration list in two of three database steps, so a new migration must be added by hand.
12. **Unpinned tooling.** All EAS workflows use `eas-cli@latest`.
13. **Documentation drift.** `GCP_MIGRATION.md` and `BACKEND_HOSTING.md` disagree on whether the auth URL split can be handled by client options (the latter says no) and on the Realtime subscription count (2 vs 3; the data-layer review found 2). `TECH_STACK.md` lists Edge Functions, Storage, push notifications and Sentry as intended, but none exist in the repo. There are no push notifications; "notifications" are in-app rows only.
14. **Seed safety.** `seed.sql` creates accounts with public passwords and must never reach a real project.

## 12. Glossary

| Term | Meaning |
|---|---|
| Committee (va'ad) | The elected members who manage a building. They hold the `committee` membership role. |
| Tenant | A resident who is an owner or renter without committee powers. |
| Membership | A user's link to a building, with role and status (pending, active, rejected, removed). |
| Handover | Transfer of the committee role to another active member, which the successor must accept. |
| Invite code | A short hex code on a building used to look it up and request to join. |
| Vendor | A service provider (plumbing, electricity and so on) with a global profile, bookable by committees. |
| Booking | A committee's request to a vendor for a fault. The vendor accepts or declines. |
| RLS | Postgres Row-Level Security. The primary authorisation layer. |
| Security definer | A Postgres function that runs with its owner's rights, used for RPCs that re-check the caller. |
| RPC | A Postgres function called through PostgREST with `supabase.rpc`. |
| Anon / publishable key | The public client key. It is safe to ship because RLS protects data. |
| Service-role key | The secret key that bypasses RLS. It must never be in the client or repo. |
| PKCE | The OAuth code-exchange flow used for native social login. |
| EAS | Expo Application Services: cloud builds, store submission and OTA updates. |
| OTA | Over-the-air JavaScript update that ships without a store release. |
| PWA | Progressive web app: the installable web build served from GitHub Pages. |
| GoTrue | The Supabase auth server. |
| PostgREST | The service that exposes Postgres tables and functions as a REST API. |
