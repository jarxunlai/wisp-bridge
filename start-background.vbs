Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
exe = dir & "\wisp_bridge.exe"
If Not fso.FileExists(exe) Then
    exe = fso.GetParentFolderName(fso.GetParentFolderName(dir)) & "\target\release\wisp_bridge.exe"
End If
If Not fso.FileExists(exe) Then
    exe = fso.GetParentFolderName(fso.GetParentFolderName(dir)) & "\target\debug\wisp_bridge.exe"
End If
If Not fso.FileExists(exe) Then
    MsgBox "wisp_bridge.exe not found. Please build it first.", 16, "Wisp Study Bridge"
    WScript.Quit 1
End If
CreateObject("WScript.Shell").Run """" & exe & """ --quiet", 0, False
