$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

$NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $NodeExe) {
  $FallbackNode = 'C:\Program Files\nodejs\node.exe'
  if (Test-Path $FallbackNode) {
    $NodeExe = $FallbackNode
  } else {
    throw 'Node.js executable not found in PATH or C:\Program Files\nodejs\node.exe'
  }
}

& $NodeExe 'scripts/co-admin-cron-sync.mjs' @args
exit $LASTEXITCODE
