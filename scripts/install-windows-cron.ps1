$ErrorActionPreference = 'Stop'

$TaskName = 'FitrahShield-CoAdmin-Sync'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$RunnerScript = Join-Path $PSScriptRoot 'run-co-admin-cron.ps1'

if (-not (Test-Path $RunnerScript)) {
  throw "Runner script not found: $RunnerScript"
}

$Times = @('06:00', '12:00', '18:00', '23:00')
$Triggers = @()
foreach ($t in $Times) {
  $Triggers += New-ScheduledTaskTrigger -Daily -At $t
}

$Action = New-ScheduledTaskAction `
  -Execute 'powershell.exe' `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$RunnerScript`"" `
  -WorkingDirectory $ProjectRoot

$Settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 45)

$Principal = New-ScheduledTaskPrincipal `
  -UserId "$env:USERDOMAIN\$env:USERNAME" `
  -LogonType Interactive `
  -RunLevel Limited

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger $Triggers `
  -Settings $Settings `
  -Principal $Principal `
  -Description 'Fitrah Shield smart Co-Admin R2 + D1 + Pages sync (06:00, 12:00, 18:00, 23:00 ICT + StartWhenAvailable, staggered 30m ahead of Cloud Discord sync at :30)' `
  -Force | Out-Null

$Task = Get-ScheduledTask -TaskName $TaskName
$Info = Get-ScheduledTaskInfo -TaskName $TaskName

Write-Output "Registered Task: $($Task.TaskName) (State: $($Task.State))"
Write-Output "StartWhenAvailable: $($Task.Settings.StartWhenAvailable)"
Write-Output "NextRunTime: $($Info.NextRunTime)"
Write-Output "Triggers:"
$Task.Triggers | ForEach-Object { Write-Output "  - StartBoundary: $($_.StartBoundary)" }
