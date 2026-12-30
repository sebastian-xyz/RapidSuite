#!/usr/bin/env node
// check-dependency-updates.mjs
//
// Checks direct npm (package.json) and Cargo (src-tauri/Cargo.toml) dependencies
// for newer versions while enforcing RapidSuite's dependency cooldown policy
// (default 14 days, read from security/cooldown-exceptions.json).
//
// - Zero external dependencies, Node >= 22 (built-in fetch).
// - Splits available updates into:
//     * eligible:    published at least N days ago (or covered by an active security exception)
//     * in-cooldown: newer version exists, but younger than N days (wait)
// - Also flags entries in security/cooldown-exceptions.json that have aged past
//   the cooldown or are expired and ready to be removed.
//
// Exit codes:
//   0 = check succeeded (and no eligible updates if --fail-on-updates is set)
//   1 = eligible updates found (only with --fail-on-updates)
//   2 = usage, config, or network error

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const DEFAULTS = Object.freeze({
  days: 14,
  packageJson: path.join(REPO_ROOT, 'package.json'),
  npmLock: path.join(REPO_ROOT, 'package-lock.json'),
  cargoToml: path.join(REPO_ROOT, 'src-tauri', 'Cargo.toml'),
  cargoLock: path.join(REPO_ROOT, 'src-tauri', 'Cargo.lock'),
  exceptions: path.join(REPO_ROOT, 'security', 'cooldown-exceptions.json'),
  concurrency: 8,
});

