# Common helpers for the Wellfound Automation launcher (Windows PowerShell 5.1 compatible).
# Safety invariants:
#  - Never print secret VALUES (API keys, tokens, passwords). Presence/length/fingerprint only.
#  - Only stop processes recorded in this launcher's PID files AND re-verified by
#    PID + start time + command-line fragment. Foreign/orphan processes are reported, never killed.
#  - Never delete databases, sessions, backups, or user data.

$script:LauncherRoot   = Split-Path -Parent $PSScriptRoot
$script:LogsDir        = Join-Path $script:LauncherRoot 'logs'
$script:PidDir         = Join-Path $script:LogsDir 'pids'
$script:WellfoundDir   = 'D:\wellfound-auto-apply'
$script:ApplyDir       = 'D:\apply'
$script:ControllerDir  = 'D:\whatsapp-controller'
$script:DashboardPort  = 3141
$script:BridgePortDefault = 3143
$script:ControllerPort = 4310
$script:WahaPort       = 3000
$script:RunLogPath     = $null

function Initialize-LauncherLog {
  New-Item -ItemType Directory -Force -Path $script:LogsDir, $script:PidDir | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $script:RunLogPath = Join-Path $script:LogsDir "launcher-$stamp.log"
}

function Write-LauncherLog {
  param([string]$Message, [string]$Level = 'INFO')
  $line = "[{0}] [{1}] {2}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
  Write-Host $line
  if ($script:RunLogPath) { Add-Content -Path $script:RunLogPath -Value $line -Encoding utf8 }
}

function Test-LogLineSafe {
  param([string]$Line)
  # Defense-in-depth: never echo a line that looks like it carries a secret value.
  return ($Line -notmatch '(?i)(api[_-]?key|secret|token|password|passwd)\s*[:=]\s*\S+')
}

# ---------- .env inspection (values never printed) ----------
function Get-EnvFileValue {
  param([string]$Path, [string]$Key)
  if (-not (Test-Path $Path)) { return $null }
  foreach ($line in (Get-Content $Path)) {
    if ($line -match ('^' + [regex]::Escape($Key) + '\s*=\s*(.*)$')) {
      return $matches[1].Trim()
    }
  }
  return $null
}

function Get-EnvKeyState {
  param([string]$Path, [string]$Key)
  if (-not (Test-Path $Path)) { return 'no-file' }
  $v = Get-EnvFileValue -Path $Path -Key $Key
  if ($null -eq $v -or $v.Length -eq 0) { return 'missing' }
  if ($v.StartsWith('replace_me')) { return 'placeholder' }
  return 'ok'
}

# ---------- ports / processes ----------
function Get-PortListeners {
  param([int]$Port)
  $c = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
  if ($null -eq $c) { return @() }
  return @($c)
}

function Normalize-ForMatch {
  param([string]$Text)
  if ($null -eq $Text) { return '' }
  return (($Text -replace '\\', '/') -replace '\s+', ' ').Trim().ToLowerInvariant()
}

function Get-ProcessIdentity {
  param([int]$ProcessId)
  $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
  if ($null -eq $cim) { return $null }
  $start = $null
  try { $start = (Get-Process -Id $ProcessId -ErrorAction Stop).StartTime } catch { $start = $null }
  return @{ Pid = $ProcessId; Name = $cim.Name; CommandLine = $cim.CommandLine; StartTime = $start }
}

function Get-PortOwner {
  param([int]$Port)
  $listeners = Get-PortListeners -Port $Port
  if ($listeners.Count -eq 0) { return $null }
  $ownerPid = [int]$listeners[0].OwningProcess
  $ident = Get-ProcessIdentity -ProcessId $ownerPid
  if ($null -eq $ident) { return @{ Pid = $ownerPid; Name = '?'; CommandLine = '' } }
  return $ident
}

