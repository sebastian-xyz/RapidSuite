#!/usr/bin/env node
// check-dependency-cooldown.mjs
//
// Supply-chain gate: fails when a registry dependency in package-lock.json or
// Cargo.lock was published less than N days ago (default 14). The only way past
// the gate is a documented security exception in security/cooldown-exceptions.json.
//
// - No dependencies, Node >= 20 (uses the built-in fetch).
// - npm publish times come from the npm registry ("time" map of the packument).
// - Crate publish times come from the crates.io sparse index ("pubtime"),
//   falling back to the crates.io API (rate limited to 1 request per second).
// - Fails closed: an unknown publish time counts as a violation.
//
// Exit codes: 0 = ok, 1 = policy violations, 2 = usage, config or network error.

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const DEFAULTS = Object.freeze({
  days: 14,
  npmLock: 'package-lock.json',
  cargoLock: 'src-tauri/Cargo.lock',
  exceptions: 'security/cooldown-exceptions.json',
  concurrency: 8,
});

const USER_AGENT = 'rapidsuite-dependency-cooldown-check (https://github.com/sebastian-xyz/RapidSuite)';
const NPM_REGISTRY = 'https://registry.npmjs.org/';
const CRATES_INDEX = 'https://index.crates.io/';
const CRATES_API = 'https://crates.io/api/v1/crates/';
const CRATES_IO_SOURCES = [
  'registry+https://github.com/rust-lang/crates.io-index',
  'sparse+https://index.crates.io/',
];
const ADVISORY_RE = /^(GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CVE-\d{4}-\d{4,}|RUSTSEC-\d{4}-\d{4}|UPSTREAM-YANK-[a-z0-9._-]+#\d+)$/i;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const CRATES_API_INTERVAL_MS = 1100;

const HELP = `Usage: node scripts/check-dependency-cooldown.mjs [options]

Checks that every registry dependency was published at least N days ago.

Options:
  --days <n>            Minimum age in days (default: file setting or ${DEFAULTS.days})
  --npm-lock <path>     npm lockfile (default: ${DEFAULTS.npmLock})
  --cargo-lock <path>   Cargo lockfile (default: ${DEFAULTS.cargoLock})
  --no-npm              Skip npm
  --no-cargo            Skip Cargo
  --exceptions <path>   Exceptions file (default: ${DEFAULTS.exceptions})
  --since <git-ref>     Only check versions that are new compared to <git-ref>
  --concurrency <n>     Parallel registry requests (default: ${DEFAULTS.concurrency})
  --json                Print a JSON report instead of text
  -h, --help            Show this help

Exit codes: 0 ok, 1 violations, 2 usage/config/network error.`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = {
    days: null,
    npmLock: DEFAULTS.npmLock,
    cargoLock: DEFAULTS.cargoLock,
    npm: true,
    cargo: true,
    exceptions: DEFAULTS.exceptions,
    since: null,
    concurrency: DEFAULTS.concurrency,
    json: false,
  };
  const takeValue = (i, flag) => {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--days': opts.days = positiveInt(takeValue(i, arg), arg); i += 1; break;
      case '--npm-lock': opts.npmLock = takeValue(i, arg); i += 1; break;
      case '--cargo-lock': opts.cargoLock = takeValue(i, arg); i += 1; break;
      case '--no-npm': opts.npm = false; break;
      case '--no-cargo': opts.cargo = false; break;
      case '--exceptions': opts.exceptions = takeValue(i, arg); i += 1; break;
      case '--since': opts.since = takeValue(i, arg); i += 1; break;
      case '--concurrency': opts.concurrency = positiveInt(takeValue(i, arg), arg); i += 1; break;
      case '--json': opts.json = true; break;
      case '-h':
      case '--help': opts.help = true; break;
      default: throw new UsageError(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function positiveInt(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${flag} must be a non-negative integer`);
  return n;
}

// ---------------------------------------------------------------- lockfiles

/** package-lock.json (lockfileVersion 2 or 3) -> [{ ecosystem, name, version, registry }] */
export function parseNpmLock(text) {
  const lock = JSON.parse(text);
  if (!lock.packages || typeof lock.packages !== 'object') {
    throw new Error('package-lock.json has no "packages" map (lockfileVersion 2 or 3 required)');
  }
  const entries = new Map();
  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (key === '' || pkg.link || pkg.inBundle || !pkg.version) continue;
    const name = pkg.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const registry = typeof pkg.resolved === 'string' && pkg.resolved.startsWith(NPM_REGISTRY);
    const id = `${name}@${pkg.version}`;
    if (!entries.has(id)) {
      entries.set(id, { ecosystem: 'npm', name, version: pkg.version, registry, source: pkg.resolved ?? null });
    }
  }
  return [...entries.values()];
}

/** Cargo.lock -> [{ ecosystem, name, version, registry }]; path dependencies are skipped. */
export function parseCargoLock(text) {
  const entries = new Map();
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const field = (key) => block.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm'))?.[1] ?? null;
    const name = field('name');
    const version = field('version');
    const source = field('source');
    if (!name || !version || !source) continue; // workspace / path crates have no source
    const registry = CRATES_IO_SOURCES.includes(source);
    const id = `${name}@${version}`;
    if (!entries.has(id)) entries.set(id, { ecosystem: 'cargo', name, version, registry, source });
  }
  return [...entries.values()];
}

function readAtRef(ref, file) {
  try {
    return execFileSync('git', ['show', `${ref}:./${file}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null; // file did not exist at that ref: everything counts as new
  }
}

// ---------------------------------------------------------------- exceptions

async function loadExceptions(file) {
  if (!existsSync(file)) return { minAgeDays: null, exceptions: [], problems: [] };
  let data;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file}: invalid JSON (${err.message})`);
  }
  const problems = [];
  const exceptions = [];
  for (const [i, ex] of (data.exceptions ?? []).entries()) {
    const where = `${file} exceptions[${i}]`;
    const missing = ['ecosystem', 'name', 'version', 'advisory', 'reason', 'approvedBy', 'expires']
      .filter((key) => typeof ex[key] !== 'string' || ex[key].trim() === '');
    if (missing.length) { problems.push(`${where}: missing ${missing.join(', ')}`); continue; }
    if (!['npm', 'cargo'].includes(ex.ecosystem)) { problems.push(`${where}: ecosystem must be "npm" or "cargo"`); continue; }
    if (!ADVISORY_RE.test(ex.advisory)) {
      problems.push(`${where}: advisory must be a GHSA, CVE, RUSTSEC, or UPSTREAM-YANK-<pkg>#<issue> id - exceptions are for security/soundness fixes only`);
      continue;
    }
    const expires = Date.parse(`${ex.expires}T23:59:59Z`);
    if (Number.isNaN(expires)) { problems.push(`${where}: expires must be YYYY-MM-DD`); continue; }
    exceptions.push({ ...ex, expiresAt: expires, used: false });
  }
  const minAgeDays = Number.isInteger(data.minAgeDays) ? data.minAgeDays : null;
  return { minAgeDays, exceptions, problems };
}