const USER_AGENT = 'rapidsuite-dependency-update-check (https://github.com/sebastian-xyz/RapidSuite)';
const NPM_REGISTRY = 'https://registry.npmjs.org/';
const CRATES_INDEX = 'https://index.crates.io/';
const CRATES_API = 'https://crates.io/api/v1/crates/';
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_COOLDOWN_DAYS = 3650;
const MAX_ATTEMPTS = 3;
const CRATES_API_INTERVAL_MS = 1100;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const HELP = `Usage: node scripts/check-dependency-updates.mjs [options]

Checks direct npm and Cargo dependencies for available updates under the cooldown policy.

Options:
  --days <n>            Minimum age in days (0-${MAX_COOLDOWN_DAYS}, default: exceptions file or ${DEFAULTS.days})
  --package-json <path> npm package.json path (default: repo package.json)
  --npm-lock <path>     npm lockfile path (default: repo package-lock.json)
  --cargo-toml <path>   Cargo.toml path (default: repo src-tauri/Cargo.toml)
  --cargo-lock <path>   Cargo.lock path (default: repo src-tauri/Cargo.lock)
  --exceptions <path>   Exceptions file path (default: repo security/cooldown-exceptions.json)
  --no-npm              Skip npm dependencies
  --no-cargo            Skip Cargo dependencies
  --include-prerelease  Include prerelease versions (alpha, beta, rc)
  --fail-on-updates     Exit with code 1 if eligible updates are available
  --concurrency <n>     Parallel registry requests (default: ${DEFAULTS.concurrency})
  --json                Print a JSON report instead of human-readable text
  -h, --help            Show this help

Exit codes: 0 ok, 1 eligible updates (--fail-on-updates), 2 usage/config/network error.`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = {
    days: null,
    packageJson: DEFAULTS.packageJson,
    npmLock: DEFAULTS.npmLock,
    cargoToml: DEFAULTS.cargoToml,
    cargoLock: DEFAULTS.cargoLock,
    exceptions: DEFAULTS.exceptions,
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
        opts.days = parseIntInRange(takeValue(i, arg), arg, 0, MAX_COOLDOWN_DAYS);
        i += 1;
        break;
      case '--package-json':
        opts.packageJson = takeValue(i, arg);
        i += 1;
        break;
      case '--npm-lock':
        opts.npmLock = takeValue(i, arg);
        i += 1;
        break;
      case '--cargo-toml':
        opts.cargoToml = takeValue(i, arg);
        i += 1;
        break;
      case '--cargo-lock':
        opts.cargoLock = takeValue(i, arg);
        i += 1;
        break;
      case '--exceptions':
        opts.exceptions = takeValue(i, arg);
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
        opts.concurrency = parseIntInRange(takeValue(i, arg), arg, 1, Number.MAX_SAFE_INTEGER);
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

function parseIntInRange(value, flag, min, max) {
  const trimmed = String(value).trim();
  const n = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    const range = max === Number.MAX_SAFE_INTEGER
      ? `an integer >= ${min}`
      : `an integer between ${min} and ${max}`;
    throw new UsageError(`${flag} must be ${range}`);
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

function parseCargoComparator(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === '*' || trimmed === 'x' || trimmed === 'X') {
    return { op: '*' };
  }
  const match = /^(>=|<=|>|<|=|~|\^)?\s*(\d+)(?:\.(\d+|[*xX]))?(?:\.(\d+|[*xX]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    trimmed,
  );
  if (!match) return null;
  const op = match[1] ?? '^';
  const major = Number(match[2]);
  const minor = match[3] === undefined || /^[*xX]$/.test(match[3]) ? null : Number(match[3]);
  const patch = match[4] === undefined || /^[*xX]$/.test(match[4]) ? null : Number(match[4]);
  const prerelease = match[5] ?? null;
  const isWildcard =
    (match[3] !== undefined && minor === null) || (match[4] !== undefined && patch === null);
  return { op: isWildcard && !match[1] ? '=' : op, major, minor, patch, prerelease };
}

function matchesCargoComparator(ver, comp) {
  if (comp.op === '*') return ver.prerelease.length === 0;

  // Cargo/semver does not match prerelease versions unless the comparator itself specifies one
  // on the same major.minor.patch tuple.
  if (ver.prerelease.length > 0) {
    if (!comp.prerelease) return false;
    if (
      ver.major !== comp.major ||
      ver.minor !== (comp.minor ?? 0) ||
      ver.patch !== (comp.patch ?? 0)
    ) {
      return false;
    }
  }

  const lower = {
    major: comp.major,
    minor: comp.minor ?? 0,
    patch: comp.patch ?? 0,
    prerelease: comp.prerelease ? comp.prerelease.split('.') : [],
  };

  switch (comp.op) {
    case '=':
      if (comp.minor === null) return ver.major === comp.major;
      if (comp.patch === null) return ver.major === comp.major && ver.minor === comp.minor;
      return compareSemver(ver, lower) === 0;
    case '>':
      if (comp.minor === null) return ver.major > comp.major;
      if (comp.patch === null) {
        return ver.major > comp.major || (ver.major === comp.major && ver.minor > comp.minor);
      }
      return compareSemver(ver, lower) > 0;
    case '>=':
      return compareSemver(ver, lower) >= 0;
    case '<':
      return compareSemver(ver, lower) < 0;
    case '<=':
      if (comp.minor === null) return ver.major <= comp.major;
      if (comp.patch === null) {
        return ver.major < comp.major || (ver.major === comp.major && ver.minor <= comp.minor);
      }
      return compareSemver(ver, lower) <= 0;
    case '~': {
      if (compareSemver(ver, lower) < 0) return false;
      const upper = comp.minor === null
        ? { major: comp.major + 1, minor: 0, patch: 0, prerelease: [] }
        : { major: comp.major, minor: comp.minor + 1, patch: 0, prerelease: [] };
      return compareSemver(ver, upper) < 0;
    }
    case '^': {
      if (compareSemver(ver, lower) < 0) return false;
      let upper;
      if (comp.major > 0 || comp.minor === null) {
        upper = { major: comp.major + 1, minor: 0, patch: 0, prerelease: [] };
      } else if (comp.minor > 0 || comp.patch === null) {
        upper = { major: 0, minor: comp.minor + 1, patch: 0, prerelease: [] };
      } else {
        upper = { major: 0, minor: 0, patch: comp.patch + 1, prerelease: [] };
      }
      return compareSemver(ver, upper) < 0;
    }
    default:
      return false;
  }
}

export function matchesCargoReq(version, req) {
  const ver = parseSemver(version);
  if (!ver || typeof req !== 'string' || req.trim() === '') return false;
  const parts = req.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  for (const part of parts) {
    const comp = parseCargoComparator(part);
    if (!comp || !matchesCargoComparator(ver, comp)) return false;
  }
  return true;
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
    const matching = candidates.filter((v) => matchesCargoReq(v, spec));
    matching.sort((a, b) => compareSemver(b, a));
    const current = matching[0] ?? normalizeCargoSpecToSemver(spec);
    if (!current || !parseSemver(current)) continue;

    deps.push({ ecosystem: 'cargo', section: currentSection, name: pkgName, current, spec });
  }
  return deps;
}

export function parseCargoMetadata(metadataText) {
  const data = JSON.parse(metadataText);
  const rootIds = data.resolve?.root ? [data.resolve.root] : (data.workspace_members ?? []);
  const pkgById = new Map((data.packages ?? []).map((p) => [p.id, p]));
  const nodeById = new Map((data.resolve?.nodes ?? []).map((n) => [n.id, n]));
  const deps = [];
  const seen = new Set();

  for (const rootId of rootIds) {
    const rootPkg = pkgById.get(rootId);
    const rootNode = nodeById.get(rootId);
    if (!rootPkg || !rootNode) continue;

    const declaredDeps = rootPkg.dependencies ?? [];
    for (const depNode of rootNode.deps ?? []) {
      const pkg = pkgById.get(depNode.pkg);
      if (!pkg || !pkg.source || !parseSemver(pkg.version)) continue;
      if (!pkg.source.startsWith('registry+') && !pkg.source.startsWith('sparse+')) continue;

      const depKinds = depNode.dep_kinds?.length ? depNode.dep_kinds : [{ kind: null, target: null }];
      for (const dk of depKinds) {
        const baseSection =
          dk.kind === 'dev'
            ? 'dev-dependencies'
            : dk.kind === 'build'
              ? 'build-dependencies'
              : 'dependencies';
        const section = dk.target ? `target.'${dk.target}'.${baseSection}` : baseSection;
        const key = `${section}:${pkg.name}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const declared =
          declaredDeps.find(
            (d) =>
              d.name === pkg.name &&
              (d.kind ?? null) === (dk.kind ?? null) &&
              (d.target ?? null) === (dk.target ?? null),
          ) ?? declaredDeps.find((d) => d.name === pkg.name);

        deps.push({
          ecosystem: 'cargo',
          section,
          name: pkg.name,
          current: pkg.version,
          spec: declared?.req ?? pkg.version,
        });
      }
    }
  }
  return deps;
}

export async function resolveCargoDirectDeps(cargoTomlPath, cargoLockPath) {
  const defaultSiblingLock = path.join(path.dirname(path.resolve(cargoTomlPath)), 'Cargo.lock');
  const usingSiblingLock = cargoLockPath && path.resolve(cargoLockPath) === defaultSiblingLock;

  if (usingSiblingLock && existsSync(defaultSiblingLock)) {
    try {
      const stdout = execFileSync(
        'cargo',
        ['metadata', '--manifest-path', cargoTomlPath, '--locked', '--format-version', '1'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      return parseCargoMetadata(stdout);
    } catch {
      // Fall back to text parsing when cargo metadata is unavailable or fixture is minimal.
    }
  }

  const tomlText = await readFile(cargoTomlPath, 'utf8');
  const lockText = cargoLockPath && existsSync(cargoLockPath)
    ? await readFile(cargoLockPath, 'utf8')
    : null;
  return parseCargoDirectDeps(tomlText, lockText);
}

function normalizeCargoSpecToSemver(spec) {
  const firstPart = spec.split(',')[0].trim();
  const cleaned = firstPart.replace(/^[~^=<> ]+/, '');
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

function isActiveException(ex, now) {
  if (!ex || typeof ex !== 'object') return false;
  if (typeof ex.expiresAt === 'number') {
    return !Number.isNaN(ex.expiresAt) && ex.expiresAt >= now;
  }
  if (typeof ex.expires === 'string') {
    const expiresAt = Date.parse(`${ex.expires}T23:59:59Z`);
    return !Number.isNaN(expiresAt) && expiresAt >= now;
  }
  if (typeof ex.expired === 'boolean') {
    return !ex.expired;
  }
  return false;
}

export function evaluateUpdates(dep, releases, { minAgeDays, now, includePrerelease, exceptions = [] }) {
  const currentSem = parseSemver(dep.current);
  const allowPre = includePrerelease || (currentSem?.prerelease.length ?? 0) > 0;

  const activeExceptionByVersion = new Map();
  for (const ex of exceptions) {
    if (
      ex.ecosystem === dep.ecosystem &&
      ex.name === dep.name &&
      typeof ex.version === 'string' &&
      isActiveException(ex, now)
    ) {
      activeExceptionByVersion.set(ex.version, ex);
    }
  }

  const newer = releases
    .filter((rel) => {
      const sem = parseSemver(rel.version);
      if (!sem) return false;
      if (!allowPre && sem.prerelease.length > 0 && !activeExceptionByVersion.has(rel.version)) {
        return false;
      }
      return compareSemver(sem, currentSem) > 0;
    })
    .sort((a, b) => compareSemver(b.version, a.version));

  const cutoffMs = now - minAgeDays * DAY_MS;
  const eligible =
    newer.find((rel) => rel.publishedAt <= cutoffMs || activeExceptionByVersion.has(rel.version)) ??
    null;
  const matchedException = eligible ? (activeExceptionByVersion.get(eligible.version) ?? null) : null;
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
          ...(matchedException ? { exceptionAdvisory: matchedException.advisory } : {}),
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

export async function checkExceptionsStatus(file, now) {
  if (!existsSync(file)) return { minAgeDays: null, exceptions: [] };
  let data;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file}: invalid JSON (${err.message})`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${file}: root JSON value must be an object`);
  }

  let minAgeDays = null;
  if (data.minAgeDays !== undefined && data.minAgeDays !== null) {
    if (
      typeof data.minAgeDays !== 'number' ||
      !Number.isInteger(data.minAgeDays) ||
      data.minAgeDays < 0 ||
      data.minAgeDays > MAX_COOLDOWN_DAYS
    ) {
      throw new Error(
        `${file}: minAgeDays must be an integer between 0 and ${MAX_COOLDOWN_DAYS}`,
      );
    }
    minAgeDays = data.minAgeDays;
  }

  if (data.exceptions !== undefined && !Array.isArray(data.exceptions)) {
    throw new Error(`${file}: exceptions must be an array`);
  }

  const items = (data.exceptions ?? []).map((ex) => {
    const expiresAt = Date.parse(`${ex.expires}T23:59:59Z`);
    const daysLeft = Number.isNaN(expiresAt) ? null : Math.ceil((expiresAt - now) / DAY_MS);
    return {
      ecosystem: ex.ecosystem,
      name: ex.name,
      version: ex.version,
      advisory: ex.advisory,
      expires: ex.expires,
      expiresAt: Number.isNaN(expiresAt) ? null : expiresAt,
      expired: Number.isNaN(expiresAt) || expiresAt < now,
      daysLeft,
    };
  });
  return { minAgeDays, exceptions: items };
}

function formatDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- main

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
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
  const exInfo = await checkExceptionsStatus(opts.exceptions, now);
  const minAgeDays = opts.days ?? exInfo.minAgeDays ?? DEFAULTS.days;
  const activeExceptions = exInfo.exceptions.filter((ex) => !ex.expired);

  const deps = [];
  if (opts.npm) {
    if (!existsSync(opts.packageJson)) {
      throw new Error(`${opts.packageJson} not found (use --no-npm to skip)`);
    }
    const pkgText = await readFile(opts.packageJson, 'utf8');
    const lockText = existsSync(opts.npmLock) ? await readFile(opts.npmLock, 'utf8') : null;
    deps.push(...parseNpmDirectDeps(pkgText, lockText));
  }
  if (opts.cargo) {
    if (!existsSync(opts.cargoToml)) {
      throw new Error(`${opts.cargoToml} not found (use --no-cargo to skip)`);
    }
    deps.push(...(await resolveCargoDirectDeps(opts.cargoToml, opts.cargoLock)));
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
      exceptions: activeExceptions,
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
      ...(r.eligible.exceptionAdvisory ? { exceptionAdvisory: r.eligible.exceptionAdvisory } : {}),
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
    exceptions: exInfo.exceptions.map(({ expiresAt: _expiresAt, ...rest }) => rest),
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
      const exNote = u.exceptionAdvisory ? `, exception: ${u.exceptionAdvisory}` : '';
      console.log(
        `  ${u.ecosystem.padEnd(5)} ${tag} ${u.name}: ${u.current} -> ${u.target} (published ${u.published}, ${u.ageDays}d old${exNote})`,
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

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`ERROR ${err.message}`);
      process.exitCode = 2;
    },
  );
}
