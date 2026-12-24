Option Explicit

Dim fso, shell, dir, exe, managed, port, env, logs, command, delays, retries, started, code
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
Set env = shell.Environment("PROCESS")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
port = 19421
managed = (WScript.Arguments.Count = 2)
If managed Then
    If WScript.Arguments(0) <> "--task" Then WScript.Quit 2
    port = CLng(WScript.Arguments(1))
    If port < 1 Or port > 65535 Then WScript.Quit 2
    env("WISP_BRIDGE_MANAGED") = "1"
Else
    If WScript.Arguments.Count <> 0 Then WScript.Quit 2
    If IsNumeric(env("WISP_BRIDGE_PORT")) Then port = CLng(env("WISP_BRIDGE_PORT"))
    If port < 1 Or port > 65535 Then WScript.Quit 2
    ' Double-clicking an installed copy should resume its task, not race it.
    If ResumeInstalledTask() Then WScript.Quit 0
End If

exe = dir & "\wisp_bridge.exe"
If Not fso.FileExists(exe) Then exe = dir & "\target\release\wisp_bridge.exe"
If Not fso.FileExists(exe) Then exe = dir & "\target\debug\wisp_bridge.exe"
logs = dir & "\logs"
If fso.FileExists(exe) Then logs = fso.GetParentFolderName(exe) & "\logs"
If Len(Trim(env("WISP_STUDY_HOME"))) > 0 Then logs = env("WISP_STUDY_HOME") & "\logs"
If Not fso.FileExists(exe) Then
    RecordEvent "executable_missing", 2, 0
    If Not managed Then MsgBox "wisp_bridge.exe not found. Please build it first.", 16, "Wisp Study Bridge"
    WScript.Quit 2
End If

' Keep the task attached to its child. A nonzero child exit does not always
' trigger Task Scheduler's RestartOnFailure. Never replay an HTTP request.
command = """" & exe & """ --quiet --port " & port
delays = Array(2, 5, 15)
retries = 0
Do
    started = Now
    code = RunReceiver()
    If DateDiff("s", started, Now) >= 120 Then retries = 0
    If Not managed Or code = 0 Or retries > UBound(delays) Then
        RecordEvent "process_exit", code, 0
        WScript.Quit code
    End If
    RecordEvent "process_exit", code, delays(retries)
    WScript.Sleep delays(retries) * 1000
    retries = retries + 1
Loop

Function RunReceiver()
    On Error Resume Next
    RunReceiver = shell.Run(command, 0, True)
    If Err.Number <> 0 Then RunReceiver = Err.Number
End Function

Function ResumeInstalledTask()
    On Error Resume Next
    Dim service, task, action, taskName
    ResumeInstalledTask = False
    taskName = "WispStudyBridge-" & CreateObject("WScript.Network").UserName & "-" & port
    Set service = CreateObject("Schedule.Service")
    service.Connect
    Set task = service.GetFolder("\").GetTask(taskName)
    If Err.Number <> 0 Then Exit Function
    Set action = task.Definition.Actions.Item(1)
    If LCase(action.WorkingDirectory) <> LCase(dir) Then Exit Function
    If LCase(action.Path) <> LCase(shell.ExpandEnvironmentStrings("%SystemRoot%\System32\wscript.exe")) Then Exit Function
    If LCase(action.Arguments) <> LCase("//B //NoLogo """ & WScript.ScriptFullName & """ --task " & port) Then Exit Function
    If Err.Number <> 0 Then Exit Function
    If Not task.Enabled Then task.Enabled = True
    task.Run Null
    ResumeInstalledTask = (Err.Number = 0)
End Function

Function Two(n)
    Two = Right("0" & n, 2)
End Function

Sub RecordEvent(kind, result, delay)
    ' ASCII-only JSON is valid UTF-8. Logging failures must not block recovery.
    On Error Resume Next
    Dim clock, t, stamp, file
    Set clock = CreateObject("WbemScripting.SWbemDateTime")
    clock.SetVarDate Now, True
    t = clock.GetVarDate(False)
    stamp = Year(t) & "-" & Two(Month(t)) & "-" & Two(Day(t)) & "T" & Two(Hour(t)) & ":" & Two(Minute(t)) & ":" & Two(Second(t)) & "Z"
    If Not fso.FolderExists(logs) Then fso.CreateFolder logs
    Set file = fso.OpenTextFile(logs & "\runtime.jsonl", 8, True, 0)
    file.WriteLine "{""ts"":""" & stamp & """,""event"":""" & kind & """,""port"":" & port & ",""exitCode"":" & result & ",""retrySeconds"":" & delay & "}"
    file.Close
End Sub
