# shellcheck shell=bash
# Shared helpers for RapidSuite's scripts. Source it, do not run it.

# Minimum tool versions. npm 11.10 brings min-release-age, Cargo 1.100 brings
# global-min-publish-age: both help enforce the 14-day dependency cooldown.
# Older npm (>= 10.0.0) works locally when installing with `--before`; the
# hard gate is scripts/check-dependency-cooldown.mjs.
readonly MIN_NODE="22.22.2"
readonly MIN_NPM="10.0.0"
readonly RECOMMENDED_NPM="11.10.0"
readonly MIN_RUSTC="1.100.0"

if [[ -t 1 ]]; then
  _bold=$'\033[1m'; _red=$'\033[31m'; _yellow=$'\033[33m'; _green=$'\033[32m'; _reset=$'\033[0m'
else
  _bold=""; _red=""; _yellow=""; _green=""; _reset=""
fi

step() { printf '\n%s==> %s%s\n' "$_bold" "$*" "$_reset"; }
info() { printf '    %s\n' "$*"; }
ok()   { printf '    %sok%s  %s\n' "$_green" "$_reset" "$*"; }
warn() { printf '%swarning:%s %s\n' "$_yellow" "$_reset" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$_red" "$_reset" "$*" >&2; exit 1; }

# version_ge A B: true when version A >= version B (numeric, dot separated).
version_ge() {
  local IFS=.
  local -a a b
  read -r -a a <<<"${1%%[-+]*}"
  read -r -a b <<<"${2%%[-+]*}"
  local i
  for ((i = 0; i < 3; i++)); do
    local x=${a[i]:-0} y=${b[i]:-0}
    ((10#$x > 10#$y)) && return 0
    ((10#$x < 10#$y)) && return 1
  done
  return 0
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "'$1' not found. $2"
}

# Repository root = parent of the scripts/ folder.
repo_root() {
  cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd
}

check_toolchain() {
  step "Checking toolchain"
  require_cmd node "Install Node.js LTS (see .nvmrc)."
  require_cmd npm "npm ships with Node.js."
  require_cmd cargo "Install Rust via https://rustup.rs (rust-toolchain.toml pins the version)."
  require_cmd rustc "Install Rust via https://rustup.rs."

  local node_v npm_v rustc_v
  node_v="$(node --version)"; node_v="${node_v#v}"
  npm_v="$(npm --version)"
  rustc_v="$(rustc --version | awk '{print $2}')"

  version_ge "$node_v" "$MIN_NODE" || die "Node $node_v is too old, need >= $MIN_NODE."
  version_ge "$npm_v" "$MIN_NPM" || die "npm $npm_v is too old, need >= $MIN_NPM."
  if ! version_ge "$npm_v" "$RECOMMENDED_NPM"; then
    local cutoff_date
    cutoff_date="$(node -p "new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10)")"
    warn "npm $npm_v < $RECOMMENDED_NPM (min-release-age ignored; pass --before=\"$cutoff_date\" on npm install)."
  fi
  version_ge "$rustc_v" "$MIN_RUSTC" || die "rustc $rustc_v is too old, need >= $MIN_RUSTC for global-min-publish-age. Run: rustup update"
  ok "node $node_v, npm $npm_v, rustc $rustc_v"
}

app_version() {
  node -p "require('./package.json').version"
}

# sha256 of every file given, written to SHA256SUMS in the current directory.
write_checksums() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$@" >SHA256SUMS
  else
    shasum -a 256 "$@" >SHA256SUMS
  fi
}
