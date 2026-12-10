# Where the backend should live

ComOt's backend has been unreachable for weeks. This is the answer to "find a
more reliable server", and the short version is that reliability is not what
went wrong.

## What actually happened

`mkylsnmdxiwgylsezmdu.supabase.co` does not resolve in DNS. That is what a
**paused** Supabase Free project looks like from outside, and it is also what a
deleted one looks like — the two are indistinguishable without opening the
dashboard.

Supabase pauses a Free project after seven days of low activity. It is a
billing policy, not a failure: during the same period Supabase's own status
page reported 100% uptime for `eu-central-1`, and the incidents it did record
were in Storage and in the Supavisor connection pooler, neither of which this
app uses. Nothing broke. The project was switched off for being quiet, exactly
as documented.

So moving to a "more reliable server" would not have prevented this, and
moving to another free tier would reproduce it. What is needed is a backend
that nobody switches off.

**Before choosing anything, open the Supabase dashboard.** A paused project is
not deleted, and it can be resumed in one click for up to a year after the
pause. If it is listed as paused, the data is still there and the fastest fix
is Resume, then upgrade so it cannot happen again. Only if the project is gone
entirely does this become a rebuild — the schema is all in `supabase/migrations/`,
so a rebuild is not a disaster either, but any real user data would be lost.

## Why a free tier cannot work for this app specifically

A pre-launch app has almost no traffic by definition, which is precisely the
condition that triggers pausing. Two consequences matter:

- **App Review will try to sign in weeks after submission, at a time nobody
  controls.** A reviewer who gets "can't reach the server" rejects under
  guideline 2.1. A backend that switches itself off after a quiet week turns
  that into a matter of chance.
- **The installed web app does not fail honestly.** It is static files on
  GitHub Pages, so it loads, renders and looks fine with a dead backend behind
  it. Anyone who installs it discovers the problem only at sign-in.

## What the app needs from a backend

This constrains the options more than cost does. `supabase-js` is not a
database client; it is a client for three specific services:

| What the app uses | Call sites | Provided by |
| --- | --- | --- |
| REST and RPC over the tables | 30 `.from()` / `.rpc()` | PostgREST |
| Sign-up, sign-in, sessions, OAuth | 19 `supabase.auth.*` | GoTrue |
| Live chat and notification badges | 2 `.channel()` subscriptions | Supabase Realtime |
| Row-Level Security | 46 policies, 56 `auth.uid()` calls | Plain Postgres |
| File storage | none — no buckets exist | — |

The RLS policies and the schema are plain Postgres and move anywhere. The two
API services are what create the switching cost: anything that does not speak
GoTrue's API means rewriting authentication, and anything without Realtime
means chat and notifications stop updating live.

### One constraint worth knowing before you compare

`supabase-js` derives every service URL from a single base URL —
`new URL('auth/v1', baseUrl)`, `new URL('rest/v1', baseUrl)` and so on — and
exposes **no option to point auth at a different host**. Any option that puts
auth and data on separate hostnames therefore needs a gateway in front
presenting one hostname, or a patched client. Supabase's own self-hosted stack
solves this with Kong, which is why self-hosting needs no app change at all.

This corrects [`GCP_MIGRATION.md`](GCP_MIGRATION.md), which says the split can
be handled through the client's `auth` options. It cannot; that plan needs a
gateway adding to it.

## The options

Costs are per month for this app's size, checked against vendor pricing pages
in December 2026.

| Option | Cost | App changes | Who is on call |
| --- | --- | --- | --- |
| **Supabase Pro** | $25 | none | Supabase |
| Supabase Free, again | $0 | none | nobody — and it pauses again |
| Self-hosted Supabase on a VPS | ~$7–12 | none | you |
| Google Cloud (the plan in this repo) | ~$10–20, plus a gateway | gateway + lose Realtime | you, partly |
| Neon | usage-based, ~$5–20 | rewrite all auth | Neon |
| Nhost | free tier pauses; paid from ~$25 | rewrite everything to GraphQL | Nhost |

### Supabase Pro — $25/month

Paid projects are never paused for inactivity. That single sentence is the
entire fix for the problem that took the app down. It also brings daily
backups kept for seven days, 100k monthly active users, and email support.
Nothing in the app changes — same URL shape, same keys, same client.

What it does not bring is a contractual uptime guarantee: Supabase's 99.9% SLA
and its service credits apply to Enterprise only, not to Pro or even to the
$599 Team plan. That is normal at this price across the industry, and it is
worth being clear that no option on this list below Enterprise is buying you an
SLA. What Pro buys is that nobody turns the project off.

Region: the nearest to Israel is Frankfurt (`eu-central-1`); Supabase has no
Middle East region. For an app whose screens are a handful of REST calls, that
is unlikely to be noticeable.

