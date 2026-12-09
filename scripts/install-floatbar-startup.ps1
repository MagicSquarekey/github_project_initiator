# 悬浮球开机自启（可选）
#
# 把编译好的 GpiFloat.exe 复制到 %LOCALAPPDATA%\gpi-float\ 并写入 HKCU Run 键，
# 登录时后台启动，默认以"球"形态出现（--ball），Ctrl+Alt+M 随叫随到。
# 同时把仓库路径以 --root 传入，副本在仓库外也能"启动管理器"。
# 不需要管理员权限。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-floatbar-startup.ps1
# 卸载：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-floatbar-startup.ps1 -Uninstall
#
# ASCII-only on purpose: Windows PowerShell 5.1 reads .ps1 files without a
# BOM using the ANSI code page, so non-ASCII text breaks the parser.

param(
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$Source = Join-Path $Root "float\bin\GpiFloat.exe"
$InstallDir = Join-Path $env:LOCALAPPDATA "gpi-float"
$Target = Join-Path $InstallDir "GpiFloat.exe"
$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$ValueName = "gpi_float_bar"

if ($Uninstall) {
    Remove-ItemProperty -Path $RunKey -Name $ValueName -ErrorAction SilentlyContinue
    Write-Host "[OK] Autostart removed ($ValueName)" -ForegroundColor Green
    Write-Host "     Installed copy kept at $Target (delete it manually if you want)"
    exit 0
}

if (-not (Test-Path $Source)) {
    Write-Host "[ERROR] Missing $Source" -ForegroundColor Red
    Write-Host "        Build it first: float\build.cmd"
    exit 1
}

if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir | Out-Null
}
Copy-Item -Path $Source -Destination $Target -Force

$Command = "`"$Target`" --ball --root `"$Root`""
Set-ItemProperty -Path $RunKey -Name $ValueName -Value $Command

Write-Host "[OK] Autostart registered (starts as a ball at logon)" -ForegroundColor Green
Write-Host "     Registry : $RunKey"
Write-Host "     Value    : $ValueName = $Command"
Write-Host "     Hotkey   : Ctrl+Alt+M"
Write-Host ""
Write-Host "     Uninstall: powershell -File scripts\install-floatbar-startup.ps1 -Uninstall"
