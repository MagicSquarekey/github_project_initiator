' Manager-side windowless launcher for AutoTestHub.
'
' Mirrors the orchestration of <root>\start.vbs (stop.bat cleanup -> backend
' -> frontend) but NEVER opens a browser and never shows a MsgBox -- both
' are wrong for headless starts from the manager dashboard.
'
' Usage (see data/registry.json):
'   wscript.exe scripts\start-autotesthub-hidden.vbs <projectRoot>
'
' ASCII-only on purpose: .vbs files are read using the system ANSI code
' page, so non-ASCII text breaks the parser.

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

If WScript.Arguments.Count < 1 Then WScript.Quit 1
root = WScript.Arguments(0)

backendDir = root & "\backend"
frontendDir = root & "\frontend"
pythonExe = root & "\.venv\Scripts\python.exe"

If Not fso.FileExists(pythonExe) Then WScript.Quit 1
If Not fso.FolderExists(backendDir) Then WScript.Quit 1
If Not fso.FolderExists(frontendDir) Then WScript.Quit 1

shell.CurrentDirectory = root

' 0 = hidden window; True = wait for the cleanup to finish
shell.Run "cmd /c """ & root & "\stop.bat""", 0, True

' Workspace PostgreSQL (127.0.0.1:5433) belongs to this project: without it the
' backend cannot serve telemetry/validation endpoints. start-pg.ps1 is
' idempotent (exits at once when 5433 already listens), so running it on every
' start is safe. Wait=True so the backend never boots before the DB is up.
shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & root & "\scripts\start-pg.ps1""", 0, True

' 0 = hidden window, False = do not wait (services keep running)
' ATH_MANAGED=1 marks the process as manager-owned. backend/main.py warns when
' it is absent, because a backend started from a ZCode/terminal session dies
' together with that session (2026-11-19 incident).
shell.Run "cmd /c set ATH_MANAGED=1&& cd /d """ & backendDir & """ && """ & pythonExe & """ main.py", 0, False
shell.Run "cmd /c cd /d """ & frontendDir & """ && npm run dev", 0, False
