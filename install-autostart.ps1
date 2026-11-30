param(
    [switch]$Uninstall
)
$StartupDir = [Environment]::GetFolderPath('Startup')
$ShortcutPath = Join-Path $StartupDir 'WispStudyBridge.lnk'
$VbsPath = Join-Path $PSScriptRoot 'start-background.vbs'

if ($Uninstall) {
    if (Test-Path $ShortcutPath) {
        Remove-Item $ShortcutPath -Force
        Write-Host "已移除开机自启：$ShortcutPath"
    }
    Get-Process wisp_bridge -ErrorAction SilentlyContinue | Stop-Process -Force
    Write-Host "已停止正在运行的 wisp_bridge 进程。"
    exit 0
}

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = "$env:SystemRoot\System32\wscript.exe"
$Shortcut.Arguments = "`"$VbsPath`""
$Shortcut.WorkingDirectory = $PSScriptRoot
$Shortcut.Description = "Wisp Study Local Browser Bridge"
$Shortcut.Save()

Get-Process wisp_bridge -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Process "$env:SystemRoot\System32\wscript.exe" -ArgumentList "`"$VbsPath`""
Write-Host "已设置开机无窗口后台自启并立即启动 wisp_bridge：$ShortcutPath"
