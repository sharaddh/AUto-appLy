<#
.SYNOPSIS
  Single-click startup for the three-project Wellfound automation stack.
  Order: validate -> WAHA (Docker) -> Wellfound dashboard -> bridge (only if
  implemented+enabled) -> WhatsApp Controller -> health verification -> summary.
  LangGraph (D:\apply) is a per-job CLI invoked by Wellfound, never started here.
  This launcher never submits applications and never approves jobs.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1 -NoOpen
#>
[CmdletBinding()]
param([switch]$NoOpen)

$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-LauncherLog

$results = @()
function Add-Result([string]$Name, [string]$State, [string]$Port, [string]$Detail) {
  $script:results += @{ Name = $Name; State = $State; Port = $Port; Detail = $Detail }
}

Write-LauncherLog '=== START: Wellfound Automation launcher ==='

# ---------- 1. Validate runtimes ----------
$validationOk = $true
$nodeVer = $null
try { $nodeVer = (& node --version 2>&1 | Select-Object -First 1).ToString().Trim() } catch { }
if ($nodeVer -match '^v(\d+)\.') {
  if ([int]$matches[1] -ge 24) { Write-LauncherLog "Node.js $nodeVer OK" }
  else { Write-LauncherLog "Node.js $nodeVer found but >= 24 required (controller engines + Wellfound tested on 24)." 'ERROR'; $validationOk = $false }
} else { Write-LauncherLog 'Node.js not found on PATH (>= 24 required).' 'ERROR'; $validationOk = $false }

$pyVer = $null
try { $pyVer = (& python --version 2>&1 | Select-Object -First 1).ToString().Trim() } catch { }
if ($pyVer -match 'Python 3\.(\d+)') {
  if ([int]$matches[1] -ge 11) { Write-LauncherLog "$pyVer OK (LangGraph on-demand prerequisite)" }
  else { Write-LauncherLog "$pyVer found but Python >= 3.11 required by D:\apply." 'ERROR'; $validationOk = $false }
} else { Write-LauncherLog 'Python not found on PATH (>= 3.11 required by D:\apply).' 'ERROR'; $validationOk = $false }

$dockerOk = $false
try {
  $null = & docker --version 2>&1
  if ($LASTEXITCODE -eq 0) {
    $null = & docker info --format '{{.ServerVersion}}' 2>&1
    $dockerOk = ($LASTEXITCODE -eq 0)
  }
} catch { $dockerOk = $false }
if (-not $dockerOk) {
  Write-LauncherLog 'Docker not available or daemon not running (start Docker Desktop). WAHA step will fail; other services continue.' 'ERROR'
}

# ---------- 2. Validate project files + env (values never printed) ----------
$wfIndex  = Join-Path $script:WellfoundDir 'src\index.js'
$wfModules = Join-Path $script:WellfoundDir 'node_modules'
$applyMain = Join-Path $script:ApplyDir 'main.py'
$ctlDist   = Join-Path $script:ControllerDir 'dist\index.js'
$ctlEnv    = Join-Path $script:ControllerDir '.env'
$ctlCli    = Join-Path $script:ControllerDir 'dist\cli.js'

if (-not (Test-Path $wfIndex))  { Write-LauncherLog "Wellfound entry point missing: $wfIndex" 'ERROR'; $validationOk = $false }
if (-not (Test-Path $wfModules)) { Write-LauncherLog "Wellfound node_modules missing - run: cd $script:WellfoundDir; npm install" 'ERROR' }
if (-not (Test-Path $applyMain)) { Write-LauncherLog "LangGraph entry point missing: $applyMain (Wellfound will fail per-job; launcher cannot fix D:\apply)" 'ERROR' }
Write-LauncherLog "LangGraph on-demand check: main.py present=$(Test-Path $applyMain) (invoked by Wellfound per job; never started as a service)."

if (-not (Test-Path $ctlDist)) {
  Write-LauncherLog 'Controller dist missing - building (npm run build)...'
  Push-Location $script:ControllerDir
  try { & npm run build 2>&1 | ForEach-Object { if (Test-LogLineSafe $_) { Write-Host $_ } } } finally { Pop-Location }
  if (-not (Test-Path $ctlDist)) { Write-LauncherLog 'Controller build failed; see output above.' 'ERROR'; $validationOk = $false }
}

$ctlEnvOk = $true
if (-not (Test-Path $ctlEnv)) {
  Write-LauncherLog "Controller .env missing ($ctlEnv) - run scripts\setup.ps1 in D:\whatsapp-controller first." 'ERROR'
  $ctlEnvOk = $false; $validationOk = $false
} else {
  foreach ($k in 'WAHA_API_KEY', 'WAHA_WEBHOOK_SECRET', 'WELLFOUND_API_KEY') {
    $st = Get-EnvKeyState -Path $ctlEnv -Key $k
    if ($st -ne 'ok') { Write-LauncherLog "Controller .env $k state: $st (must be set to a real secret; values never printed)." 'ERROR'; $ctlEnvOk = $false; $validationOk = $false }
  }
  if ($ctlEnvOk) { Write-LauncherLog 'Controller .env required keys present (values not shown).' }
}
$wahaApiKey  = if (Test-Path $ctlEnv) { Get-EnvFileValue -Path $ctlEnv -Key 'WAHA_API_KEY' } else { $null }
$wahaSession = if (Test-Path $ctlEnv) { Get-EnvFileValue -Path $ctlEnv -Key 'WAHA_SESSION_NAME' } else { $null }
if (-not $wahaSession) { $wahaSession = 'default' }
$wellfoundKey = if (Test-Path $ctlEnv) { Get-EnvFileValue -Path $ctlEnv -Key 'WELLFOUND_API_KEY' } else { $null }