### Self-hosting on a VPS — cheapest, and less reliable

The full Supabase stack runs on a €5–12/month Hetzner box, and because it is
the same stack behind the same Kong gateway, the app needs no changes at all —
Realtime included. It is genuinely the cheapest way to keep every feature.

It is not more reliable, which is the thing being asked for. One server has no
failover: a host failure, a bad update or a reboot takes the app down. A
developer who published four months of data from exactly this setup measured
**98.1% uptime** — around thirty hours of downtime a year, against the ~100%
Supabase Cloud posted over the same period. You also inherit backups, Postgres
upgrades, GoTrue security patches and TLS renewal, and backups you have never
tested restoring are not backups.

Self-host to save money or to control where data sits. Do not self-host to be
more available than a managed provider, because for one person with one box
that is not how it works out.

### Google Cloud — the plan already in this repo

[`GCP_MIGRATION.md`](GCP_MIGRATION.md) has validated Terraform and SQL for
Cloud SQL plus PostgREST and GoTrue on Cloud Run. It gets you a Tel Aviv region
(`me-west1`), no pausing, and backups you control, at roughly Supabase Pro's
price.

Two things to weigh. It drops Realtime, so chat and notification badges refresh
on screen focus instead of live — the app degrades cleanly, but it is a real
feature loss. And it needs the gateway described above, which is cheap as
another Cloud Run service but $18.25/month as a load balancer — enough to push
the total past Supabase Pro. It is also more surface to operate than a managed
backend, for the same money.

Worth it if data residency in Israel is a requirement. Otherwise it is paying
Supabase Pro's price for more work.

### Neon — good database, wrong auth

Neon's Data API is a genuine PostgREST reimplementation, so the 30 data call
sites would work unchanged, and its pricing is attractive. But its auth is
Managed Better Auth, not GoTrue: the 19 auth call sites would be rewritten, and
existing password users cannot be transferred between the two systems. Realtime
equivalent ("Live SQL") is in public beta.

Neon's free tier scales compute to zero after five minutes but resumes
automatically on the next query, which is a much safer idle behaviour than
Supabase's pause. If the app were being started today, Neon would be a
reasonable foundation. Migrating onto it means rewriting authentication for a
problem that $25 solves.

### Nhost

Postgres with a Hasura GraphQL API. Every data call site, the auth layer and
the permission model would be rewritten, and its free tier pauses after a week
of inactivity too. Not a fit.

## Recommendation

**Go to Supabase Pro.** It is the only option that fixes the actual failure —
a project being switched off — without touching a line of application code,
and it is the only one that does not hand you an operations job. At $25/month
against a day of migration work plus an ongoing on-call obligation, the
alternatives are more expensive, not less.

Revisit it if one of these becomes true: the bill grows past roughly $100/month
and self-hosting's savings start to matter; or Israeli data residency becomes a
requirement, in which case the GCP plan in this repo is already most of the
way written.

### Doing it

1. Open the dashboard. If the project is paused, **Resume** it — the data is
   intact.
2. Upgrade the organization to Pro, in *Billing settings*. Paid projects are
   not paused.
3. If the project is gone instead, create a new one and follow
   [`../supabase/README.md`](../supabase/README.md) to apply the migrations.
   Put the new project root in `apps/mobile/.env` — the root, not a
   `/rest/v1` path, because `supabase-js` appends the service path itself.
4. `pnpm backend:health` to confirm both services answer.
5. Create the App Review demo account on it, as
   [`APP_STORE.md`](APP_STORE.md) describes.

The Cloud Agent secrets currently hold the same dead project ref, and
`EXPO_PUBLIC_SUPABASE_URL` there has `/rest/v1/` on the end, which would make
the app request `/rest/v1/rest/v1/...`. Fix or remove them when the new
backend exists.

## Not finding out next time

`pnpm backend:health` probes auth and data separately and checks what comes
back, rather than trusting a status code — point it at any web server and a
status-only check would pass. `.github/workflows/backend-health.yml` runs it
every six hours and fails loudly, which emails the repository owner.

Two honest limits on that. GitHub does not promise punctual cron, and it
disables scheduled workflows after 60 days without repository activity, so
this is a safety net rather than real monitoring. For an app with users, add a
free external monitor — UptimeRobot, Better Stack and others all have free
tiers — pointed at `https://<project-ref>.supabase.co/auth/v1/health`, which
needs no credentials and is unaffected by that.

The same scheduled run is also database activity, which helps keep a Free
project from pausing. Do not rely on it: owners have reported Free projects
paused despite steady API traffic, and the only supported way to stop pausing
is a paid plan.
