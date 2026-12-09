' github_project_initiator - manager + float bar supervisor
'
' Keeps the dashboard and the desktop ball available:
'   1. polls http://127.0.0.1:8780/api/health every 8 seconds; if the manager
'      is down (crashed, killed by a cleanup script, OOM, ...), starts it again
'   2. every other tick, checks GpiFloat.exe; if the ball is gone, starts it
'
' IMPORTANT: the manager is started NON-blocking (Run ..., 0, False). An earlier
' version used Run(..., True) which blocked the loop while the manager ran, so
' the float-bar check never executed. 2026-12-09.
'
' Why a separate process: on Windows the manager is only started at logon
' (HKCU Run); nothing restarts it after it dies. Same for the float bar:
' launched from a shell it dies with the shell.
'
' Usage (registered by scripts/install-startup.ps1):
'   wscript.exe scripts/manager-supervisor.vbs
' ASCII-only on purpose: .vbs files are read using the system ANSI code page.

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
shell.CurrentDirectory = root
logFile = root & "\data\logs\supervisor.log"
floatExe = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\gpi-float\GpiFloat.exe"

Function NowStamp()
    Dim d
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

' True when a process with the given image name exists (default WMI namespace).
Function ProcessRunning(imageName)
    Dim wmi, list
    ProcessRunning = False
    On Error Resume Next
    Set wmi = GetObject("winmgmts:")
    Set list = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name='" & imageName & "'")
    If Err.Number = 0 Then
        If list.Count > 0 Then ProcessRunning = True
    End If
    On Error GoTo 0
End Function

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

tick = 0
Do
    ' 球（桌面入口）也一并看住：被误杀/崩溃后自动回来
    tick = tick + 1
    If tick Mod 2 = 0 Then
        If Not ProcessRunning("GpiFloat.exe") Then
            If fso.FileExists(floatExe) Then
                shell.Run """" & floatExe & """ --ball --root """ & root & """", 0, False
                Log "float bar is down; started"
            End If
        End If
    End If

    If ManagerUp() Then
        WScript.Sleep 8000
    Else
        Log "manager is down; starting"
        ' 非阻塞启动：否则这里会一直等管理器退出，球的检查永远轮不到
        shell.Run "cmd /c node src\index.js", 0, False
        WScript.Sleep 12000
        If ManagerUp() Then
            Log "manager is up"
        Else
            Log "manager still down after 12s; will retry"
        End If
    End If
Loop
