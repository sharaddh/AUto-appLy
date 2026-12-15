<#
.SYNOPSIS
  Status for every service: running / stopped / failed / external / conflict,
  with health-check results, ports, PIDs, log locations, and orphan detection.
  Orphan = a matching process listening on a service port that this launcher did
  not start (no current PID record). Orphans are reported, never killed here.
  Exit 1 if any expected service is not healthy (bridge counts only when implemented+enabled).
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-LauncherLog

Write-LauncherLog '=== STATUS: Wellfound Automation launcher ==='
$failures = 0

function Show-ServiceRow {
  param([string]$Name, [string]$State, [string]$Port, [string]$Health, [string]$PidInfo, [string]$LogInfo)
  $color = switch ($State) {
    'RUNNING' { 'Green' } 'RUNNING (external)' { 'DarkGreen' }
    'STOPPED' { 'DarkGray' } 'FAILED' { 'Red' } 'CONFLICT/ORPHAN' { 'Yellow' }
    'SKIPPED' { 'DarkGray' } 'ON-DEMAND' { 'Cyan' } default { 'White' }
  }
  Write-Host ('{0,-22} {1,-18} port {2,-6} health: {3}' -f $Name, $State, $Port, $Health) -ForegroundColor $color
  if ($PidInfo) { Write-Host ("{0,-22} {1}" -f '', $PidInfo) -ForegroundColor DarkGray }
  if ($LogInfo) { Write-Host ("{0,-22} {1}" -f '', $LogInfo) -ForegroundColor DarkGray }
}

function Get-NodeServiceStatus {
  param([string]$Name, [string]$Key, [string]$Fragment, [int]$Port, [string]$HealthUrl, [hashtable]$HealthHeaders = @{}, [string]$LogName)
  $recState = Get-PidRecordState -Key $Key
  $owner = Get-PortOwner -Port $Port
  $health = Invoke-HealthProbe -Url $HealthUrl -Headers $HealthHeaders -TimeoutSec 3
  $healthText = if ($health.Ok) { "OK (HTTP $($health.StatusCode))" } elseif ($health.StatusCode) { "HTTP $($health.StatusCode)" } else { 'no response' }
  $logInfo = "logs\$LogName.out.log / .err.log"

  if ($recState -eq 'current') {
    $rec = Get-PidRecord -Key $Key
    if ($health.Ok) { Show-ServiceRow -Name $Name -State 'RUNNING' -Port $Port -Health $healthText -PidInfo "launcher pid $($rec.pid)" -LogInfo $logInfo; return $true }
    Show-ServiceRow -Name $Name -State 'FAILED' -Port $Port -Health "$healthText (process up, health failing)" -PidInfo "launcher pid $($rec.pid)" -LogInfo $logInfo
    return $false
  }
  if ($recState -eq 'dead') {
    Show-ServiceRow -Name $Name -State 'FAILED' -Port $Port -Health $healthText -PidInfo 'launcher pid record exists but process exited (recover: start-all.ps1)' -LogInfo $logInfo
    return $false
  }
  if ($recState -eq 'mismatch') {
    Show-ServiceRow -Name $Name -State 'CONFLICT/ORPHAN' -Port $Port -Health $healthText -PidInfo 'PID record identity mismatch (inspect logs\pids; nothing will be killed)' -LogInfo $logInfo
    return $false
  }
  # No launcher record: external process? conflict? stopped?
  if ($null -ne $owner) {
    if (Test-CommandLineMatches -CommandLine $owner.CommandLine -Fragment $Fragment) {
      if ($health.Ok) {
        Show-ServiceRow -Name $Name -State 'RUNNING (external)' -Port $Port -Health $healthText -PidInfo "pid $($owner.Pid) - started outside launcher (not managed; stop it manually if you want launcher control)" -LogInfo $logInfo
        return $true
      }
      Show-ServiceRow -Name $Name -State 'CONFLICT/ORPHAN' -Port $Port -Health $healthText -PidInfo "pid $($owner.Pid) matches service but health failing" -LogInfo $logInfo
      return $false
    }
    Show-ServiceRow -Name $Name -State 'CONFLICT/ORPHAN' -Port $Port -Health $healthText -PidInfo "port taken by pid $($owner.Pid) ($($owner.Name)) - unrelated/orphaned listener" -LogInfo $logInfo
    return $false
  }
  Show-ServiceRow -Name $Name -State 'STOPPED' -Port $Port -Health $healthText -PidInfo 'no process, no launcher record' -LogInfo $logInfo
  return $false
}

