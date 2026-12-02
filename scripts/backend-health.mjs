#!/usr/bin/env node
/*
 * Checks the backend the app actually points at, the way the app reaches it.
 *
 * This exists because the backend was gone for weeks and nothing said so. The
 * web app and the landing page are static files on GitHub Pages, so they keep
 * serving perfectly while the database behind them is unreachable: the app
 * loads, the sign-in form renders, and only someone who tries to sign in finds
 * out. Nothing in the repository noticed, and nothing told the owner.
 *
 * Auth and data are probed separately because they fail separately — GoTrue
 * can be up while PostgREST is not, and either one alone makes the app
 * useless. Each probe checks what came back rather than just the status code:
 * point this at any web server and it will answer 200 to both paths, so a
 * status-only check passes against something that is not a backend at all.
 *
 *   node scripts/backend-health.mjs
 *   node scripts/backend-health.mjs --url https://x.supabase.co --key sb_publishable_...
 *
 * Exits non-zero if the backend is not usable. .github/workflows/backend-health.yml
 * runs it on a schedule; the request it makes to the REST endpoint is also real
 * database activity, which is what a Supabase Free project needs to see in
 * order not to pause.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = 20000;

/* Any table does: the point is that PostgREST plans and runs a query against
 * Postgres. RLS keeps the result empty for an anonymous caller, which is the
 * correct answer and still proves the whole path works. */
const PROBE_TABLE = 'buildings';

const warnings = [];

function resolveConfig() {
  const argv = process.argv.slice(2);
  const arg = (name) => {
    const index = argv.indexOf(`--${name}`);
    return index === -1 ? undefined : argv[index + 1];
  };
  // An unset repository secret reaches a workflow step as an empty string, not
  // as an absent variable, so emptiness has to count as "not provided".
  const given = (value) => (value && value.trim() ? value.trim() : undefined);

  let url = given(arg('url')) ?? given(process.env.EXPO_PUBLIC_SUPABASE_URL);
  let key = given(arg('key')) ?? given(process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY);

  if (!url || !key) {
    const envPath = path.join(repoRoot, 'apps/mobile/.env');
    if (fs.existsSync(envPath)) {
      const env = fs.readFileSync(envPath, 'utf8');
      url ??= env.match(/^EXPO_PUBLIC_SUPABASE_URL=(.+)$/m)?.[1]?.trim();
      key ??= env.match(/^EXPO_PUBLIC_SUPABASE_ANON_KEY=(.+)$/m)?.[1]?.trim();
    }
  }

  if (url) {
    const trimmed = url.replace(/\/+$/, '');
    // supabase-js derives every service path from the project root, so a URL
    // that already names a service would send it to /rest/v1/rest/v1.
    const serviceSuffix = trimmed.match(/\/(auth|rest|realtime|storage)\/v1$/);
    if (serviceSuffix) {
      warnings.push(
        `The configured URL ends in /${serviceSuffix[1]}/v1. supabase-js appends the service path itself, so the app would call /${serviceSuffix[1]}/v1/${serviceSuffix[1]}/v1. Use the project root. Checking the root here.`
      );
      url = trimmed.slice(0, -serviceSuffix[0].length);
    } else {
      url = trimmed;
    }
  }

  return { url, key };
}

async function probe({ label, url, headers, validate }) {
  const startedAt = Date.now();
  let response;
  let body;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    body = await response.text();
  } catch (error) {
    // A paused or deleted Supabase project stops resolving in DNS, so the
    // failure arrives as a name lookup error rather than an HTTP status.
    const cause = error.cause?.code ?? error.name;
    return { label, ok: false, ms: Date.now() - startedAt, detail: `${cause}: ${error.message}` };
  }

  const ms = Date.now() - startedAt;

  if (!response.ok) {
    const snippet = body.trim().slice(0, 160).replace(/\s+/g, ' ');
    return { label, ok: false, ms, detail: `HTTP ${response.status}${snippet ? ` — ${snippet}` : ''}` };
  }

  const problem = validate(body);
  if (problem) {
    return { label, ok: false, ms, detail: `answered ${response.status} but ${problem}` };
  }

  return { label, ok: true, ms, detail: `${response.status} in ${ms}ms` };
}

function parseJson(body) {
  try {
    return { value: JSON.parse(body) };
  } catch {
    const snippet = body.trim().slice(0, 60).replace(/\s+/g, ' ');
    return { problem: `the response is not JSON (starts "${snippet}") — this host is not a Supabase backend` };
  }
}

const { url, key } = resolveConfig();

if (!url || !key) {
  console.error('No backend configured. Set EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY,');
  console.error('pass --url and --key, or fill them in apps/mobile/.env.');
  process.exit(2);
}

const headers = { apikey: key, Authorization: `Bearer ${key}` };

const results = [
  await probe({
    label: 'auth (GoTrue)',
    url: `${url}/auth/v1/health`,
    headers,
    validate: (body) => {
      const { value, problem } = parseJson(body);
      if (problem) return problem;
      // GoTrue's health endpoint identifies itself; anything else answering
      // here means the URL points at something that is not the auth service.
      if (!value?.name && !value?.version) return 'the health response names no service';
      return undefined;
    },
  }),
  await probe({
    label: 'data (PostgREST → Postgres)',
    url: `${url}/rest/v1/${PROBE_TABLE}?select=id&limit=1`,
    headers,
    validate: (body) => {
      const { value, problem } = parseJson(body);
      if (problem) return problem;
      // A successful table read is a JSON array. It is normally empty, because
      // RLS gives an anonymous caller no rows — that is a pass, not a failure.
      if (!Array.isArray(value)) return `the query returned ${JSON.stringify(value).slice(0, 120)}`;
      return undefined;
    },
  }),
];

console.log(`\nBackend health — ${url}\n`);
for (const result of results) {
  console.log(`  ${result.ok ? 'ok  ' : 'DOWN'}  ${result.label.padEnd(28)} ${result.detail}`);
}
for (const warning of warnings) {
  console.log(`\n  warning: ${warning}`);
}

const down = results.filter((result) => !result.ok);

/* The workflow's own log is easy to miss; the run summary is what shows up on
 * the Actions page and in the failure email. */
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = results
    .map((result) => `| ${result.label} | ${result.ok ? '✅ up' : '❌ down'} | ${result.detail} |`)
    .join('\n');
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `## Backend health\n\n\`${url}\`\n\n| Service | Status | Detail |\n| --- | --- | --- |\n${rows}\n\n` +
      warnings.map((warning) => `> ⚠️ ${warning}\n\n`).join('') +
      (down.length
        ? '**The app cannot sign anyone in right now.** A Supabase Free project that stops resolving has usually been paused for inactivity — paused is not deleted, and it can be resumed from the dashboard for up to a year. See [`docs/BACKEND_HOSTING.md`](../blob/main/docs/BACKEND_HOSTING.md).\n'
        : '')
  );
}

if (down.length) {
  console.error(`\n${down.length} of ${results.length} services are down. The app loads but cannot sign anyone in.`);
  console.error('If the host does not resolve, the project is most likely paused rather than deleted —');
  console.error('see docs/BACKEND_HOSTING.md for resuming it and for not having this happen again.\n');
  process.exit(1);
}

console.log('\nBackend is up.\n');
