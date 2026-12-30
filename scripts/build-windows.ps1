<#
.SYNOPSIS
  Builds the RapidSuite Windows NSIS installer and writes SHA256SUMS.

.DESCRIPTION
  Output: dist\<version>\windows\ containing the NSIS installer (.exe) and SHA256SUMS.
  Windows code signing is picked up automatically by Tauri if configured via environment
  variables or tauri.conf.json (bundle.windows.certificateThumbprint / signCommand).

.PARAMETER SkipVerify
  Skip running the verification gate before building (used in CI where verify is a separate job).
#>
[CmdletBinding()]
param(
  [switch]$SkipVerify
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $RepoRoot

function Write-Step([string]$Message) {
  Write-Host "`n==> $Message" -ForegroundColor Cyan
}

Write-Step 'Checking toolchain'
$nodeVer = (node --version).TrimStart('v')
$npmVer = (npm --version).Trim()
$rustcVer = ((rustc --version) -split ' ')[1]
Write-Host "    ok  node $nodeVer, npm $npmVer, rustc $rustcVer"

if (-not $SkipVerify) {
  Write-Step 'Running dependency cooldown check'
  node scripts/check-dependency-cooldown.mjs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Step 'Installing npm dependencies from the lockfile'
npm ci
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if (-not $SkipVerify) {
  Write-Step 'Running frontend & Rust checks'
  npm run format:check; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  npm run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  npm run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  npm run i18n:check; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  npm run test:coverage; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  npm run test:scripts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  cargo test --manifest-path src-tauri/Cargo.toml --locked; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$nsisDir = 'src-tauri/target/release/bundle/nsis'
if (Test-Path $nsisDir) { Remove-Item -Recurse -Force $nsisDir }

Write-Step 'Building Windows NSIS installer'
npm run tauri build -- --bundles nsis
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Step 'Collecting artifacts and writing SHA256SUMS'
$version = (Get-Content -Raw 'package.json' | ConvertFrom-Json).version
$outDir = Join-Path 'dist' (Join-Path $version 'windows')
if (Test-Path $outDir) { Remove-Item -Recurse -Force $outDir }
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

if (-not (Test-Path $nsisDir)) {
  throw "No NSIS bundle directory found at $nsisDir"
}
$installers = @(Get-ChildItem -Path $nsisDir -Filter '*.exe' -File)
if ($installers.Count -eq 0) {
  throw "No NSIS installer (.exe) found in $nsisDir"
}

$checksumLines = @()
foreach ($file in $installers) {
  $dest = Join-Path $outDir $file.Name
  Copy-Item -Path $file.FullName -Destination $dest -Force
  $hash = (Get-FileHash -Path $dest -Algorithm SHA256).Hash.ToLowerInvariant()
  $checksumLines += "$hash  $($file.Name)"
}

$checksumPath = Join-Path $outDir 'SHA256SUMS'
[System.IO.File]::WriteAllLines($checksumPath, $checksumLines, (New-Object System.Text.UTF8Encoding $false))

Write-Host "`nArtifacts in ${outDir}:"
Get-ChildItem -Path $outDir | Format-Table Name, Length -AutoSize
Get-Content -Path $checksumPath
