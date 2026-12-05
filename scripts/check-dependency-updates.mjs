#!/usr/bin/env node
// check-dependency-updates.mjs
//
// Checks direct npm (package.json) and Cargo (src-tauri/Cargo.toml) dependencies
// for newer versions while enforcing RapidSuite's dependency cooldown policy
// (default 14 days, read from security/cooldown-exceptions.json).
//
// - Zero external dependencies, Node >= 22 (built-in fetch).
// - Splits available updates into:
//     * eligible:    published at least N days ago (safe to update now)
//     * in-cooldown: newer version exists, but younger than N days (wait)
// - Also flags entries in security/cooldown-exceptions.json that have aged past
//   the cooldown or are expired and ready to be removed.
//
// Exit codes:
//   0 = check succeeded (and no eligible updates if --fail-on-updates is set)
//   1 = eligible updates found (only with --fail-on-updates)
//   2 = usage, config, or network error

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import process from 'node:process';

const DEFAULTS = Object.freeze({
  days: 14,
  packageJson: 'package.json',
  npmLock: 'package-lock.json',
  cargoToml: 'src-tauri/Cargo.toml',
  cargoLock: 'src-tauri/Cargo.lock',
  exceptions: 'security/cooldown-exceptions.json',
  concurrency: 8,
});

const USER_AGENT = 'rapidsuite-dependency-update-check (https://github.com/sebastian-xyz/RapidSuite)';
const NPM_REGISTRY = 'https://registry.npmjs.org/';
const CRATES_INDEX = 'https://index.crates.io/';
const CRATES_API = 'https://crates.io/api/v1/crates/';
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const CRATES_API_INTERVAL_MS = 1100;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const HELP = `Usage: node scripts/check-dependency-updates.mjs [options]

Checks direct npm and Cargo dependencies for available updates under the cooldown policy.

Options:
  --days <n>            Minimum age in days (default: exceptions file or ${DEFAULTS.days})
  --no-npm              Skip npm dependencies
  --no-cargo            Skip Cargo dependencies
  --include-prerelease  Include prerelease versions (alpha, beta, rc)
  --fail-on-updates     Exit with code 1 if eligible updates are available
  --concurrency <n>     Parallel registry requests (default: ${DEFAULTS.concurrency})
  --json                Print a JSON report instead of human-readable text
  -h, --help            Show this help

Exit codes: 0 ok, 1 eligible updates (--fail-on-updates), 2 usage/config/network error.`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = {
    days: null,
    npm: true,
    cargo: true,
    includePrerelease: false,
    failOnUpdates: false,
    concurrency: DEFAULTS.concurrency,
    json: false,
    help: false,
  };
  const takeValue = (i, flag) => {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new UsageError(`${flag} needs a value`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--days':
        opts.days = parseNonNegativeInt(takeValue(i, arg), arg);
        i += 1;
        break;
      case '--no-npm':
        opts.npm = false;
        break;
      case '--no-cargo':
        opts.cargo = false;
        break;
      case '--include-prerelease':
        opts.includePrerelease = true;
        break;
      case '--fail-on-updates':
        opts.failOnUpdates = true;
        break;
      case '--concurrency':
        opts.concurrency = Math.max(1, parseNonNegativeInt(takeValue(i, arg), arg));
        i += 1;
        break;
      case '--json':
        opts.json = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new UsageError(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function parseNonNegativeInt(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new UsageError(`${flag} must be a non-negative integer`);
  }
  return n;
}

// ---------------------------------------------------------------- semver

export function parseSemver(version) {
  const match = SEMVER_RE.exec(String(version).trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    raw: version,
  };
}

export function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseSemver(a) : a;
  const pb = typeof b === 'string' ? parseSemver(b) : b;
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

export function bumpKind(fromVersion, toVersion) {
  const from = parseSemver(fromVersion);
  const to = parseSemver(toVersion);
  if (!from || !to) return 'unknown';
  if (to.major > from.major) return 'major';
  if (to.minor > from.minor) return 'minor';
  if (to.patch > from.patch) return 'patch';
  return 'prerelease';
}

// ---------------------------------------------------------------- manifest parsing

export function parseNpmDirectDeps(packageJsonText, lockfileText) {
  const pkg = JSON.parse(packageJsonText);
  const lock = lockfileText ? JSON.parse(lockfileText) : null;
  const lockPackages = lock?.packages ?? {};
  const deps = [];

  for (const [section, map] of [
    ['dependencies', pkg.dependencies ?? {}],
    ['devDependencies', pkg.devDependencies ?? {}],
  ]) {
    for (const [name, spec] of Object.entries(map)) {
      const locked = lockPackages[`node_modules/${name}`]?.version;
      const cleanedSpec = String(spec).replace(/^[^\d]*/, '');
      const current = locked ?? cleanedSpec;
      if (!parseSemver(current)) continue;
      deps.push({ ecosystem: 'npm', section, name, current, spec: String(spec) });
    }
  }
  return deps;
}

export function parseCargoDirectDeps(cargoTomlText, cargoLockText) {
  const lockedVersions = new Map();
  if (cargoLockText) {
    for (const block of cargoLockText.split(/^\[\[package\]\]\s*$/m).slice(1)) {
      const name = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
      const version = block.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
      const source = block.match(/^source\s*=\s*"([^"]+)"/m)?.[1];
      if (!name || !version || !source) continue;
      const list = lockedVersions.get(name) ?? [];
      list.push(version);
      lockedVersions.set(name, list);
    }
  }

  const deps = [];
  let currentSection = null;
  const seen = new Set();

  for (const rawLine of cargoTomlText.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;

    const header = line.match(/^\[(.+)\]$/);
    if (header) {
      const sec = header[1].trim();
      if (
        sec === 'dependencies' ||
        sec === 'dev-dependencies' ||
        sec === 'build-dependencies' ||
        /^target\..+\.(?:dev-|build-)?dependencies$/.test(sec)
      ) {
        currentSection = sec;
      } else {
        currentSection = null;
      }
      continue;
    }

    if (!currentSection) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const depKey = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const rhs = line.slice(eq + 1).trim();

    let pkgName = depKey;
    let spec = null;
    if (rhs.startsWith('"')) {
      spec = rhs.match(/^"([^"]+)"/)?.[1] ?? null;
    } else if (rhs.startsWith('{')) {
      if (/\b(?:path|git)\s*=/.test(rhs)) continue;
      pkgName = rhs.match(/\bpackage\s*=\s*"([^"]+)"/)?.[1] ?? depKey;
      spec = rhs.match(/\bversion\s*=\s*"([^"]+)"/)?.[1] ?? null;
    }

    if (!spec || seen.has(`${currentSection}:${pkgName}`)) continue;
    seen.add(`${currentSection}:${pkgName}`);

    const candidates = (lockedVersions.get(pkgName) ?? []).filter((v) => parseSemver(v));
    candidates.sort((a, b) => compareSemver(b, a));
    const current = candidates[0] ?? normalizeCargoSpecToSemver(spec);
    if (!current || !parseSemver(current)) continue;

    deps.push({ ecosystem: 'cargo', section: currentSection, name: pkgName, current, spec });
  }
  return deps;
}

