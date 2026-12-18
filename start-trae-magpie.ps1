param(
  [switch]$BridgeOnly
)

$ErrorActionPreference = 'Stop'
$bridgeDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$bridgeScript = Join-Path $bridgeDir 'agent-bridge.mjs'
$ideaExe = 'D:\IntelliJ IDEA 2025.3.5\bin\idea64.exe'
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
