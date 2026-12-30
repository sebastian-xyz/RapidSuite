#!/usr/bin/env bash
# build-linux.sh - builds RapidSuite for Linux (AppImage, deb, rpm).
#
#   scripts/build-linux.sh                    verify, then build all bundles
#   scripts/build-linux.sh --install-deps     also install the system packages (sudo)
#   scripts/build-linux.sh --skip-verify      build only (CI runs verify in its own job)
#   scripts/build-linux.sh --bundles deb      choose bundles (comma separated)
#
# Output: dist/<version>/linux/ with the bundles and SHA256SUMS.
set -euo pipefail

# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"
cd "$(repo_root)"

INSTALL_DEPS=0
SKIP_VERIFY=0
BUNDLES="appimage,deb,rpm"
while (($#)); do
  case "$1" in
    --install-deps) INSTALL_DEPS=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --bundles) BUNDLES="${2:?--bundles needs a value}"; shift ;;
    -h | --help) sed -n '2,10p' "$0"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done

[[ "$(uname -s)" == "Linux" ]] || die "build-linux.sh runs on Linux only."

[[ -n "$BUNDLES" ]] || die "--bundles must not be empty"
[[ "$BUNDLES" != ,* && "$BUNDLES" != *, && "$BUNDLES" != *,,* ]] || die "invalid --bundles value: '$BUNDLES'"
IFS=',' read -r -a requested_bundles <<<"$BUNDLES"
unique_bundles=()
for raw_bundle in "${requested_bundles[@]}"; do
  bundle="${raw_bundle// /}"
  case "$bundle" in
    appimage | deb | rpm) ;;
    *) die "unknown bundle type: '$bundle' (allowed: appimage, deb, rpm)" ;;
  esac
  already_added=0
  for existing in ${unique_bundles[@]+"${unique_bundles[@]}"}; do
    if [[ "$existing" == "$bundle" ]]; then
      already_added=1
      break
    fi
  done
  if ((already_added == 0)); then
    unique_bundles+=("$bundle")
  fi
done
BUNDLES="$(IFS=','; echo "${unique_bundles[*]}")"

# Tauri v2 prerequisites, see https://v2.tauri.app/start/prerequisites/
distro_family() {
  local id="" like=""
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    id="${ID:-}"; like="${ID_LIKE:-}"
  fi
  case " $id $like " in
    *" debian "* | *" ubuntu "*) echo debian ;;
    *" fedora "* | *" rhel "*) echo fedora ;;
    *" arch "*) echo arch ;;
    *) echo unknown ;;
  esac
}

install_command() {
  case "$1" in
    debian) echo "sudo apt-get update && sudo apt-get install -y libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev" ;;
    fedora) echo "sudo dnf install -y webkit2gtk4.1-devel openssl-devel curl wget file libappindicator-gtk3-devel librsvg2-devel libxdo-devel && sudo dnf group install -y c-development" ;;
    arch) echo "sudo pacman -S --needed --noconfirm webkit2gtk-4.1 base-devel curl wget file openssl appmenu-gtk-module libappindicator-gtk3 librsvg xdotool" ;;
    *) echo "" ;;
  esac
}

step "Checking system libraries"
family="$(distro_family)"
missing=()
require_cmd pkg-config "Install pkg-config with your package manager."
for module in webkit2gtk-4.1 librsvg-2.0 openssl; do
  pkg-config --exists "$module" || missing+=("$module")
done
command -v file >/dev/null 2>&1 || missing+=("file")

if ((${#missing[@]})); then
  cmd="$(install_command "$family")"
  if ((INSTALL_DEPS)) && [[ -n "$cmd" ]]; then
    info "installing: $cmd"
    bash -c "$cmd"
  elif [[ -n "$cmd" ]]; then
    die "missing: ${missing[*]}. Install them with:
    $cmd
or run this script with --install-deps."
  else
    die "missing: ${missing[*]}. See https://v2.tauri.app/start/prerequisites/ for your distribution."
  fi
fi
ok "system libraries present ($family)"

if ((SKIP_VERIFY)); then
  check_toolchain
  step "Installing npm dependencies from the lockfile"
  npm ci
else
  "$(dirname "${BASH_SOURCE[0]}")/verify.sh"
fi

bundle_dir="src-tauri/target/release/bundle"
rm -rf "$bundle_dir/appimage" "$bundle_dir/deb" "$bundle_dir/rpm"

step "Building bundles: $BUNDLES"
# Note: the AppImage bundler downloads linuxdeploy at build time.
npm run tauri build -- --bundles "$BUNDLES"

step "Collecting artifacts"
version="$(app_version)"
out="dist/$version/linux"
rm -rf "$out"
mkdir -p "$out"
artifacts=()
shopt -s nullglob
for bundle in "${unique_bundles[@]}"; do
  case "$bundle" in
    appimage) matched=("$bundle_dir"/appimage/*.AppImage) ;;
    deb) matched=("$bundle_dir"/deb/*.deb) ;;
    rpm) matched=("$bundle_dir"/rpm/*.rpm) ;;
  esac
  ((${#matched[@]})) || die "requested bundle '$bundle' produced no artifacts in $bundle_dir/$bundle"
  artifacts+=("${matched[@]}")
done
shopt -u nullglob
((${#artifacts[@]})) || die "no bundles found in $bundle_dir"
cp "${artifacts[@]}" "$out/"
(
  cd "$out"
  write_checksums -- *
)
ok "artifacts in $out"
ls -l "$out"
