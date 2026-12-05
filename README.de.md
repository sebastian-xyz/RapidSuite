# RapidSuite

**Deutsch** | [English](README.md)

RapidSuite ist ein kompakter Desktop-Launcher für den **RapidRAW**-Foto-Workflow. Er zeigt alle fünf Apps in Workflow-Reihenfolge an, erkennt installierte Anwendungen automatisch, startet sie losgelöst, überwacht ihren Laufstatus und hilft beim Herunterladen oder manuellen Setzen fehlender Pfade.

## Ökosystem-Software

| Software           | Repository                                                                     |
| ------------------ | ------------------------------------------------------------------------------ |
| **RapidReady**     | [gh://on370/rapidready](https://github.com/on370/rapidready)                   |
| **RapidSelect**    | [gh://sebastian-xyz/rapidselect](https://github.com/sebastian-xyz/rapidselect) |
| **RapidLocate**    | [gh://sebastian-xyz/RapidLocate](https://github.com/sebastian-xyz/RapidLocate) |
| **RapidRAW**       | [gh://CyberTimon/RapidRAW](https://github.com/CyberTimon/RapidRAW)             |
| **RapidTimelapse** | [gh://crispin81/RapidTimelapse](https://github.com/crispin81/RapidTimelapse)   |

## Funktionen

- **Automatische Erkennung:** Findet installierte Apps unter Windows (Uninstall-Registry, Standardordner, `PATH`), macOS (`/Applications`, `~/Applications`, Spotlight) und Linux (`PATH`, `/usr/bin`, `/opt`, Flatpak-Exporte und `flatpak info`, AppImages, `.desktop`-Dateien).
- **Manueller Pfad-Dialog:** Ermöglicht die Auswahl beliebiger Programmdateien, `.app`-Bundles, AppImages oder Linux-Flatpak-IDs mit Live-Prüfung. Zeigt alle automatisch durchsuchten Orte an und lässt gesetzte Pfade jederzeit wieder auf die automatische Erkennung zurücksetzen.
- **Losgelöster Start und Laufstatus:** Startet Apps ohne Shell und unabhängig vom Launcher. Prüft laufende Prozesse bedarfsweise über `sysinfo` alle 2 Sekunden, solange das Fenster sichtbar ist oder eine App startet. Im minimierten Zustand ruht die Prüfung. Optional minimiert sich RapidSuite automatisch, sobald die gestartete App läuft.
- **Sprachen und Design:** Bietet eine Oberfläche auf Deutsch und Englisch (`i18next`), Hell- und Dunkelmodus passend zum System, vollständige Tastaturbedienung und ein rahmenloses, skalierbares Fenster (Standard `800 x 730`, Breite `680` bis `1100`, Mindesthöhe `540`, auf kleinen Bildschirmen automatisch auf 90 % begrenzt).

## Entwicklung

### Voraussetzungen

- **Node.js ab Version 22** (`.nvmrc`: 24, empfohlen ab npm 11.10, bei npm 10 mit `--before=YYYY-MM-DD`)
- **Rust 1.100.0** (festgelegt in `rust-toolchain.toml` mit `rustfmt`, `clippy` und `llvm-tools-preview`)
- Systembibliotheken gemäß [Tauri v2](https://v2.tauri.app/start/prerequisites/)

### Wichtige Befehle

```bash
npm ci                         # Gesperrte Frontend-Abhängigkeiten installieren
npm run tauri dev              # RapidSuite lokal starten
scripts/verify.sh --quick      # Cooldown, Format, Lint, Typecheck, i18n, Clippy, Tests
scripts/verify.sh              # Volles CI-Gate inkl. Audits und Coverage-Schwellen
npm run deps:check-updates     # Direkte npm- und Cargo-Updates unter 14-Tage-Cooldown prüfen
```

### Release-Builds erstellen

- **Eigenständige Executables:** `./build_linux.sh` (mit `--install-local` für `~/.local/bin`, Icon und `.desktop`-Datei) sowie `./build_macos.sh`
- **Plattform-Installer:** `scripts/build-linux.sh` (AppImage, deb, rpm), `scripts/build-macos.sh` (Universal `.dmg` und `.app.zip`) sowie `scripts/build-windows.ps1` (NSIS `.exe`)

Alle Build-Skripte legen die erzeugten Dateien zusammen mit `SHA256SUMS` unter `dist/<version>/<os>/` ab.

## Lizenz und Danksagung

- Lizenziert unter der **GNU Affero General Public License v3.0** ([LICENSE](LICENSE)).
- App-Erkennung und Linux-AppImage-Umgebungsbereinigung (`LD_LIBRARY_PATH` und `LD_PRELOAD`) basieren auf den verallgemeinerten Ansätzen aus [RapidReady](https://github.com/on370/rapidready) (MIT-Lizenz).
