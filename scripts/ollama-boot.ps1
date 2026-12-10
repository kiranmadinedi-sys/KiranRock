# Keeps Ollama serving from boot, without anyone signing in (2026-12-09).
#
# Why: Ollama's tray app only starts at sign-in. After the 2026-12-09 Windows Update
# reboot (03:35 CT) Ollama stayed down until 21:35 and ORACLE made zero decisions all
# trading day. This runs from the "Ollama Serve (boot)" scheduled task (see
# register-ollama-boot-task.ps1).
#
# - If something already answers on 127.0.0.1:11434 (e.g. the tray app after sign-in),
#   it does nothing and checks again in 60 s.
# - Otherwise it runs `ollama serve` with the same settings as the user environment, and
#   restarts it 15 s after it exits (crash, or the tray updater closing it).

$ErrorActionPreference = 'Continue'
$ollamaExe = 'C:\Users\kiran\AppData\Local\Programs\Ollama\ollama.exe'
$logDir    = 'C:\Users\kiran\AppData\Local\Ollama'
$log       = Join-Path $logDir 'boot-serve.log'
$taskLog   = Join-Path $logDir 'boot-task.log'

# Same values as the user's environment variables. Set explicitly because a task that runs
# without sign-in may not load them. Keep in sync if those change.
$env:OLLAMA_HOST           = '127.0.0.1:11434'   # never internet-exposed (2026-11-02)
$env:OLLAMA_CONTEXT_LENGTH = '16384'
$env:OLLAMA_KV_CACHE_TYPE  = 'q8_0'

function Write-TaskLog($msg) {
    "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg" | Out-File -FilePath $taskLog -Append -Encoding utf8
}

function Test-Ollama {
    try {
        Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/version' -TimeoutSec 5 | Out-Null
        return $true
    } catch { return $false }
}

Write-TaskLog "boot task started (user $env:USERNAME)"
$lastState = $null
while ($true) {
    if (Test-Ollama) {
        if ($lastState -ne 'external') { Write-TaskLog 'Ollama already answering - standing by'; $lastState = 'external' }
        Start-Sleep -Seconds 60
        continue
    }
    if (-not (Test-Path $ollamaExe)) {
        Write-TaskLog "ollama.exe not found at $ollamaExe - retrying in 5 min"
        Start-Sleep -Seconds 300
        continue
    }
    if (Test-Path $log) { Move-Item -Force $log "$log.prev" }
    Write-TaskLog 'starting ollama serve'
    $lastState = 'own'
    $p = Start-Process -FilePath $ollamaExe -ArgumentList 'serve' -NoNewWindow -PassThru `
        -RedirectStandardError $log -RedirectStandardOutput "$log.out"
    $p.WaitForExit()
    Write-TaskLog "ollama serve exited (code $($p.ExitCode)) - restarting in 15 s"
    Start-Sleep -Seconds 15
}