function Test-CommandLineMatches {
  param([string]$CommandLine, [string]$Fragment)
  return ((Normalize-ForMatch $CommandLine) -like ('*' + (Normalize-ForMatch $Fragment) + '*'))
}

# ---------- PID records (launcher-managed processes only) ----------
function Get-PidRecordPath {
  param([string]$Key)
  return (Join-Path $script:PidDir "$Key.pid.json")
}

function Save-PidRecord {
  param([string]$Key, [int]$ProcessId, [string]$Fragment, [int]$Port)
  $ident = Get-ProcessIdentity -ProcessId $ProcessId
  $rec = @{
    key       = $Key
    pid       = $ProcessId
    fragment  = $Fragment
    port      = $Port
    startTime = if ($ident -and $ident.StartTime) { $ident.StartTime.ToString('o') } else { $null }
    startedAt = (Get-Date).ToString('o')
  }
  $json = $rec | ConvertTo-Json
  $path = Get-PidRecordPath -Key $Key
  [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding $false))
}

function Get-PidRecord {
  param([string]$Key)
  $path = Get-PidRecordPath -Key $Key
  if (-not (Test-Path $path)) { return $null }
  try { return (Get-Content -Raw -Path $path | ConvertFrom-Json) } catch { return $null }
}

function Remove-PidRecord {
  param([string]$Key)
  $path = Get-PidRecordPath -Key $Key
  if (Test-Path $path) { Remove-Item $path -Force }
}

# Returns: 'current' (record matches live process), 'dead' (recorded pid gone),
#          'mismatch' (pid alive but identity differs - never touch it), 'none'
function Get-PidRecordState {
  param([string]$Key)
  $rec = Get-PidRecord -Key $Key
  if ($null -eq $rec) { return 'none' }
  $ident = Get-ProcessIdentity -ProcessId ([int]$rec.pid)
  if ($null -eq $ident) { return 'dead' }
  if (-not (Test-CommandLineMatches -CommandLine $ident.CommandLine -Fragment ([string]$rec.fragment))) { return 'mismatch' }
  if ($rec.startTime -and $ident.StartTime) {
    $expected = [datetime]::Parse([string]$rec.startTime)
    if ([math]::Abs(($ident.StartTime - $expected).TotalSeconds) -gt 5) { return 'mismatch' }
  }
  return 'current'
}

# ---------- health ----------
function Invoke-HealthProbe {
  param([string]$Url, [hashtable]$Headers = @{}, [int]$TimeoutSec = 3)
  try {
    $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec -Headers $Headers -ErrorAction Stop
    return @{ Ok = $true; StatusCode = [int]$r.StatusCode }
  } catch {
    $sc = $null
    try {
      if ($_.Exception.Response -and $_.Exception.Response.StatusCode) { $sc = [int]$_.Exception.Response.StatusCode }
    } catch { }
    return @{ Ok = $false; StatusCode = $sc }
  }
}

function Wait-Health {
  param([string]$Url, [hashtable]$Headers = @{}, [int]$TimeoutSec = 30)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    $p = Invoke-HealthProbe -Url $Url -Headers $Headers -TimeoutSec 3
    if ($p.Ok) { return $p }
    Start-Sleep -Seconds 2
  }
  return (Invoke-HealthProbe -Url $Url -Headers $Headers -TimeoutSec 3)
}

