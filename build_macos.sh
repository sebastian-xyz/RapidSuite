#!/usr/bin/env bash
# build_macos.sh - builds a standalone RapidSuite release executable for macOS (no bundler).
#
#   ./build_macos.sh                    build native release binary -> dist/<version>/macos/rapidsuite
#   ./build_macos.sh --arch arm64       build for Apple Silicon (arm64, x64, universal, or native)
#   ./build_macos.sh --adhoc            apply ad-hoc codesign signature to the binary
#   ./build_macos.sh --verify           run scripts/verify.sh --quick before building
#   ./build_macos.sh --skip-npm-ci      skip `npm ci` (reuse existing node_modules)
#
# Output: dist/<version>/macos/rapidsuite (or rapidsuite_<arch>) and SHA256SUMS.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "$SCRIPT_DIR/scripts/lib/common.sh"
cd "$SCRIPT_DIR"

ARCH="native"
ADHOC=0
RUN_VERIFY=0
SKIP_NPM_CI=0

while (($#)); do
  case "$1" in
    --arch) ARCH="${2:?--arch needs a value}"; shift ;;
    --adhoc) ADHOC=1 ;;
    --verify) RUN_VERIFY=1 ;;
    --skip-npm-ci) SKIP_NPM_CI=1 ;;
    -h | --help) sed -n '2,10p' "$0"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done

[[ "$(uname -s)" == "Darwin" ]] || die "build_macos.sh runs on macOS only."

step "Checking Xcode command line tools"
xcode-select -p >/dev/null 2>&1 || die "Xcode command line tools missing. Run: xcode-select --install"
ok "$(xcode-select -p)"

TARGET=""
RUST_TARGETS=()
case "$ARCH" in
  native) ;;
  arm64) TARGET="aarch64-apple-darwin"; RUST_TARGETS=(aarch64-apple-darwin) ;;
  x64) TARGET="x86_64-apple-darwin"; RUST_TARGETS=(x86_64-apple-darwin) ;;
  universal) TARGET="universal-apple-darwin"; RUST_TARGETS=(aarch64-apple-darwin x86_64-apple-darwin) ;;
  *) die "--arch must be native, arm64, x64, or universal" ;;
esac

if ((${#RUST_TARGETS[@]})); then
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
fi

check_toolchain

if ((RUN_VERIFY)); then
  "$SCRIPT_DIR/scripts/verify.sh" --quick
elif ((SKIP_NPM_CI == 0)); then
  step "Installing npm dependencies from the lockfile"
  npm ci
fi

step "Building standalone macOS release executable ($ARCH)"
if [[ -n "$TARGET" ]]; then
  npm run tauri build -- --target "$TARGET" --no-bundle
  bin_src="src-tauri/target/$TARGET/release/rapidsuite"
else
  npm run tauri build -- --no-bundle
  bin_src="src-tauri/target/release/rapidsuite"
fi

[[ -x "$bin_src" ]] || die "release executable not found at $bin_src"

step "Collecting release executable"
version="$(app_version)"
out="dist/$version/macos"
rm -rf "$out"
mkdir -p "$out"
out_name="rapidsuite"
if [[ "$ARCH" != "native" ]]; then
  out_name="rapidsuite_${ARCH}"
fi
cp "$bin_src" "$out/$out_name"
chmod +x "$out/$out_name"

if ((ADHOC)); then
  codesign --force --sign - "$out/$out_name"
  if ! codesign --verify --strict "$out/$out_name"; then
    rm -f "$out/$out_name"
    die "ad-hoc codesign verification failed"
  fi
  ok "ad-hoc codesign verified"
fi

(
  cd "$out"
  write_checksums "$out_name"
)

ok "release executable ready at $out/$out_name"
ls -lh "$out/$out_name" "$out/SHA256SUMS"
