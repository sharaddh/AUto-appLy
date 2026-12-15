<#
.SYNOPSIS
  Stop only the processes THIS launcher started (verified PID records), in reverse
  dependency order, then stop WAHA via Docker Compose WITHOUT removing volumes.
  Never deletes SQLite databases, WAHA sessions, backups, or user data.
  Externally-started processes (e.g. a manually launched controller) are reported, not killed.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-LauncherLog

Write-LauncherLog '=== STOP: Wellfound Automation launcher ==='
$results = @()
function Add-Result([string]$Name, [string]$State, [string]$Port, [string]$Detail) {
  $script:results += @{ Name = $Name; State = $State; Port = $Port; Detail = $Detail }
}

# Reverse dependency order: Controller -> Bridge -> Dashboard -> WAHA
$r = Stop-ManagedService -Key 'whatsapp-controller' -Fragment 'dist/index.js' -Port $script:ControllerPort
Add-Result -Name 'WhatsApp Controller' -State $r.State -Port $script:ControllerPort -Detail $r.Detail

$bridge = Get-BridgeInfo
if ($bridge.Implemented -and $bridge.Enabled) {
  $r = Stop-ManagedService -Key 'wellfound-bridge' -Fragment 'src/index.js controller-bridge' -Port $bridge.Port
  Add-Result -Name 'Wellfound bridge' -State $r.State -Port $bridge.Port -Detail $r.Detail
} else {
  Add-Result -Name 'Wellfound bridge' -State 'skipped' -Port $bridge.Port -Detail $(if (-not $bridge.Implemented) { 'not implemented - nothing to stop' } else { 'disabled in config - nothing to stop' })
}

$r = Stop-ManagedService -Key 'wellfound-dashboard' -Fragment 'src/index.js dashboard' -Port $script:DashboardPort
Add-Result -Name 'Wellfound dashboard' -State $r.State -Port $script:DashboardPort -Detail $r.Detail

# WAHA: compose down (no -v): container/network removed, ./sessions bind volume + data preserved.
Write-LauncherLog 'Stopping WAHA (docker compose down - volumes/sessions preserved)...'
$dockerOk = $false
try { $null = & docker info --format '{{.ServerVersion}}' 2>&1; $dockerOk = ($LASTEXITCODE -eq 0) } catch { }
if ($dockerOk) {
  & docker compose --project-directory $script:ControllerDir -f (Join-Path $script:ControllerDir 'docker-compose.yml') down 2>&1 | ForEach-Object { Write-Host $_ }
  Add-Result -Name 'WAHA (Docker)' -State 'stopped' -Port $script:WahaPort -Detail 'compose down (sessions volume preserved)'
} else {
  Add-Result -Name 'WAHA (Docker)' -State 'unknown' -Port $script:WahaPort -Detail 'Docker unavailable - container state unknown (start Docker Desktop and run stop again if needed)'
}

# Preservation evidence (existence only, nothing deleted)
$wfDb = Join-Path $script:WellfoundDir 'data\wellfound.sqlite'
$ctlDb = Join-Path $script:ControllerDir 'data\controller.sqlite'
$sessionsDir = Join-Path $script:ControllerDir 'sessions'
Write-LauncherLog "Preserved: Wellfound DB exists=$(Test-Path $wfDb); Controller DB exists=$(Test-Path $ctlDb); WAHA sessions dir exists=$(Test-Path $sessionsDir)."

Show-ServiceSummary -Rows $results
Write-LauncherLog 'STOP complete.'
exit 0
