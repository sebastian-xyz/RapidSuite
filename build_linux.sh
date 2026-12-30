#!/usr/bin/env bash
# build_linux.sh - builds a standalone RapidSuite release executable for Linux (no bundler).
#
#   ./build_linux.sh                    build plain release binary -> dist/<version>/linux/rapidsuite
#   ./build_linux.sh --verify           run scripts/verify.sh --quick before building
#   ./build_linux.sh --skip-npm-ci      skip `npm ci` (reuse existing node_modules)
#   ./build_linux.sh --install-local    also install binary, icon, and .desktop entry under ~/.local
#
# Output: dist/<version>/linux/rapidsuite and SHA256SUMS.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "$SCRIPT_DIR/scripts/lib/common.sh"
cd "$SCRIPT_DIR"

RUN_VERIFY=0
SKIP_NPM_CI=0
INSTALL_LOCAL=0

while (($#)); do
  case "$1" in
    --verify) RUN_VERIFY=1 ;;
    --skip-npm-ci) SKIP_NPM_CI=1 ;;
    --install-local) INSTALL_LOCAL=1 ;;
    -h | --help) sed -n '2,9p' "$0"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done

[[ "$(uname -s)" == "Linux" ]] || die "build_linux.sh runs on Linux only."

step "Checking Linux WebKit/GTK libraries"
require_cmd pkg-config "Install pkg-config with your package manager."
missing=()
for module in webkit2gtk-4.1 librsvg-2.0; do
  pkg-config --exists "$module" || missing+=("$module")
done
if ((${#missing[@]})); then
  die "missing pkg-config modules: ${missing[*]}. See https://v2.tauri.app/start/prerequisites/"
fi
ok "system libraries present"

check_toolchain

if ((RUN_VERIFY)); then
  "$SCRIPT_DIR/scripts/verify.sh" --quick
elif ((SKIP_NPM_CI == 0)); then
  step "Installing npm dependencies from the lockfile"
  npm ci
fi

step "Building standalone Linux release executable"
npm run tauri build -- --no-bundle

bin_src="src-tauri/target/release/rapidsuite"
[[ -x "$bin_src" ]] || die "release executable not found at $bin_src"

step "Collecting release executable"
version="$(app_version)"
out="dist/$version/linux"
rm -rf "$out"
mkdir -p "$out"
cp "$bin_src" "$out/rapidsuite"
chmod +x "$out/rapidsuite"
(
  cd "$out"
  write_checksums rapidsuite
)

if ((INSTALL_LOCAL)); then
  local_bin="$HOME/.local/bin/rapidsuite"
  local_icon="$HOME/.local/share/icons/rapidsuite.png"
  local_desktop="$HOME/.local/share/applications/rapidsuite.desktop"

  mkdir -p "$HOME/.local/bin" "$HOME/.local/share/icons" "$HOME/.local/share/applications"
  cp "$out/rapidsuite" "$local_bin"
  chmod +x "$local_bin"
  ok "installed $local_bin"

  icon_src="src-tauri/icons/icon.png"
  [[ -f "$icon_src" ]] || die "icon not found at $icon_src"
  cp "$icon_src" "$local_icon"
  ok "installed $local_icon"

  cat >"$local_desktop" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=RapidSuite
Comment=Desktop launcher for the RapidRAW photography workflow ecosystem
Comment[de]=Desktop-Launcher für das RapidRAW-Foto-Workflow-Ökosystem
Exec=$local_bin
Icon=$local_icon
Terminal=false
Categories=Graphics;Photography;Utility;
StartupWMClass=rapidsuite
EOF
  ok "installed $local_desktop"

  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true
  fi
fi

ok "release executable ready at $out/rapidsuite"
ls -lh "$out/rapidsuite" "$out/SHA256SUMS"