# ---------- 3. WAHA (Docker Compose) ----------
$wahaState = 'failed'; $wahaDetail = 'not attempted'
if (-not $dockerOk) {
  $wahaDetail = 'Docker unavailable (see validation above)'
} else {
  Write-LauncherLog 'Starting WAHA via Docker Compose (project: whatsapp-controller)...'
  & docker compose --project-directory $script:ControllerDir -f (Join-Path $script:ControllerDir 'docker-compose.yml') up -d 2>&1 | ForEach-Object { Write-Host $_ }
  $ping = Wait-Health -Url "http://127.0.0.1:$script:WahaPort/ping" -TimeoutSec 90
  if (-not $ping.Ok) {
    $wahaDetail = 'container did not answer /ping within 90s - check: docker compose -f D:\whatsapp-controller\docker-compose.yml logs waha'
  } else {
    $sessionHeaders = @{}
    if ($wahaApiKey) { $sessionHeaders['X-Api-Key'] = $wahaApiKey }
    $sess = Invoke-HealthProbe -Url "http://127.0.0.1:$script:WahaPort/api/sessions/$wahaSession" -Headers $sessionHeaders -TimeoutSec 5
    if ($sess.StatusCode -eq 401 -or $sess.StatusCode -eq 403) {
      Write-LauncherLog 'WAHA rejected the API key (401) - container env is stale vs .env; recreating WAHA once (sessions volume preserved)...' 'WARN'
      & docker compose --project-directory $script:ControllerDir -f (Join-Path $script:ControllerDir 'docker-compose.yml') up -d --force-recreate waha 2>&1 | ForEach-Object { Write-Host $_ }
      $null = Wait-Health -Url "http://127.0.0.1:$script:WahaPort/ping" -TimeoutSec 90
      $sess = Invoke-HealthProbe -Url "http://127.0.0.1:$script:WahaPort/api/sessions/$wahaSession" -Headers $sessionHeaders -TimeoutSec 5
    }
    if ($sess.StatusCode -eq 404 -and (Test-Path $ctlCli)) {
      Write-LauncherLog "WAHA session '$wahaSession' not found - creating it via controller CLI (node dist/cli.js waha-setup)..."
      Push-Location $script:ControllerDir
      try { & node dist/cli.js waha-setup 2>&1 | ForEach-Object { if (Test-LogLineSafe $_) { Write-Host $_ } } } finally { Pop-Location }
      $sess = Invoke-HealthProbe -Url "http://127.0.0.1:$script:WahaPort/api/sessions/$wahaSession" -Headers $sessionHeaders -TimeoutSec 5
    }
    if ($sess.Ok -and (Test-Path $ctlCli)) {
      # A recreated WAHA can leave an existing session STOPPED; start it (idempotent) if so.
      $stoppedNow = $false
      try {
        $r0 = Invoke-WebRequest -Uri "http://127.0.0.1:$script:WahaPort/api/sessions/$wahaSession" -UseBasicParsing -TimeoutSec 5 -Headers $sessionHeaders -ErrorAction Stop
        $stoppedNow = (($r0.Content | ConvertFrom-Json).status -eq 'STOPPED')
      } catch { }
      if ($stoppedNow) {
        Write-LauncherLog "WAHA session '$wahaSession' is STOPPED - starting it via controller CLI (waha-setup)..."
        Push-Location $script:ControllerDir
        try { & node dist/cli.js waha-setup 2>&1 | ForEach-Object { if (Test-LogLineSafe $_) { Write-Host $_ } } } finally { Pop-Location }
      }
    }
    if ($sess.Ok) {
      $wahaState = 'running'; $wahaDetail = "healthy; session '$wahaSession' reachable"
      # Session pairing status (string only, no numbers printed)
      try {
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:$script:WahaPort/api/sessions/$wahaSession" -UseBasicParsing -TimeoutSec 5 -Headers $sessionHeaders -ErrorAction Stop
        $sj = $r.Content | ConvertFrom-Json
        if ($sj.status) { $wahaDetail = "healthy; session '$wahaSession' = $($sj.status)" + $(if ($sj.status -eq 'SCAN_QR_CODE') { ' (needs QR pairing in WAHA dashboard)' } else { '' }) }
      } catch { }
    } elseif ($sess.StatusCode -eq 401 -or $sess.StatusCode -eq 403) {
      $wahaDetail = 'API key still rejected (401) after recreate - compare .env WAHA_API_KEY with container env (values never printed); run: npm run cli -- waha-diagnose'
    } else {
      $wahaDetail = "session probe HTTP $($sess.StatusCode) - check docker logs"
    }
  }
}
Add-Result -Name 'WAHA (Docker)' -State $wahaState -Port $script:WahaPort -Detail $wahaDetail

