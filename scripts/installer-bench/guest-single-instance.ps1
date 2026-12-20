function Get-GuestExecutablePids([string]$Executable) {
    $name = [IO.Path]::GetFileNameWithoutExtension($Executable)
    Get-Process -Name $name -ErrorAction SilentlyContinue |
        Where-Object Path -eq $Executable | Select-Object -ExpandProperty Id | Sort-Object
}

function Invoke-GuestSingleInstance([string]$Executable, [int]$OriginalPid, [scriptblock]$ObserveUi) {
    $proof = [ordered]@{
        beforePids = @(Get-GuestExecutablePids $Executable)
        secondPid = $null
        secondExitCode = $null
        afterPids = @()
    }
    $ui = $null
    if ($proof.beforePids.Count -eq 1 -and $proof.beforePids[0] -eq $OriginalPid) {
        $second = Start-Process -FilePath $Executable -PassThru
        try {
            $null = $second.Handle
            $proof.secondPid = $second.Id
            if ($second.WaitForExit(20000)) {
                $proof.secondExitCode = $second.ExitCode
            } else {
                try { $second.Kill() } catch { if (!$second.HasExited) { throw } }
                if (!$second.WaitForExit(5000)) { throw 'The timed-out second launch did not stop.' }
            }
            if ($proof.secondPid -ne $OriginalPid -and $proof.secondExitCode -eq 0) {
                $ui = & $ObserveUi
            }
        } finally {
            $second.Dispose()
        }
    }
    $proof.afterPids = @(Get-GuestExecutablePids $Executable)

    [ordered]@{
        executable = $Executable
        singleInstance = $proof
        ui = $ui
        passed = ($null -ne $ui -and $ui.processId -eq $OriginalPid -and
            $proof.afterPids.Count -eq 1 -and $proof.afterPids[0] -eq $OriginalPid)
    }
}