# --- WAHA (Docker) ---
$wahaHealthy = $false
$dockerAvail = $false
try { $null = & docker info --format '{{.ServerVersion}}' 2>&1; $dockerAvail = ($LASTEXITCODE -eq 0) } catch { }
if (-not $dockerAvail) {
  Show-ServiceRow -Name 'WAHA (Docker)' -State 'FAILED' -Port $script:WahaPort -Health 'docker unavailable' -PidInfo 'start Docker Desktop' -LogInfo 'docker compose -f D:\whatsapp-controller\docker-compose.yml logs waha'
  $failures++
} else {
  $ping = Invoke-HealthProbe -Url "http://127.0.0.1:$script:WahaPort/ping" -TimeoutSec 3
  $ctlEnvPath = Join-Path $script:ControllerDir '.env'
  $apiKey = Get-EnvFileValue -Path $ctlEnvPath -Key 'WAHA_API_KEY'
  $sessName = Get-EnvFileValue -Path $ctlEnvPath -Key 'WAHA_SESSION_NAME'
  if (-not $sessName) { $sessName = 'default' }
  $headers = @{}; if ($apiKey) { $headers['X-Api-Key'] = $apiKey }
  $sessHttp = if ($ping.Ok) { Invoke-HealthProbe -Url "http://127.0.0.1:$script:WahaPort/api/sessions/$sessName" -Headers $headers -TimeoutSec 3 } else { @{ Ok = $false; StatusCode = $null } }
  $sessText = 'unreachable'
  if ($sessHttp.Ok) {
    $sessText = "session '$sessName' reachable"
    try {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:$script:WahaPort/api/sessions/$sessName" -UseBasicParsing -TimeoutSec 3 -Headers $headers -ErrorAction Stop
      $sj = $r.Content | ConvertFrom-Json
      if ($sj.status) { $sessText = "session '$sessName' = $($sj.status)" }
    } catch { }
    $wahaHealthy = $true
  } elseif ($sessHttp.StatusCode -eq 401 -or $sessHttp.StatusCode -eq 403) {
    $sessText = 'API key rejected (401) - run waha-diagnose / recreate WAHA'
  } elseif ($sessHttp.StatusCode -eq 404) {
    $sessText = "session '$sessName' not found - run: npm run waha:setup"
  }
  $state = if ($wahaHealthy) { 'RUNNING' } else { 'FAILED' }
  Show-ServiceRow -Name 'WAHA (Docker)' -State $state -Port $script:WahaPort -Health "$(if ($ping.Ok) { 'ping OK' } else { 'ping failed' }); $sessText" -PidInfo 'managed by Docker Compose (whatsapp-controller-waha)' -LogInfo 'docker compose -f D:\whatsapp-controller\docker-compose.yml logs waha'
  if (-not $wahaHealthy) { $failures++ }
}

# --- Node services ---
if (-not (Get-NodeServiceStatus -Name 'Wellfound dashboard' -Key 'wellfound-dashboard' -Fragment 'src/index.js dashboard' -Port $script:DashboardPort -HealthUrl "http://127.0.0.1:$script:DashboardPort/api/stats" -LogName 'wellfound-dashboard')) { $failures++ }

$bridge = Get-BridgeInfo
if (-not $bridge.Implemented) {
  Show-ServiceRow -Name 'Wellfound bridge' -State 'SKIPPED' -Port $bridge.Port -Health 'not probed' -PidInfo 'not implemented yet (src/controllerBridge/server.js absent)' -LogInfo '-'
} elseif (-not $bridge.Enabled) {
  Show-ServiceRow -Name 'Wellfound bridge' -State 'SKIPPED' -Port $bridge.Port -Health 'not probed' -PidInfo 'implemented but disabled in config.json' -LogInfo '-'
} else {
  $ctlEnvPath2 = Join-Path $script:ControllerDir '.env'
  $tok = Get-EnvFileValue -Path $ctlEnvPath2 -Key 'WELLFOUND_API_KEY'
  $bh = @{}; if ($tok) { $bh['Authorization'] = "Bearer $tok" }
  if (-not (Get-NodeServiceStatus -Name 'Wellfound bridge' -Key 'wellfound-bridge' -Fragment 'src/index.js controller-bridge' -Port $bridge.Port -HealthUrl "http://127.0.0.1:$($bridge.Port)/api/v1/status" -HealthHeaders $bh -LogName 'wellfound-bridge')) { $failures++ }
}

if (-not (Get-NodeServiceStatus -Name 'WhatsApp Controller' -Key 'whatsapp-controller' -Fragment 'dist/index.js' -Port $script:ControllerPort -HealthUrl "http://127.0.0.1:$script:ControllerPort/health" -LogName 'whatsapp-controller')) { $failures++ }

# --- LangGraph (on-demand) ---
$pyOk = $false
try { $v = (& python --version 2>&1 | Select-Object -First 1).ToString(); $pyOk = ($v -match 'Python 3\.(1[1-9]|[2-9]\d)') } catch { }
$mainOk = Test-Path (Join-Path $script:ApplyDir 'main.py')
Show-ServiceRow -Name 'LangGraph (D:\apply)' -State 'ON-DEMAND' -Port '-' -Health "python ready=$pyOk; main.py present=$mainOk" -PidInfo 'invoked by Wellfound per job; never a persistent service' -LogInfo 'Wellfound logs (generate-resume) + data\artifacts in Wellfound project'

Write-Host ''
Write-LauncherLog ($(if ($failures -eq 0) { 'STATUS: all expected services healthy.' } else { "STATUS: $failures expected service(s) not healthy (see above). Recovery: scripts\start-all.ps1" }))
exit $(if ($failures -eq 0) { 0 } else { 1 })
