# Changelog

All notable changes to RapidSuite will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] (2026-12-03)

### Added

- **Frameless Tauri 2 launcher shell:** Custom draggable title bar, edge and corner resize handles (default `800 x 730`, width `680` to `1100`, minimum height `540`, clamped to 90% of small monitor work areas), single-instance support, Light and Dark theme tokens following OS preference, and DE/EN localization via `i18next`.
- **Static app registry and cross-platform discovery:** Workflow list for RapidReady, RapidSelect, RapidLocate _(optional)_, RapidRAW, and RapidTimelapse _(optional)_ with parallel detection across Windows (Uninstall Registry, known folders, `PATH`), macOS (`/Applications`, `~/Applications`, Spotlight), and Linux (`PATH`, `/usr/bin`, `/opt`, Flatpak exports and `flatpak info`, AppImages, `.desktop` entries).
- **Workflow UI and keyboard navigation:** Timeline step nodes, clickable app tiles with accessible status symbols, setup menu (_Get_ and _Set path…_) with disabled _Release coming soon_ state for unreleased apps, and overflow menu (_Change path…_ and _Reset to auto-detect_).
- **Path configuration dialog:** Native file picker, live debounced path validation (`notFound`, `notExecutable`, `nameMismatch` with _Apply anyway_), localized list of searched locations, atomic `config.json` persistence (`0600` Unix permissions and corrupted config `.bak` recovery), and reset to auto-detection.
- **Detached launching, process monitoring, and Get links:** Detached shell-free app launching on Windows, macOS (`open -a`), and Linux (including Flatpak `run` and AppImage `LD_LIBRARY_PATH` and `LD_PRELOAD` cleanup), demand-driven `sysinfo` process tracking with a 10 s launch timeout and optional auto-minimize, and Rust-only `open_get_url`.
- **Supply-chain security and release automation:** 14-day dependency cooldown across npm, Cargo, Dependabot, and CI (`scripts/check-dependency-cooldown.mjs`), cooldown-aware update checker (`scripts/check-dependency-updates.mjs`), `cargo-deny` policy, standalone executable build scripts (`build_linux.sh`, `build_macos.sh`), and multi-OS CI and release workflows for Linux, macOS, and Windows with `SHA256SUMS`.
