#Requires -Version 5.1
[CmdletBinding(DefaultParameterSetName='Install')]
param(
    [Parameter(ParameterSetName='Uninstall',Mandatory)][switch]$Uninstall,
    [Parameter(ParameterSetName='Stop',Mandatory)][switch]$Stop,
    [Parameter(ParameterSetName='Start',Mandatory)][switch]$Start,
    [ValidateRange(1,65535)][int]$Port = 19421
)
$ErrorActionPreference = 'Stop'
$User = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$TaskName = "WispStudyBridge-$env:USERNAME-$Port"
$VbsPath = Join-Path $PSScriptRoot 'start-background.vbs'
$Wscript = "$env:SystemRoot\System32\wscript.exe"
$Arguments = "//B //NoLogo `"$VbsPath`" --task $Port"
$ShortcutPath = Join-Path ([Environment]::GetFolderPath('Startup')) 'WispStudyBridge.lnk'
$ExePaths = @('wisp_bridge.exe','target\release\wisp_bridge.exe','target\debug\wisp_bridge.exe') |
    ForEach-Object { Join-Path $PSScriptRoot $_ }
$Exe = $ExePaths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1

# Never replace another installation's task or kill all processes sharing a name.
$Task = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($Task -and ($Task.Actions.Count -ne 1 -or $Task.Actions.Execute -ne $Wscript -or
    $Task.Actions.Arguments -ne $Arguments -or $Task.Actions.WorkingDirectory -ne $PSScriptRoot)) {
    throw "同名任务指向其他安装目录，请先在原目录卸载自启。$TaskName"
}
$Legacy = $false
if ($Port -eq 19421 -and (Test-Path -LiteralPath $ShortcutPath)) {
    $Link = (New-Object -ComObject WScript.Shell).CreateShortcut($ShortcutPath)
    $Legacy = $Link.TargetPath -eq $Wscript -and $Link.Arguments -eq "`"$VbsPath`""
    if (!$Legacy -and !$Uninstall -and !$Stop) {
        throw "旧版自启指向其他安装目录，请先检查 $ShortcutPath"
    }
}

function Get-BridgeListener {
    $tcp = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -in '127.0.0.1','0.0.0.0' } | Select-Object -First 1
    if ($tcp) {
        $receiver = Get-Process -Id $tcp.OwningProcess -ErrorAction SilentlyContinue
        if ($receiver -and $receiver.Path -notin $ExePaths) {
            if ($Stop -or $Uninstall) { return }
            throw "端口 $Port 已被其他程序占用（PID $($receiver.Id)），未停止该程序。"
        }
        return $receiver
    }
}

function Stop-BridgeReceiver($registered, $receiver) {
    if (!$registered -and !$receiver) { return }
    $dir = if ($env:WISP_STUDY_HOME) { $env:WISP_STUDY_HOME } elseif ($Exe) {
        Split-Path -Parent $Exe
    } else { $PSScriptRoot }
    try {
        $logDir = [IO.Directory]::CreateDirectory((Join-Path $dir 'logs'))
        $row = @{ts=[datetime]::UtcNow.ToString('o');event='stop_requested';port=$Port;pid=$receiver.Id;reason=$PSCmdlet.ParameterSetName}
        [IO.File]::AppendAllText((Join-Path $logDir.FullName 'runtime.jsonl'), (($row | ConvertTo-Json -Compress) + "`n"))
    } catch { Write-Warning "停止记录写入失败。$($_.Exception.Message)" }
    # Stop the supervisor first, including while it is waiting to retry.
    if ($registered) {
        Disable-ScheduledTask -InputObject $registered | Out-Null
        Stop-ScheduledTask -InputObject $registered
        if ($receiver) { [void]$receiver.WaitForExit(2000) }
    }
    if ($receiver -and !$receiver.HasExited) {
        Stop-Process -InputObject $receiver
        if (!$receiver.WaitForExit(5000)) { throw '接收端尚未停止，请稍后重试。' }
    }
}

$Existing = Get-BridgeListener
if ($Uninstall -or $Stop) {
    Stop-BridgeReceiver $Task $Existing
    if ($Uninstall) {
        if ($Task) { Unregister-ScheduledTask -InputObject $Task -Confirm:$false }
        if ($Legacy) { Remove-Item -LiteralPath $ShortcutPath }
        Write-Host "已卸载当前目录的自启并停止接收端。"
    } else {
        Write-Host "已停止接收端。使用 -Start 恢复。"
    }
    return
}

if (!$Exe -or !(Test-Path -LiteralPath $VbsPath -PathType Leaf)) {
    throw '缺少 wisp_bridge.exe 或 start-background.vbs，请检查解压目录。'
}
if ($Start) {
    if (!$Task) { throw '尚未安装计划任务，请先不带 -Start 运行安装脚本。' }
    if ($Task.State -ne 'Running' -and $Existing) { Stop-BridgeReceiver $null $Existing }
    Enable-ScheduledTask -InputObject $Task | Out-Null
} else {
    $Action = New-ScheduledTaskAction -Execute $Wscript -Argument $Arguments -WorkingDirectory $PSScriptRoot
    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
    $Principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
    $Settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $Definition = New-ScheduledTask -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings `
        -Description 'Wisp Study Bridge - local receiver with bounded crash recovery'
    # Register before retiring a legacy login shortcut. If access is denied
    # during first install, the existing receiver and shortcut still work.
    $updating = [bool]$Task
    if ($updating) { Stop-BridgeReceiver $Task $Existing }
    $Task = Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -InputObject $Definition -Force
    if (!$updating -and $Existing) { Stop-BridgeReceiver $null $Existing }
}

try {
    Start-ScheduledTask -InputObject $Task
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    do {
        Start-Sleep -Milliseconds 300
        $running = Get-BridgeListener
        $state = (Get-ScheduledTask -TaskPath '\' -TaskName $TaskName).State
        if ($running -and $running.Path -eq $Exe -and $state -eq 'Running') { break }
        if ([DateTime]::UtcNow -gt $deadline) { throw "接收端未监听 127.0.0.1:$Port，请查看 logs\runtime.jsonl。" }
    } while ($true)
} catch {
    Disable-ScheduledTask -InputObject $Task | Out-Null
    Stop-ScheduledTask -InputObject $Task
    throw
}
if ($Legacy) { Remove-Item -LiteralPath $ShortcutPath }
Write-Host "已启动当前用户的登录任务 $TaskName，监听 127.0.0.1:$Port（PID $($running.Id)）。"
