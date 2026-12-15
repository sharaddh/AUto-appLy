<#
.SYNOPSIS
  Start WAHA (Docker) + the WhatsApp Controller (Node) on this PC.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\start.ps1
.EXAMPLE (controller only)
  powershell -ExecutionPolicy Bypass -File scripts\start.ps1 -SkipDocker
#>
[CmdletBinding()]
param([switch]$SkipDocker)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

if (-not (Test-Path '.env')) {
  throw '.env not found. Run scripts\setup.ps1 first.'
}

if (-not $SkipDocker) {
  Write-Host 'Starting WAHA (Docker)...'
  # --force-recreate guarantees the container env matches the CURRENT .env.
  # Without it, WAHA keeps running with secrets from container-creation time;
  # if .env was regenerated since, every API call fails with HTTP 401.
  # The ./sessions volume (QR pairing) is preserved across recreation.
  docker compose up -d --force-recreate waha
  if ($LASTEXITCODE -ne 0) { throw 'docker compose up failed. Is Docker Desktop running?' }
}

if (-not (Test-Path 'dist\index.js')) {
  Write-Host 'dist/ not found — building...'
  npm run build
  if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
}

Write-Host 'Starting WhatsApp Controller on http://127.0.0.1:4310 (Ctrl+C to stop)...'
npm start
