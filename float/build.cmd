@echo off
rem Build the floating bar (Windows built-in .NET Framework + csc, offline).
rem Usage: float\build.cmd   or   npm run float:build
setlocal

set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo [ERROR] csc.exe not found; .NET Framework 4.x is required
  exit /b 1
)

set "OUT=%~dp0bin"
if not exist "%OUT%" mkdir "%OUT%"

"%CSC%" /nologo /codepage:65001 /target:winexe /optimize+ /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll /r:System.Web.Extensions.dll /out:"%OUT%\GpiFloat.exe" "%~dp0GpiFloat.cs"
if errorlevel 1 (
  echo [ERROR] build failed
  exit /b 1
)

echo [OK] %OUT%\GpiFloat.exe