function normalizeCargoSpecToSemver(spec) {
  const cleaned = spec.replace(/^[~^=<> ]+/, '');
  const parts = cleaned.split('.');
  if (parts.length === 1 && /^\d+$/.test(parts[0])) return `${parts[0]}.0.0`;
  if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
    return `${parts[0]}.${parts[1]}.0`;
  }
  return cleaned;
}

// ---------------------------------------------------------------- registry queries

const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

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

async function fetchNpmReleases(name) {
  const encoded = name.startsWith('@')
    ? `@${encodeURIComponent(name.slice(1))}`
    : encodeURIComponent(name);
  const res = await fetchWithRetry(`${NPM_REGISTRY}${encoded}`, 'application/json');
  if (!res) return [];
  const doc = await res.json();
  const timeMap = doc.time ?? {};
  const versionsMap = doc.versions ?? {};
  const releases = [];

  for (const [version, meta] of Object.entries(versionsMap)) {
    if (meta?.deprecated) continue;
    const published = timeMap[version];
    const publishedAt = published ? Date.parse(published) : NaN;
    if (Number.isNaN(publishedAt)) continue;
    releases.push({ version, publishedAt });
  }
  return releases;
}

function crateIndexPath(name) {
  const lower = name.toLowerCase();
  if (lower.length <= 2) return `${lower.length}/${lower}`;
  if (lower.length === 3) return `3/${lower[0]}/${lower}`;
  return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

let crateApiQueue = Promise.resolve();
let lastCrateApiAt = 0;

function fetchCrateApiReleases(name) {
  const run = async () => {
    const wait = CRATES_API_INTERVAL_MS - (Date.now() - lastCrateApiAt);
    if (wait > 0) await sleep(wait);
    lastCrateApiAt = Date.now();
    const res = await fetchWithRetry(
      `${CRATES_API}${encodeURIComponent(name)}`,
      'application/json',
    );
    if (!res) return new Map();
    const doc = await res.json();
    const map = new Map();
    for (const v of doc.versions ?? []) {
      if (!v.yanked && v.num && v.created_at) {
        const ts = Date.parse(v.created_at);
        if (!Number.isNaN(ts)) map.set(v.num, ts);
      }
    }
    return map;
  };
  const next = crateApiQueue.then(run, run);
  crateApiQueue = next.catch(() => {});
  return next;
}

async function fetchCargoReleases(name, currentVersion) {
  const res = await fetchWithRetry(`${CRATES_INDEX}${crateIndexPath(name)}`, 'text/plain');
  if (!res) return [];
  const text = await res.text();
  const releases = [];
  let missingPubtimeForNewer = false;

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (entry.yanked) continue;
    const sem = parseSemver(entry.vers);
    if (!sem) continue;
    if (entry.pubtime) {
      const ts = Date.parse(entry.pubtime);
      if (!Number.isNaN(ts)) releases.push({ version: entry.vers, publishedAt: ts });
    } else if (compareSemver(entry.vers, currentVersion) > 0) {
      missingPubtimeForNewer = true;
    }
  }

  if (missingPubtimeForNewer) {
    const apiMap = await fetchCrateApiReleases(name);
    const have = new Set(releases.map((r) => r.version));
    for (const [version, publishedAt] of apiMap.entries()) {
      if (!have.has(version)) releases.push({ version, publishedAt });
    }
  }
  return releases;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      results[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// ---------------------------------------------------------------- classification

export function evaluateUpdates(dep, releases, { minAgeDays, now, includePrerelease }) {
  const currentSem = parseSemver(dep.current);
  const allowPre = includePrerelease || (currentSem?.prerelease.length ?? 0) > 0;

  const newer = releases
    .filter((rel) => {
      const sem = parseSemver(rel.version);
      if (!sem) return false;
      if (!allowPre && sem.prerelease.length > 0) return false;
      return compareSemver(sem, currentSem) > 0;
    })
    .sort((a, b) => compareSemver(b.version, a.version));

  const cutoffMs = now - minAgeDays * DAY_MS;
  const eligible = newer.find((rel) => rel.publishedAt <= cutoffMs) ?? null;
  const newest = newer[0] ?? null;
  const pending =
    newest && (!eligible || compareSemver(newest.version, eligible.version) > 0) ? newest : null;

  return {
    ...dep,
    eligible: eligible
      ? {
          version: eligible.version,
          bump: bumpKind(dep.current, eligible.version),
          published: formatDate(eligible.publishedAt),
          ageDays: Math.floor((now - eligible.publishedAt) / DAY_MS),
        }
      : null,
    pending: pending
      ? {
          version: pending.version,
          bump: bumpKind(dep.current, pending.version),
          published: formatDate(pending.publishedAt),
          ageDays: Math.floor((now - pending.publishedAt) / DAY_MS),
          allowedFrom: formatDate(pending.publishedAt + minAgeDays * DAY_MS),
        }
      : null,
  };
}

async function checkExceptionsStatus(file, now) {
  if (!existsSync(file)) return { minAgeDays: null, exceptions: [] };
  const data = JSON.parse(await readFile(file, 'utf8'));
  const minAgeDays = Number.isInteger(data.minAgeDays) ? data.minAgeDays : null;
  const items = (data.exceptions ?? []).map((ex) => {
    const expiresAt = Date.parse(`${ex.expires}T23:59:59Z`);
    const daysLeft = Number.isNaN(expiresAt) ? null : Math.ceil((expiresAt - now) / DAY_MS);
    return {
      ecosystem: ex.ecosystem,
      name: ex.name,
      version: ex.version,
      advisory: ex.advisory,
      expires: ex.expires,
      expired: daysLeft !== null && daysLeft <= 0,
      daysLeft,
    };
  });
  return { minAgeDays, exceptions: items };
}

function formatDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- main

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error(HELP);
    return 2;
  }
  if (opts.help) {
    console.log(HELP);
    return 0;
  }

  const now = Date.now();
  const exInfo = await checkExceptionsStatus(DEFAULTS.exceptions, now);
  const minAgeDays = opts.days ?? exInfo.minAgeDays ?? DEFAULTS.days;

  const deps = [];
  if (opts.npm && existsSync(DEFAULTS.packageJson)) {
    const pkgText = await readFile(DEFAULTS.packageJson, 'utf8');
    const lockText = existsSync(DEFAULTS.npmLock) ? await readFile(DEFAULTS.npmLock, 'utf8') : null;
    deps.push(...parseNpmDirectDeps(pkgText, lockText));
  }
  if (opts.cargo && existsSync(DEFAULTS.cargoToml)) {
    const tomlText = await readFile(DEFAULTS.cargoToml, 'utf8');
    const lockText = existsSync(DEFAULTS.cargoLock)
      ? await readFile(DEFAULTS.cargoLock, 'utf8')
      : null;
    deps.push(...parseCargoDirectDeps(tomlText, lockText));
  }

  const results = await mapLimit(deps, opts.concurrency, async (dep) => {
    const releases =
      dep.ecosystem === 'npm'
        ? await fetchNpmReleases(dep.name)
        : await fetchCargoReleases(dep.name, dep.current);
    return evaluateUpdates(dep, releases, {
      minAgeDays,
      now,
      includePrerelease: opts.includePrerelease,
    });
  });

  const eligibleUpdates = results.filter((r) => r.eligible !== null);
  const pendingUpdates = results.filter((r) => r.pending !== null);
  const beforeDate = formatDate(now - minAgeDays * DAY_MS);

  const report = {
    checkedAt: new Date(now).toISOString(),
    minAgeDays,
    npmBeforeDate: beforeDate,
    counts: {
      npm: results.filter((r) => r.ecosystem === 'npm').length,
      cargo: results.filter((r) => r.ecosystem === 'cargo').length,
      eligible: eligibleUpdates.length,
      inCooldown: pendingUpdates.length,
    },
    eligibleUpdates: eligibleUpdates.map((r) => ({
      ecosystem: r.ecosystem,
      section: r.section,
      name: r.name,
      current: r.current,
      target: r.eligible.version,
      bump: r.eligible.bump,
      published: r.eligible.published,
      ageDays: r.eligible.ageDays,
    })),
    inCooldown: pendingUpdates.map((r) => ({
      ecosystem: r.ecosystem,
      section: r.section,
      name: r.name,
      current: r.current,
      latest: r.pending.version,
      bump: r.pending.bump,
      published: r.pending.published,
      ageDays: r.pending.ageDays,
      allowedFrom: r.pending.allowedFrom,
    })),
    exceptions: exInfo.exceptions,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }

  if (opts.failOnUpdates && eligibleUpdates.length > 0) return 1;
  return 0;
}

