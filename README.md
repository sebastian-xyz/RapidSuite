# RapidSuite

[Deutsch](README.de.md) | **English**

RapidSuite is a compact desktop launcher for the **RapidRAW** photography workflow. It displays all five ecosystem apps in workflow order, detects installed applications automatically, launches them detached, monitors their running state, and helps you download or locate missing apps.

## Ecosystem Software

| Software | Repository |
| --- | --- |
| **RapidReady** | [gh://on370/rapidready](https://github.com/on370/rapidready) |
| **RapidSelect** | [gh://sebastian-xyz/rapidselect](https://github.com/sebastian-xyz/rapidselect) |
| **RapidLocate** | [gh://sebastian-xyz/RapidLocate](https://github.com/sebastian-xyz/RapidLocate) |
| **RapidRAW** | [gh://CyberTimon/RapidRAW](https://github.com/CyberTimon/RapidRAW) |
| **RapidTimelapse** | [gh://crispin81/RapidTimelapse](https://github.com/crispin81/RapidTimelapse) |

## Features

- **Automatic detection:** Finds installed apps on Windows (Uninstall Registry, standard install folders, `PATH`), macOS (`/Applications`, `~/Applications`, Spotlight), and Linux (`PATH`, `/usr/bin`, `/opt`, Flatpak exports and `flatpak info`, AppImages, `.desktop` entries).
- **Manual path dialog:** Lets you pick any executable, `.app` bundle, AppImage, or Linux Flatpak ID with live validation. Shows every location searched automatically and allows resetting back to auto-detection at any time.
- **Detached launch and run status:** Starts apps without a shell and detached from RapidSuite. Checks running processes on demand via `sysinfo` every 2 seconds while visible or launching, stops polling while minimized, and can minimize the launcher automatically once an app is running.
- **Languages and themes:** Includes English and German translations (`i18next`), Light and Dark themes following the system setting, full keyboard navigation, and a frameless resizable window (default `800 x 730`, width `680` to `1100`, minimum height `540`, clamped to 90% of small screens).


## Development

### Prerequisites

- **Node.js 22 or newer** (`.nvmrc`: 24, npm 11.10 or newer recommended, or pass `--before=YYYY-MM-DD` with npm 10)
- **Rust 1.100.0** (pinned in `rust-toolchain.toml` with `rustfmt`, `clippy`, and `llvm-tools-preview`)
- System libraries required by [Tauri v2](https://v2.tauri.app/start/prerequisites/)

### Common Commands

```bash
npm ci                         # Install locked frontend dependencies
npm run tauri dev              # Run RapidSuite locally
scripts/verify.sh --quick      # Cooldown, format, lint, typecheck, i18n, clippy, unit tests
scripts/verify.sh              # Full CI gate including audits and coverage thresholds
npm run deps:check-updates     # Check direct npm and Cargo updates under the 14-day cooldown
```

### Building Releases

- **Standalone executables:** `./build_linux.sh` (supports `--install-local` for `~/.local/bin`, icon, and `.desktop` entry) and `./build_macos.sh`
- **Platform installers:** `scripts/build-linux.sh` (AppImage, deb, rpm), `scripts/build-macos.sh` (Universal `.dmg` and `.app.zip`), and `scripts/build-windows.ps1` (NSIS `.exe`)

All build scripts place outputs together with `SHA256SUMS` under `dist/<version>/<os>/`.

## License and Attribution

- Licensed under the **GNU Affero General Public License v3.0** ([LICENSE](LICENSE)).
- App discovery and Linux AppImage environment cleanup (`LD_LIBRARY_PATH` and `LD_PRELOAD`) generalize patterns from [RapidReady](https://github.com/on370/rapidready) (MIT license).