# ---------- managed node services ----------
function Start-ManagedService {
  param(
    [string]$Key,
    [string]$WorkDir,
    [string[]]$Arguments,
    [string]$Fragment,
    [int]$Port,
    [string]$HealthUrl,
    [hashtable]$HealthHeaders = @{},
    [int]$HealthTimeoutSec = 30
  )
  $state = Get-PidRecordState -Key $Key
  if ($state -eq 'current') {
    $rec = Get-PidRecord -Key $Key
    Write-LauncherLog "$Key already running under launcher (pid $($rec.pid)); skipping duplicate start."
    return @{ State = 'already-running'; Pid = [int]$rec.pid; Detail = "already running (launcher pid $($rec.pid))" }
  }
  if ($state -eq 'dead') {
    Write-LauncherLog "$Key pid record stale (process exited); clearing and restarting." 'WARN'
    Remove-PidRecord -Key $Key
  }
  if ($state -eq 'mismatch') {
    Write-LauncherLog "$Key pid record does not match the live process; refusing to start or stop anything." 'WARN'
    return @{ State = 'conflict'; Pid = $null; Detail = 'stale/mismatched PID record - inspect logs\pids manually' }
  }

  $owner = Get-PortOwner -Port $Port
  if ($null -ne $owner) {
    if (Test-CommandLineMatches -CommandLine $owner.CommandLine -Fragment $Fragment) {
      $h = Invoke-HealthProbe -Url $HealthUrl -Headers $HealthHeaders -TimeoutSec 3
      if ($h.Ok) {
        Write-LauncherLog "$Key port $Port already served by an externally started matching process (pid $($owner.Pid)); leaving it as-is (not launcher-managed)."
        return @{ State = 'external-running'; Pid = [int]$owner.Pid; Detail = "running externally (pid $($owner.Pid)), not launcher-managed" }
      }
      return @{ State = 'conflict'; Pid = [int]$owner.Pid; Detail = "matching process on port $Port but health check failing (pid $($owner.Pid))" }
    }
    Write-LauncherLog "$Key cannot start: port $Port is occupied by pid $($owner.Pid) ($($owner.Name)). Not touching that process." 'ERROR'
    return @{ State = 'conflict'; Pid = [int]$owner.Pid; Detail = "port $Port occupied by pid $($owner.Pid) ($($owner.Name))" }
  }

  $outLog = Join-Path $script:LogsDir "$Key.out.log"
  $errLog = Join-Path $script:LogsDir "$Key.err.log"
  Write-LauncherLog "Starting $Key in $WorkDir ..."
  $proc = Start-Process -FilePath 'node.exe' -ArgumentList $Arguments -WorkingDirectory $WorkDir `
    -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
  Start-Sleep -Seconds 1
  if ($proc.HasExited) {
    $tail = ''
    if (Test-Path $errLog) {
      $lines = Get-Content $errLog -Tail 5 -ErrorAction SilentlyContinue | Where-Object { Test-LogLineSafe $_ }
      $tail = ($lines -join ' | ')
      if ($tail.Length -gt 300) { $tail = $tail.Substring(0, 300) }
    }
    Write-LauncherLog "$Key exited immediately (code $($proc.ExitCode)). See $errLog" 'ERROR'
    return @{ State = 'failed'; Pid = $null; Detail = "exited immediately; last error: $tail" }
  }
  Save-PidRecord -Key $Key -ProcessId $proc.Id -Fragment $Fragment -Port $Port
  $health = Wait-Health -Url $HealthUrl -Headers $HealthHeaders -TimeoutSec $HealthTimeoutSec
  if ($health.Ok) {
    Write-LauncherLog "$Key healthy on port $Port (pid $($proc.Id))."
    return @{ State = 'started'; Pid = $proc.Id; Detail = "started by launcher (pid $($proc.Id))" }
  }
  Write-LauncherLog "$Key started (pid $($proc.Id)) but health check failed after ${HealthTimeoutSec}s. See $errLog" 'ERROR'
  return @{ State = 'failed'; Pid = $proc.Id; Detail = "process started (pid $($proc.Id)) but health check failed; see logs\$Key.err.log" }
}

function Stop-ManagedService {
  param([string]$Key, [string]$Fragment, [int]$Port)
  $recState = Get-PidRecordState -Key $Key
  if ($recState -eq 'none') {
    $owner = Get-PortOwner -Port $Port
    if ($null -ne $owner -and (Test-CommandLineMatches -CommandLine $owner.CommandLine -Fragment $Fragment)) {
      Write-LauncherLog "$Key is running externally (pid $($owner.Pid)) and was NOT started by this launcher; leaving it running." 'WARN'
      return @{ State = 'external-running'; Detail = "external pid $($owner.Pid) left running (not launcher-managed)" }
    }
    if ($null -ne $owner) {
      Write-LauncherLog "$Key port $Port is occupied by an unrelated process (pid $($owner.Pid)); not touching it." 'WARN'
      return @{ State = 'occupied-external'; Detail = "port occupied by pid $($owner.Pid); untouched" }
    }
    return @{ State = 'not-running'; Detail = 'not running' }
  }
  if ($recState -eq 'dead') {
    Remove-PidRecord -Key $Key
    Write-LauncherLog "$Key was already stopped (stale pid record cleared)."
    return @{ State = 'not-running'; Detail = 'was already stopped' }
  }
  if ($recState -eq 'mismatch') {
    Write-LauncherLog "$Key pid record mismatch - refusing to stop pid $($rec.pid) (identity unverified)." 'ERROR'
    return @{ State = 'mismatch-refused'; Detail = 'pid identity mismatch; refused (inspect logs\pids)' }
  }

  $rec = Get-PidRecord -Key $Key
  $pidToStop = [int]$rec.pid
  Write-LauncherLog "Stopping $Key (launcher pid $pidToStop, graceful first) ..."
  try { [void](Get-Process -Id $pidToStop -ErrorAction Stop).CloseMainWindow() } catch { }
  $deadline = (Get-Date).AddSeconds(4)
  while ((Get-Date) -lt $deadline) {
    if ($null -eq (Get-Process -Id $pidToStop -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
  }
  if ($null -ne (Get-Process -Id $pidToStop -ErrorAction SilentlyContinue)) {
    & taskkill.exe /PID $pidToStop 2>&1 | Out-Null
    Start-Sleep -Seconds 2
  }
  if ($null -ne (Get-Process -Id $pidToStop -ErrorAction SilentlyContinue)) {
    & taskkill.exe /F /PID $pidToStop 2>&1 | Out-Null
    Start-Sleep -Seconds 2
  }
  if ($null -eq (Get-Process -Id $pidToStop -ErrorAction SilentlyContinue)) {
    Remove-PidRecord -Key $Key
    Write-LauncherLog "$Key stopped."
    return @{ State = 'stopped'; Detail = "stopped (was pid $pidToStop)" }
  }
  Write-LauncherLog "$Key pid $pidToStop did not exit; see logs\$Key.err.log" 'ERROR'
  return @{ State = 'failed'; Detail = "pid $pidToStop did not exit" }
}

# ---------- bridge discovery (implemented+enabled only; never assumed) ----------
function Get-BridgeInfo {
  $serverPath = Join-Path $script:WellfoundDir 'src\controllerBridge\server.js'
  $implemented = Test-Path $serverPath
  $enabled = $false
  $port = $script:BridgePortDefault
  $cfgPath = Join-Path $script:WellfoundDir 'config.json'
  if (Test-Path $cfgPath) {
    try {
      $cfg = Get-Content -Raw $cfgPath | ConvertFrom-Json
      if ($cfg.controllerBridge) {
        $enabled = ($cfg.controllerBridge.enabled -eq $true)
        if ($cfg.controllerBridge.port) { $port = [int]$cfg.controllerBridge.port }
      }
    } catch { }
  }
  return @{ Implemented = $implemented; Enabled = $enabled; Port = $port }
}

function Show-ServiceSummary {
  param([array]$Rows)
  Write-Host ''
  Write-Host '=== Wellfound Automation - service summary ==='
  foreach ($r in $Rows) {
    Write-Host ('{0,-22} {1,-18} port {2,-6} {3}' -f $r.Name, $r.State, $r.Port, $r.Detail)
  }
  Write-Host "Logs: $script:LogsDir   (run log: $script:RunLogPath)"
}
