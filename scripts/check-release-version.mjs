#!/usr/bin/env node
// check-release-version.mjs
//
// Validates that RapidSuite's release version is valid SemVer, consistent across
// all manifests and lockfiles, documented in CHANGELOG.md, and matches an
// optional Git release tag (v<version>).
//
// Zero external dependencies (Node >= 22, ESM).
// Exit codes: 0 = ok, 1 = validation mismatch, 2 = usage or config error.

import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/;

const HELP = `Usage: node scripts/check-release-version.mjs [options]

Validates version consistency across package.json, package-lock.json,
src-tauri/Cargo.toml, src-tauri/Cargo.lock, src-tauri/tauri.conf.json,
CHANGELOG.md, and an optional Git tag.

Options:
  --tag <tag>           Require release tag to equal "v" + version
  --root <dir>          Repository root directory (default: repo root)
  --allow-unreleased    Accept an Unreleased heading in CHANGELOG.md
  --json                Print JSON report instead of text
  -h, --help            Show this help

Exit codes: 0 ok, 1 version/tag/changelog mismatch, 2 usage/config error.`;

export class UsageError extends Error {}
export class ConfigError extends Error {}

export function isValidSemver(value) {
  return typeof value === 'string' && SEMVER_RE.test(value);
}

export function parseArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    tag: null,
    allowUnreleased: false,
    json: false,
    help: false,
  };

  const takeValue = (i, flag) => {
    const value = argv[i + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      throw new UsageError(`${flag} needs a non-empty value`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--tag':
        opts.tag = takeValue(i, arg);
        i += 1;
        break;
      case '--root':
        opts.root = path.resolve(takeValue(i, arg));
        i += 1;
        break;
      case '--allow-unreleased':
        opts.allowUnreleased = true;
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

export function parseCargoTomlPackage(text) {
  let inPackage = false;
  let name = null;
  let version = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.startsWith('[')) {
      inPackage = /^\[package\]\s*(?:#.*)?$/.test(line);
      continue;
    }

    if (!inPackage) continue;

    const nameMatch = line.match(/^name\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/);
    if (nameMatch) {
      name = nameMatch[1] ?? nameMatch[2];
      continue;
    }

    const versionMatch = line.match(/^version\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/);
    if (versionMatch) {
      version = versionMatch[1] ?? versionMatch[2];
    }
  }

  return { name, version };
}

export function parseCargoLockPackageVersion(text, packageName) {
  const normalized = text.replace(/\r\n/g, '\n');
  const blocks = normalized.split(/^\[\[package\]\]\s*$/m).slice(1);
  const matches = [];

  for (const block of blocks) {
    const nameMatch = block.match(/^name\s*=\s*"([^"]*)"/m);
    if (!nameMatch || nameMatch[1] !== packageName) continue;

    const versionMatch = block.match(/^version\s*=\s*"([^"]*)"/m);
    const sourceMatch = block.match(/^source\s*=\s*"([^"]*)"/m);
    matches.push({
      version: versionMatch ? versionMatch[1] : null,
      source: sourceMatch ? sourceMatch[1] : null,
    });
  }

  if (matches.length === 0) {
    return { version: null, reason: `package "${packageName}" not found in Cargo.lock` };
  }

  if (matches.length === 1) {
    return matches[0].version
      ? { version: matches[0].version, reason: null }
      : { version: null, reason: `package "${packageName}" in Cargo.lock has no version` };
  }

  const localMatches = matches.filter((entry) => entry.source === null);
  if (localMatches.length === 1 && localMatches[0].version) {
    return { version: localMatches[0].version, reason: null };
  }

  return {
    version: null,
    reason: `multiple "${packageName}" entries found in Cargo.lock without a unique local package`,
  };
}

export function hasChangelogHeading(text, version, { allowUnreleased = false } = {}) {
  for (const rawLine of text.split(/\r?\n/)) {
    const match = rawLine.match(/^##\s+(?:\[([^\]]+)\]|(\S+))(?:\s|$)/);
    if (!match) continue;
    const heading = match[1] ?? match[2];
    if (heading === version) return true;
    if (allowUnreleased && heading.toLowerCase() === 'unreleased') return true;
  }
  return false;
}

async function readRequiredText(filePath, label) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (err) {
    throw new ConfigError(`Cannot read ${label} (${filePath}): ${err.message}`);
  }
}

async function readRequiredJson(filePath, label) {
  const text = await readRequiredText(filePath, label);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`Invalid JSON in ${label} (${filePath}): ${err.message}`);
  }
}

