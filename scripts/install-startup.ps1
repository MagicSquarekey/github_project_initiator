# Autostart + supervisor (optional)
#
# Starts the manager supervisor when the current user logs on, via the HKCU
# Run key. Deliberately NOT a Scheduled Task: creating a logon task requires
# administrator rights, while an HKCU Run entry does not.
#
# The supervisor (manager-supervisor.vbs) starts the manager hidden and polls
# /api/health every 8s; if the manager process dies (crash, killed by a
# cleanup script, OOM), it starts it again automatically.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-startup.ps1
# Uninstall:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-startup.ps1 -Uninstall
#
# ASCII-only on purpose: Windows PowerShell 5.1 reads .ps1 files without a
# BOM using the ANSI code page, so non-ASCII text breaks the parser.

param(
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$Supervisor = Join-Path $PSScriptRoot "manager-supervisor.vbs"
$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$ValueName = "github_project_initiator"

if ($Uninstall) {
    Remove-ItemProperty -Path $RunKey -Name $ValueName -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" |
        Where-Object { $_.CommandLine -like '*manager-supervisor.vbs*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Host "[OK] Autostart and supervisor removed ($ValueName)" -ForegroundColor Green
    exit 0
}

if (-not (Test-Path $Supervisor)) {
    Write-Host "[ERROR] Missing $Supervisor" -ForegroundColor Red
    exit 1
}

$Command = "wscript.exe `"$Supervisor`""
Set-ItemProperty -Path $RunKey -Name $ValueName -Value $Command

# Start the supervisor now too (skip if one is already running)
$already = Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" |
    Where-Object { $_.CommandLine -like '*manager-supervisor.vbs*' }
if (-not $already) {
    Start-Process -FilePath "wscript.exe" -ArgumentList "`"$Supervisor`""
    Write-Host "[OK] Supervisor started" -ForegroundColor Green
} else {
    Write-Host "[OK] Supervisor already running (pid $($already[0].ProcessId))" -ForegroundColor Green
}

Write-Host "[OK] Autostart registered (supervisor + hidden manager at logon)" -ForegroundColor Green
Write-Host "     Registry : $RunKey"
Write-Host "     Value    : $ValueName = $Command"
Write-Host "     Manager  : $Root (node src/index.js)"
Write-Host ""
Write-Host "     Uninstall: powershell -File scripts\install-startup.ps1 -Uninstall"