// ---------------------------------------------------------------- registry lookups

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function fetchWithRetry(url, accept) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: accept } });
      if (res.status === 404) return null;
      if (res.ok) return res;
      lastError = new Error(`HTTP ${res.status} for ${url}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (err) {
      lastError = err;
    }
    await sleep(500 * 2 ** (attempt - 1));
  }
  throw lastError;
}

const npmCache = new Map();
function npmPublishTime(name, version) {
  if (!npmCache.has(name)) {
    const encoded = name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
    npmCache.set(name, (async () => {
      const res = await fetchWithRetry(`${NPM_REGISTRY}${encoded}`, 'application/json');
      return res ? (await res.json()).time ?? {} : {};
    })());
  }
  return npmCache.get(name).then((times) => times[version] ?? null);
}

function crateIndexPath(name) {
  const n = name.toLowerCase();
  if (n.length <= 2) return `${n.length}/${n}`;
  if (n.length === 3) return `3/${n[0]}/${n}`;
  return `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
}

const crateCache = new Map();
let crateApiQueue = Promise.resolve();

function crateApiPublishTime(name, version) {
  // crates.io asks crawlers for at most one request per second.
  const run = crateApiQueue.then(async () => {
    const res = await fetchWithRetry(`${CRATES_API}${encodeURIComponent(name)}/${encodeURIComponent(version)}`, 'application/json');
    await sleep(CRATES_API_INTERVAL_MS);
    return res ? (await res.json()).version?.created_at ?? null : null;
  });
  crateApiQueue = run.catch(() => undefined);
  return run;
}

async function cratePublishTime(name, version) {
  if (!crateCache.has(name)) {
    crateCache.set(name, (async () => {
      const res = await fetchWithRetry(`${CRATES_INDEX}${crateIndexPath(name)}`, 'text/plain');
      const times = new Map();
      if (!res) return times;
      for (const line of (await res.text()).split('\n')) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        times.set(entry.vers, entry.pubtime ?? null);
      }
      return times;
    })());
  }
  const times = await crateCache.get(name);
  return times.get(version) ?? crateApiPublishTime(name, version);
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// ---------------------------------------------------------------- main

function formatDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