# ---------- 4. Wellfound dashboard ----------
if (Test-Path $wfIndex) {
  $r = Start-ManagedService -Key 'wellfound-dashboard' -WorkDir $script:WellfoundDir `
    -Arguments @('src/index.js', 'dashboard') -Fragment 'src/index.js dashboard' -Port $script:DashboardPort `
    -HealthUrl "http://127.0.0.1:$script:DashboardPort/api/stats" -HealthTimeoutSec 30
  $stateLabel = switch ($r.State) { 'started' { 'running' } 'already-running' { 'running' } 'external-running' { 'running (external)' } default { 'failed' } }
  Add-Result -Name 'Wellfound dashboard' -State $stateLabel -Port $script:DashboardPort -Detail $r.Detail
} else {
  Add-Result -Name 'Wellfound dashboard' -State 'failed' -Port $script:DashboardPort -Detail 'entry point missing (see validation)'
}

# ---------- 5. Wellfound bridge (only if implemented + enabled) ----------
$bridge = Get-BridgeInfo
if (-not $bridge.Implemented) {
  Add-Result -Name 'Wellfound bridge' -State 'skipped' -Port $bridge.Port -Detail 'not implemented yet (src/controllerBridge/server.js absent) - skipped by design'
} elseif (-not $bridge.Enabled) {
  Add-Result -Name 'Wellfound bridge' -State 'skipped' -Port $bridge.Port -Detail 'implemented but disabled in config.json (controllerBridge.enabled=false) - skipped'
} else {
  if ($wellfoundKey) { $env:CONTROLLER_BRIDGE_TOKEN = $wellfoundKey }
  $bridgeHeaders = @{}
  if ($wellfoundKey) { $bridgeHeaders['Authorization'] = "Bearer $wellfoundKey" }
  $r = Start-ManagedService -Key 'wellfound-bridge' -WorkDir $script:WellfoundDir `
    -Arguments @('src/index.js', 'controller-bridge') -Fragment 'src/index.js controller-bridge' -Port $bridge.Port `
    -HealthUrl "http://127.0.0.1:$($bridge.Port)/api/v1/status" -HealthHeaders $bridgeHeaders -HealthTimeoutSec 30
  $stateLabel = switch ($r.State) { 'started' { 'running' } 'already-running' { 'running' } 'external-running' { 'running (external)' } default { 'failed' } }
  Add-Result -Name 'Wellfound bridge' -State $stateLabel -Port $bridge.Port -Detail $r.Detail
}

# ---------- 6. WhatsApp Controller ----------
if ((Test-Path $ctlDist) -and $ctlEnvOk) {
  $r = Start-ManagedService -Key 'whatsapp-controller' -WorkDir $script:ControllerDir `
    -Arguments @('dist/index.js') -Fragment 'dist/index.js' -Port $script:ControllerPort `
    -HealthUrl "http://127.0.0.1:$script:ControllerPort/health" -HealthTimeoutSec 30
  $stateLabel = switch ($r.State) { 'started' { 'running' } 'already-running' { 'running' } 'external-running' { 'running (external)' } default { 'failed' } }
  Add-Result -Name 'WhatsApp Controller' -State $stateLabel -Port $script:ControllerPort -Detail $r.Detail
} else {
  $why = if (-not (Test-Path $ctlDist)) { 'dist/index.js missing and build failed' } else { 'controller .env invalid/missing (see validation)' }
  Add-Result -Name 'WhatsApp Controller' -State 'failed' -Port $script:ControllerPort -Detail $why
}

# ---------- 7. LangGraph (on-demand, informational) ----------
Add-Result -Name 'LangGraph (D:\apply)' -State 'on-demand' -Port '-' -Detail "invoked by Wellfound per job (python + main.py present=$(Test-Path $applyMain)); never started as a service"

Show-ServiceSummary -Rows $results

$expectedHealthy = @($results | Where-Object { $_.Name -in @('WAHA (Docker)', 'Wellfound dashboard', 'WhatsApp Controller') -or ($_.Name -eq 'Wellfound bridge' -and $_.State -ne 'skipped') })
$allOk = ($expectedHealthy | Where-Object { $_.State -notmatch '^running' }).Count -eq 0 -and $validationOk

if ($allOk -and -not $NoOpen) {
  $dash = $results | Where-Object { $_.Name -eq 'Wellfound dashboard' }
  if ($dash.State -match '^running') {
    Write-LauncherLog 'Opening Wellfound dashboard in browser...'
    Start-Process "http://127.0.0.1:$script:DashboardPort/"
  }
}
Write-LauncherLog ($(if ($allOk) { 'START complete: all expected services healthy.' } else { 'START complete with failures - see summary above (services above still running where marked).' }))
exit $(if ($allOk) { 0 } else { 1 })
