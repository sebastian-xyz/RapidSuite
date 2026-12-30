#!/usr/bin/env bash
# build-macos.sh - builds RapidSuite for macOS (.app and .dmg).
#
#   scripts/build-macos.sh                       verify, then a universal build (Apple silicon + Intel)
#   scripts/build-macos.sh --arch arm64          only Apple silicon (or: x64, universal)
#   scripts/build-macos.sh --adhoc               ad-hoc signature when no certificate is set
#   scripts/build-macos.sh --skip-verify         build only (CI runs verify in its own job)
#
# Signing and notarization are picked up from the environment (Tauri's variables):
#   APPLE_SIGNING_IDENTITY or APPLE_CERTIFICATE + APPLE_CERTIFICATE_PASSWORD   signing
#   APPLE_API_ISSUER + APPLE_API_KEY + APPLE_API_KEY_PATH                      notarization (API key)
#   APPLE_ID + APPLE_PASSWORD + APPLE_TEAM_ID                                  notarization (Apple ID)
#
# Output: dist/<version>/macos/ with the .dmg, a zipped .app and SHA256SUMS.
set -euo pipefail

# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"
cd "$(repo_root)"

ARCH="universal"
ADHOC=0
SKIP_VERIFY=0
while (($#)); do
  case "$1" in
    --arch) ARCH="${2:?--arch needs a value}"; shift ;;
    --adhoc) ADHOC=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    -h | --help) sed -n '2,15p' "$0"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done

[[ "$(uname -s)" == "Darwin" ]] || die "build-macos.sh runs on macOS only."

case "$ARCH" in
  universal) TARGET="universal-apple-darwin"; RUST_TARGETS=(aarch64-apple-darwin x86_64-apple-darwin) ;;
  arm64) TARGET="aarch64-apple-darwin"; RUST_TARGETS=(aarch64-apple-darwin) ;;
  x64) TARGET="x86_64-apple-darwin"; RUST_TARGETS=(x86_64-apple-darwin) ;;
  *) die "--arch must be universal, arm64 or x64" ;;
esac

step "Checking Xcode command line tools"
xcode-select -p >/dev/null 2>&1 || die "Xcode command line tools missing. Run: xcode-select --install"
ok "$(xcode-select -p)"

step "Checking Rust targets"
require_cmd rustup "Install Rust via https://rustup.rs."
installed_targets="$(rustup target list --installed)"
for t in "${RUST_TARGETS[@]}"; do
  if ! grep -qx "$t" <<<"$installed_targets"; then
    info "adding target $t"
    rustup target add "$t"
  fi
done
ok "${RUST_TARGETS[*]}"

step "Signing"
SIGNED=0
NOTARIZE=0
if [[ -n "${APPLE_SIGNING_IDENTITY:-}" || -n "${APPLE_CERTIFICATE:-}" ]]; then
  SIGNED=1
  info "signing with ${APPLE_SIGNING_IDENTITY:-the certificate from APPLE_CERTIFICATE}"
  if [[ -n "${APPLE_API_ISSUER:-}" && -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_PATH:-}" ]] ||
    [[ -n "${APPLE_ID:-}" && -n "${APPLE_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
    NOTARIZE=1
    info "notarization credentials found"
  else
    warn "no notarization credentials: Gatekeeper will warn on other Macs."
  fi
elif ((ADHOC)); then
  SIGNED=1
  export APPLE_SIGNING_IDENTITY="-"
  warn "ad-hoc signature only: fine for local testing, not for distribution."
else
  warn "unsigned build: macOS will block it on other Macs. Use --adhoc for local tests or set the APPLE_* variables."
fi

if ((SKIP_VERIFY)); then
  check_toolchain
  step "Installing npm dependencies from the lockfile"
  npm ci
else
  "$(dirname "${BASH_SOURCE[0]}")/verify.sh"
fi

bundle_dir="src-tauri/target/$TARGET/release/bundle"
rm -rf "$bundle_dir/dmg" "$bundle_dir/macos"

step "Building $TARGET"
npm run tauri build -- --target "$TARGET" --bundles app,dmg

step "Collecting artifacts"
version="$(app_version)"
out="dist/$version/macos"
rm -rf "$out"
mkdir -p "$out"
shopt -s nullglob
dmgs=("$bundle_dir"/dmg/*.dmg)
apps=("$bundle_dir"/macos/*.app)
shopt -u nullglob
((${#dmgs[@]})) || die "no .dmg found in $bundle_dir/dmg"
((${#apps[@]})) || die "no .app found in $bundle_dir/macos"
for app in "${apps[@]}"; do
  if ((SIGNED)); then
    if ! codesign --verify --deep --strict "$app"; then
      die "codesign verification failed for $(basename "$app")"
    fi
    ok "codesign verified: $(basename "$app")"
  fi
  if ((NOTARIZE)); then
    if ! spctl --assess --type execute -vv "$app"; then
      die "Gatekeeper assessment failed for $(basename "$app")"
    fi
    ok "Gatekeeper accepts $(basename "$app")"
  fi
done
cp "${dmgs[@]}" "$out/"
for app in "${apps[@]}"; do
  ditto -c -k --keepParent "$app" "$out/$(basename "$app" .app)_${version}_${ARCH}.app.zip"
done
(
  cd "$out"
  write_checksums -- *
)
ok "artifacts in $out"
ls -l "$out"