async function collect(opts) {
  const all = [];
  const sources = [
    opts.npm && { file: opts.npmLock, parse: parseNpmLock },
    opts.cargo && { file: opts.cargoLock, parse: parseCargoLock },
  ].filter(Boolean);
  for (const { file, parse } of sources) {
    if (!existsSync(file)) throw new Error(`${file} not found (use --no-npm / --no-cargo to skip)`);
    let entries = parse(await readFile(file, 'utf8'));
    if (opts.since) {
      const old = readAtRef(opts.since, file);
      const baseline = new Set(old ? parse(old).map((e) => `${e.name}@${e.version}`) : []);
      entries = entries.filter((e) => !baseline.has(`${e.name}@${e.version}`));
    }
    all.push(...entries);
  }
  return all;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error(HELP);
    return 2;
  }
  if (opts.help) { console.log(HELP); return 0; }

  const { minAgeDays, exceptions, problems } = await loadExceptions(opts.exceptions);
  const days = opts.days ?? minAgeDays ?? DEFAULTS.days;
  const now = Date.now();
  const entries = await collect(opts);

  const checked = await mapLimit(entries, opts.concurrency, async (entry) => {
    if (!entry.registry) return { ...entry, status: 'non-registry' };
    const published = entry.ecosystem === 'npm'
      ? await npmPublishTime(entry.name, entry.version)
      : await cratePublishTime(entry.name, entry.version);
    const publishedAt = published ? Date.parse(published) : NaN;
    if (Number.isNaN(publishedAt)) return { ...entry, status: 'unknown' };
    const ageDays = Math.floor((now - publishedAt) / DAY_MS);
    return { ...entry, publishedAt, ageDays, status: ageDays >= days ? 'ok' : 'too-new' };
  });

  const violations = [];
  const excepted = [];
  for (const item of checked) {
    if (item.status !== 'too-new' && item.status !== 'unknown') continue;
    const ex = exceptions.find((e) => e.ecosystem === item.ecosystem && e.name === item.name && e.version === item.version);
    if (ex && ex.expiresAt >= now) {
      ex.used = true;
      excepted.push({ ...item, advisory: ex.advisory, expires: ex.expires });
    } else {
      violations.push({ ...item, expiredException: ex ? ex.expires : null });
    }
  }
  const warnings = [
    ...checked.filter((i) => i.status === 'non-registry')
      .map((i) => `${i.ecosystem} ${i.name} ${i.version}: not from the public registry (${i.source}) - cooldown not checkable, review manually`),
    ...exceptions.filter((e) => !e.used)
      .map((e) => `unused exception ${e.ecosystem} ${e.name} ${e.version} (${e.advisory}) - remove it`),
  ];

  const summary = {
    minAgeDays: days,
    checkedAt: new Date(now).toISOString(),
    since: opts.since,
    counts: {
      npm: checked.filter((i) => i.ecosystem === 'npm').length,
      cargo: checked.filter((i) => i.ecosystem === 'cargo').length,
    },
    violations: violations.map(({ ecosystem, name, version, status, publishedAt, ageDays, expiredException }) => ({
      ecosystem, name, version, status,
      published: publishedAt ? formatDate(publishedAt) : null,
      ageDays: ageDays ?? null,
      allowedFrom: publishedAt ? formatDate(publishedAt + days * DAY_MS) : null,
      expiredException,
    })),
    exceptionsUsed: excepted.map(({ ecosystem, name, version, advisory, expires, ageDays }) => ({ ecosystem, name, version, advisory, expires, ageDays })),
    warnings,
    configProblems: problems,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printText(summary);
  }
  if (problems.length) return 2;
  return violations.length ? 1 : 0;
}

function printText(s) {
  const scope = s.since ? ` (only versions new since ${s.since})` : '';
  console.log(`Dependency cooldown: minimum age ${s.minAgeDays} days${scope}`);
  console.log(`Checked ${s.counts.npm} npm packages and ${s.counts.cargo} crates.`);
  for (const p of s.configProblems) console.log(`CONFIG  ${p}`);
  for (const v of s.violations) {
    const detail = v.status === 'unknown'
      ? 'publish time unknown'
      : `published ${v.published} (${v.ageDays} days ago), allowed from ${v.allowedFrom}`;
    const expired = v.expiredException ? `, exception expired ${v.expiredException}` : '';
    console.log(`FAIL    ${v.ecosystem.padEnd(5)} ${v.name} ${v.version}: ${detail}${expired}`);
  }
  for (const e of s.exceptionsUsed) {
    console.log(`EXCEPT  ${e.ecosystem.padEnd(5)} ${e.name} ${e.version}: ${e.advisory}, ${e.ageDays} days old, exception until ${e.expires}`);
  }
  for (const w of s.warnings) console.log(`WARN    ${w}`);
  if (s.violations.length) {
    console.log(`\n${s.violations.length} dependency version(s) are younger than ${s.minAgeDays} days.`);
    console.log('Wait until the "allowed from" date, pin an older version, or - for a security fix only -');
    console.log('add an entry with its advisory id to security/cooldown-exceptions.json.');
  } else if (!s.configProblems.length) {
    console.log('OK - no dependency is younger than the cooldown.');
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => { console.error(`ERROR ${err.message}`); process.exitCode = 2; },
);
