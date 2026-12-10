# One-time setup: run in an ADMINISTRATOR PowerShell.
#   powershell -ExecutionPolicy Bypass -File C:\MyProject\KiranRock\scripts\register-ollama-boot-task.ps1
#
# Registers "Ollama Serve (boot)": starts at boot as kiran without a sign-in (S4U, the same
# way as the "KiranRock Trading Platform" task) and runs ollama-boot.ps1, which keeps
# Ollama answering on 127.0.0.1:11434.

$ErrorActionPreference = 'Stop'
$script = 'C:\MyProject\KiranRock\scripts\ollama-boot.ps1'

$action    = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`""
$trigger   = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'kiran' -LogonType S4U -RunLevel Limited
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -StartWhenAvailable -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName 'Ollama Serve (boot)' -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Force | Out-Null

# Start it now too. Ollama is already running, so it just stands by.
Start-ScheduledTask -TaskName 'Ollama Serve (boot)'
Start-Sleep -Seconds 5
Get-ScheduledTask -TaskName 'Ollama Serve (boot)' | Select-Object TaskName, State
Get-Content 'C:\Users\kiran\AppData\Local\Ollama\boot-task.log' -Tail 3 -ErrorAction SilentlyContinue
