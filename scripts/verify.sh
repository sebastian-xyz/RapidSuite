#!/usr/bin/env bash
# verify.sh - runs every quality gate of RapidSuite, in the same order as CI.
#
#   scripts/verify.sh            full run (what CI runs)
#   scripts/verify.sh --quick    skip coverage and audits, for local iteration
#
# Environment:
#   COOLDOWN_SINCE=<git-ref>     only check dependency versions new since <git-ref>
#                                (CI sets it to the PR base branch)
set -euo pipefail

# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"
cd "$(repo_root)"

QUICK=0
for arg in "$@"; do
  case "$arg" in
    --quick) QUICK=1 ;;
    -h | --help) sed -n '2,10p' "$0"; exit 0 ;;
    *) die "unknown option: $arg" ;;
  esac
done

readonly MANIFEST="src-tauri/Cargo.toml"

check_toolchain

step "Dependency cooldown (14 days, security exceptions only)"
cooldown_args=()
if [[ -n "${COOLDOWN_SINCE:-}" ]]; then
  cooldown_args+=(--since "$COOLDOWN_SINCE")
fi
# ${arr[@]+...} keeps empty arrays working under set -u in bash 3.2 (macOS)
node scripts/check-dependency-cooldown.mjs ${cooldown_args[@]+"${cooldown_args[@]}"}

step "Installing npm dependencies from the lockfile"
npm ci

if ((QUICK == 0)); then
  step "Security audit"
  npm audit --audit-level=high
  require_cmd cargo-deny "Install it: cargo install --locked cargo-deny --version 0.21.0"
  cargo deny --manifest-path "$MANIFEST" check advisories bans licenses sources
fi

step "Frontend: format, lint, types, translations"
npm run format:check
npm run lint
npm run typecheck
npm run i18n:check

schema_tree_hash() {
  node -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const root = "src-tauri/gen/schemas";
if (!fs.existsSync(root)) {
  process.stdout.write("missing");
  process.exit(0);
}
const hash = crypto.createHash("sha256");
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (entry.isDirectory()) {
      hash.update("D:" + rel + "\n");
      walk(full);
    } else if (entry.isFile()) {
      hash.update("F:" + rel + "\n");
      hash.update(fs.readFileSync(full));
      hash.update("\n");
    }
  }
}
walk(root);
process.stdout.write(hash.digest("hex"));
'
}

schemas_before="$(schema_tree_hash)"

step "Rust: format and clippy"
cargo fmt --manifest-path "$MANIFEST" --all -- --check
cargo clippy --manifest-path "$MANIFEST" --all-targets --locked -- -D warnings

if ((QUICK == 0)); then
  step "Tests with coverage gates"
  npm run test:coverage
  npm run test:scripts
  require_cmd cargo-llvm-cov "Install it: cargo install --locked cargo-llvm-cov --version 0.9.1"
  cargo llvm-cov --manifest-path "$MANIFEST" --locked --fail-under-lines 80
else
  step "Tests"
  npm test
  npm run test:scripts
  cargo test --manifest-path "$MANIFEST" --locked
fi

step "Checking Tauri generated schema freshness"
schemas_after="$(schema_tree_hash)"
if [[ "$schemas_before" != "$schemas_after" ]]; then
  die "Generated Tauri schemas in src-tauri/gen/schemas changed during verification. Review the diff and commit the updated schemas."
fi
ok "src-tauri/gen/schemas unchanged"

step "All checks passed"
