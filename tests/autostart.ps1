#Requires -Version 7.0
# Windows integration test. Run after cargo build --release --locked.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stage = Join-Path $root "target\bridge test $([guid]::NewGuid())"
$installer = Join-Path $stage 'install-autostart.ps1'
$exe = Join-Path $stage 'wisp_bridge.exe'
$log = Join-Path $stage 'logs\runtime.jsonl'
$probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$probe.Start()
$port = $probe.LocalEndpoint.Port
$probe.Stop()
$name = "WispStudyBridge-$env:USERNAME-$port"
if ($port -eq 19421 -or (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue)) {
    throw 'Test requires an unused non-default port.'
}

function Get-TestReceiver {
    Get-Process -Name wisp_bridge -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
}

function Wait-TestReceiver([int]$previous, [int]$timeout) {
    $end = [DateTime]::UtcNow.AddSeconds($timeout)
    do {
        $processes = @(Get-TestReceiver)
        if ($processes.Count -gt 1) { throw 'Duplicate processes' }
        if ($processes.Count -and $processes[0].Id -ne $previous) {
            $response = Invoke-WebRequest "http://127.0.0.1:$port/status" -SkipHttpErrorCheck -NoProxy -TimeoutSec 3
            if ($response.StatusCode -ne 403) { throw 'Receiver did not enforce its header' }
            return $processes[0]
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $end)
    throw 'Receiver failed to recover'
}

New-Item -ItemType Directory -Path $stage | Out-Null
try {
    Copy-Item -LiteralPath "$root\target\release\wisp_bridge.exe","$root\start-background.vbs","$root\install-autostart.ps1" -Destination $stage
    & $installer -Port $port
    $task = Get-ScheduledTask -TaskName $name -TaskPath '\'
    if ($task.Settings.ExecutionTimeLimit -ne 'PT0S' -or $task.Settings.RestartCount -ne 3 -or
        $task.Settings.MultipleInstances -ne 'IgnoreNew' -or $task.Principal.RunLevel -ne 'Limited' -or
        $task.Triggers.CimClass.CimClassName -ne 'MSFT_TaskLogonTrigger') { throw 'Unexpected task configuration' }
    $receiver = Wait-TestReceiver 0 5
    $other = Start-Process -FilePath $exe -ArgumentList "--quiet --port $port" -PassThru -WindowStyle Hidden -Wait
    if ($other.ExitCode -eq 0 -or !(Get-Content $log | ConvertFrom-Json | Where-Object event -eq bind_failed)) {
        throw 'Duplicate bind did not produce an error event'
    }
    foreach ($delay in 2,5,15) {
        $oldId = $receiver.Id
        Stop-Process -InputObject $receiver
        $receiver = Wait-TestReceiver $oldId ($delay + 6)
        Write-Host "Recovered $oldId -> $($receiver.Id)"
    }
    Stop-Process -InputObject $receiver
    Start-Sleep -Seconds 4
    $events = Get-Content $log | ConvertFrom-Json
    $retries = ($events | Where-Object event -eq process_exit).retrySeconds -join ','
    if ((Get-TestReceiver) -or $retries -ne '2,5,15,0') { throw "Unbounded or incorrect retry sequence $retries" }
    & $installer -Port $port -Start
    $receiver = Wait-TestReceiver 0 5
    & $installer -Port $port -Stop
    Start-Sleep -Seconds 4
    if ((Get-TestReceiver) -or (Get-ScheduledTask -TaskName $name).State -ne 'Disabled') { throw 'Manual stop did not stick' }
    $wsh = [Diagnostics.ProcessStartInfo]::new("$env:SystemRoot\System32\wscript.exe")
    $wsh.ArgumentList.Add("$stage\start-background.vbs")
    $wsh.WindowStyle = 'Hidden'
    $wsh.Environment['WISP_BRIDGE_PORT'] = "$port"
    $manual = [Diagnostics.Process]::Start($wsh)
    if (!$manual.WaitForExit(5000) -or $manual.ExitCode -ne 0) { throw 'Manual resume failed' }
    $receiver = Wait-TestReceiver 0 5
    if ((Get-ScheduledTask -TaskName $name).State -ne 'Running') { throw 'Resume bypassed supervision' }
    & $installer -Port $port
    if (!(Get-Content $log | ConvertFrom-Json | Where-Object event -eq stop_requested)) { throw 'Missing stop record' }
} finally {
    if (Test-Path -LiteralPath $installer) { & $installer -Port $port -Uninstall }
    if ((Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) -or (Get-TestReceiver)) { throw 'Test cleanup failed' }
    if ((Resolve-Path -LiteralPath $stage).Path -eq $stage -and (Split-Path -Parent $stage) -eq (Join-Path $root 'target')) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}
Write-Host 'PASS: login, conflict, bounded recovery, manual stop/resume, reinstall, uninstall.'
