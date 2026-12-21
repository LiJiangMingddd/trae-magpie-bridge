param(
  [switch]$BridgeOnly,
  [string]$IdeaExe
)

$ErrorActionPreference = 'Stop'
$bridgeDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$bridgeScript = Join-Path $bridgeDir 'agent-bridge.mjs'
if (-not $IdeaExe) {
  $candidates = @()
  if ($env:IDEA_HOME) { $candidates += (Join-Path $env:IDEA_HOME 'bin\idea64.exe') }
  foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
    if (-not $base) { continue }
    foreach ($sub in @('JetBrains', 'Programs\JetBrains')) {
      $dir = Join-Path $base $sub
      if (Test-Path $dir) {
        $candidates += Get-ChildItem -Path $dir -Directory -Filter 'IntelliJ IDEA*' -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'bin\idea64.exe' }
      }
    }
  }
  foreach ($rp in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
    $candidates += Get-ItemProperty $rp -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'IntelliJ IDEA' } | ForEach-Object {
      if ($_.InstallLocation) { Join-Path $_.InstallLocation 'bin\idea64.exe' }
      elseif ($_.DisplayIcon) { $_.DisplayIcon -replace ',\d+$', '' }
    }
  }
  $IdeaExe = $candidates | Where-Object { $_ -and (Test-Path $_) } | Sort-Object -Descending | Select-Object -First 1
}
if (-not $BridgeOnly -and -not $IdeaExe) {
  throw "IntelliJ IDEA not found. Pass -IdeaExe <path to idea64.exe> or set IDEA_HOME."
}
$binaryRoot = Join-Path $env:USERPROFILE '.marscode\ai-chat\binary'
$pluginRoot = (Get-ChildItem $binaryRoot -Directory | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1).FullName
if (-not $pluginRoot) { throw "No plugin runtime directory found under $binaryRoot" }
$port = 8787

$listening = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
if (-not $listening) {
  Start-Process -FilePath 'node' -ArgumentList "`"$bridgeScript`"" -WorkingDirectory $bridgeDir -WindowStyle Hidden
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 300
    if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { break }
  }
  Write-Host "agent-bridge started on 127.0.0.1:$port"
} else {
  Write-Host "agent-bridge already listening on 127.0.0.1:$port"
}

if ($BridgeOnly) { return }

$env:ICUBE_APP_ROOT = $pluginRoot
if (-not (Get-Process -Name idea64 -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath $ideaExe
  Write-Host "IntelliJ IDEA started with ICUBE_APP_ROOT=$pluginRoot"
} else {
  Write-Host "IntelliJ IDEA already running (ICUBE_APP_ROOT only applies to newly started IDEA)"
}