function printReport(report) {
  console.log(
    `Dependency updates (cooldown: >= ${report.minAgeDays} days, cutoff: ${report.npmBeforeDate})`,
  );
  console.log(
    `Checked ${report.counts.npm} direct npm packages and ${report.counts.cargo} direct Cargo crates.\n`,
  );

  if (report.eligibleUpdates.length === 0) {
    console.log('ELIGIBLE UPDATES: none (all direct dependencies are up to date for the cooldown window).');
  } else {
    console.log(`ELIGIBLE UPDATES (${report.eligibleUpdates.length}, safe to apply now):`);
    for (const u of report.eligibleUpdates) {
      const tag = u.bump.toUpperCase().padEnd(5);
      console.log(
        `  ${u.ecosystem.padEnd(5)} ${tag} ${u.name}: ${u.current} -> ${u.target} (published ${u.published}, ${u.ageDays}d old)`,
      );
    }
    console.log(
      `\n  Hint: for npm < 11.10 install with --before=${report.npmBeforeDate}; then run scripts/verify.sh.`,
    );
  }

  if (report.inCooldown.length > 0) {
    console.log(`\nIN COOLDOWN (${report.inCooldown.length}, younger than ${report.minAgeDays} days - wait):`);
    for (const p of report.inCooldown) {
      const tag = p.bump.toUpperCase().padEnd(5);
      console.log(
        `  ${p.ecosystem.padEnd(5)} ${tag} ${p.name}: ${p.current} -> ${p.latest} (published ${p.published}, allowed from ${p.allowedFrom})`,
      );
    }
  }

  if (report.exceptions.length > 0) {
    console.log(`\nSECURITY EXCEPTIONS (${report.exceptions.length}):`);
    for (const ex of report.exceptions) {
      const status = ex.expired
        ? 'EXPIRED - remove now!'
        : `expires ${ex.expires} (${ex.daysLeft}d left)`;
      console.log(`  ${ex.ecosystem.padEnd(5)} ${ex.name} ${ex.version} (${ex.advisory}): ${status}`);
    }
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`ERROR ${err.message}`);
    process.exitCode = 2;
  },
);