export async function validateReleaseVersion({
  root = DEFAULT_ROOT,
  tag = null,
  allowUnreleased = false,
} = {}) {
  const pkgPath = path.join(root, 'package.json');
  const pkgLockPath = path.join(root, 'package-lock.json');
  const cargoTomlPath = path.join(root, 'src-tauri', 'Cargo.toml');
  const cargoLockPath = path.join(root, 'src-tauri', 'Cargo.lock');
  const tauriConfPath = path.join(root, 'src-tauri', 'tauri.conf.json');
  const changelogPath = path.join(root, 'CHANGELOG.md');

  const [pkg, pkgLock, cargoTomlText, cargoLockText, tauriConf, changelogText] =
    await Promise.all([
      readRequiredJson(pkgPath, 'package.json'),
      readRequiredJson(pkgLockPath, 'package-lock.json'),
      readRequiredText(cargoTomlPath, 'src-tauri/Cargo.toml'),
      readRequiredText(cargoLockPath, 'src-tauri/Cargo.lock'),
      readRequiredJson(tauriConfPath, 'src-tauri/tauri.conf.json'),
      readRequiredText(changelogPath, 'CHANGELOG.md'),
    ]);

  const errors = [];
  const version = typeof pkg.version === 'string' ? pkg.version : null;

  if (!isValidSemver(version)) {
    errors.push(
      `package.json version "${String(pkg.version)}" is not valid strict semver (X.Y.Z or X.Y.Z-prerelease)`,
    );
  }

  const pkgLockRootVersion = typeof pkgLock.version === 'string' ? pkgLock.version : null;
  const pkgLockRootEntryVersion =
    pkgLock.packages &&
    typeof pkgLock.packages === 'object' &&
    pkgLock.packages[''] &&
    typeof pkgLock.packages[''].version === 'string'
      ? pkgLock.packages[''].version
      : null;

  const cargoPkg = parseCargoTomlPackage(cargoTomlText);
  const cargoPkgName = cargoPkg.name || 'rapidsuite';
  const cargoLockInfo = parseCargoLockPackageVersion(cargoLockText, cargoPkgName);
  const tauriVersion = typeof tauriConf.version === 'string' ? tauriConf.version : null;

  const files = {
    'package.json': version,
    'package-lock.json (version)': pkgLockRootVersion,
    'package-lock.json (packages[""].version)': pkgLockRootEntryVersion,
    'src-tauri/Cargo.toml': cargoPkg.version,
    [`src-tauri/Cargo.lock (${cargoPkgName})`]: cargoLockInfo.version,
    'src-tauri/tauri.conf.json': tauriVersion,
  };

  if (version !== null) {
    if (pkgLockRootVersion !== version) {
      errors.push(
        `package-lock.json root version (${String(pkgLockRootVersion)}) does not match package.json (${version})`,
      );
    }
    if (pkgLockRootEntryVersion !== version) {
      errors.push(
        `package-lock.json packages[""].version (${String(pkgLockRootEntryVersion)}) does not match package.json (${version})`,
      );
    }
    if (cargoPkg.version !== version) {
      errors.push(
        `src-tauri/Cargo.toml [package] version (${String(cargoPkg.version)}) does not match package.json (${version})`,
      );
    }
    if (cargoLockInfo.version !== version) {
      const detail = cargoLockInfo.reason
        ? cargoLockInfo.reason
        : `src-tauri/Cargo.lock ${cargoPkgName} version (${String(cargoLockInfo.version)}) does not match package.json (${version})`;
      errors.push(detail);
    }
    if (tauriVersion !== version) {
      errors.push(
        `src-tauri/tauri.conf.json version (${String(tauriVersion)}) does not match package.json (${version})`,
      );
    }

    const changelogOk = hasChangelogHeading(changelogText, version, { allowUnreleased });
    if (!changelogOk) {
      const allowed = allowUnreleased
        ? `"## [${version}]", "## ${version}", or "## [Unreleased]"`
        : `"## [${version}]" or "## ${version}"`;
      errors.push(`CHANGELOG.md is missing a matching heading (${allowed})`);
    }

    if (tag !== null) {
      const expectedTag = `v${version}`;
      if (tag !== expectedTag) {
        errors.push(`Release tag "${tag}" does not match expected "${expectedTag}"`);
      }
    }
  } else if (tag !== null) {
    errors.push(`Cannot verify release tag "${tag}" because package.json version is missing`);
  }

  return {
    ok: errors.length === 0,
    version,
    tag,
    files,
    errors,
  };
}

export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.stderr.write(`error: ${err.message}\n`);
    return 2;
  }

  if (opts.help) {
    io.stdout.write(`${HELP}\n`);
    return 0;
  }

  let result;
  try {
    result = await validateReleaseVersion(opts);
  } catch (err) {
    io.stderr.write(`error: ${err.message}\n`);
    return 2;
  }

  if (opts.json) {
    io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    const tagSummary = result.tag ? ` (tag ${result.tag})` : '';
    io.stdout.write(`ok: release version ${result.version}${tagSummary} is consistent across all files and CHANGELOG.md\n`);
  } else {
    for (const error of result.errors) {
      io.stderr.write(`error: ${error}\n`);
    }
  }

  return result.ok ? 0 : 1;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`error: ${err.message}\n`);
      process.exitCode = 2;
    },
  );
}
