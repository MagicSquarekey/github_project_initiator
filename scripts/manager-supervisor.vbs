' github_project_initiator - manager supervisor
'
' Keeps the dashboard available: polls http://127.0.0.1:8780/api/health every
' 8 seconds; if the manager is down (crashed, killed by a cleanup script,
' OOM, ...), starts it again with the same hidden launcher.
'
' Why a separate process: on Windows the manager is only started at logon
' (HKCU Run); nothing restarts it after it dies. 2026-12-09 the dashboard
' disappeared because node.exe was terminated externally - no crash log.
'
' Usage (registered by scripts/install-startup.ps1):
'   wscript.exe scripts\manager-supervisor.vbs
' ASCII-only on purpose: .vbs files are read using the system ANSI code page.

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
shell.CurrentDirectory = root
logFile = root & "\data\logs\supervisor.log"

Function NowStamp()
    Dim d, p2
    d = Now
    NowStamp = Year(d) & "-" & Right("0" & Month(d), 2) & "-" & Right("0" & Day(d), 2) & " " _
        & Right("0" & Hour(d), 2) & ":" & Right("0" & Minute(d), 2) & ":" & Right("0" & Second(d), 2)
End Function

Sub Log(line)
    On Error Resume Next
    Dim f
    Set f = fso.OpenTextFile(logFile, 8, True)
    f.WriteLine "[" & NowStamp() & "] " & line
    f.Close
    On Error GoTo 0
End Sub

' True when /api/health answers 200.
Function ManagerUp()
    Dim http
    ManagerUp = False
    On Error Resume Next
    Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
    http.SetTimeouts 800, 800, 800, 800
    http.Open "GET", "http://127.0.0.1:8780/api/health", False
    http.Send
    If Err.Number = 0 Then
        If http.Status = 200 Then ManagerUp = True
    End If
    On Error GoTo 0
End Function

Log "supervisor start; root=" & root

Do
    If ManagerUp() Then
        WScript.Sleep 8000
    Else
        Log "manager is down; starting"
        shell.Run "cmd /c node src\index.js", 0, True
        Log "manager process exited; will re-check"
        WScript.Sleep 3000
    End If
Loop
