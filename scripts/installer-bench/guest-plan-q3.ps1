function Invoke-PlanScenario {
    param($Context)

    Begin-Step 'q3-observe-native-studio'
    $studio = Wait-Observation {
        (Find-Control $Context.ProjectMarker 'RadioButton') -and (Find-Control 'Describe project changes' 'Edit')
    }
    if (!$studio) { Stop-Step 'q3-studio-unobserved' 'The synthetic project and its composer were not observed in Studio.' }

    try {
        $processes = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate -ErrorAction Stop |
            Select-Object ProcessId,ParentProcessId,Name,CreationDate)
    } catch {
        Stop-Step 'q3-process-snapshot-unavailable' 'The guest could not capture the process tree.'
    }

    $rootId = [uint32]$Context.Process.Id
    $root = $processes | Where-Object ProcessId -EQ $rootId | Select-Object -First 1
    if (!$root) {
        Stop-Step 'q3-process-root-unobserved' 'The installed app PID was not in the guest process snapshot.'
    }
    $knownProcesses = [Collections.Generic.Dictionary[uint32,object]]::new()
    $knownProcesses.Add($rootId, $root)
    $unverifiedLinks = [Collections.Generic.Dictionary[uint32,object]]::new()
    $descendants = [Collections.Generic.List[object]]::new()
    do {
        $count = $descendants.Count
        foreach ($entry in $processes) {
            if (!$knownProcesses.ContainsKey($entry.ParentProcessId) -or $knownProcesses.ContainsKey($entry.ProcessId) -or
                $unverifiedLinks.ContainsKey($entry.ProcessId)) { continue }

            $parentCreated = $knownProcesses[$entry.ParentProcessId].CreationDate
            $childCreated = $entry.CreationDate
            $reason = 'order-unavailable'
            if ($parentCreated -is [datetime] -and $childCreated -is [datetime]) {
                $order = [datetime]::Compare($childCreated.ToUniversalTime(), $parentCreated.ToUniversalTime())
                if ($order -gt 0) {
                    $knownProcesses.Add($entry.ProcessId, $entry)
                    $descendants.Add($entry)
                    continue
                }
                if ($order -lt 0) { $reason = 'parent-created-later' }
            }
            # Windows may reuse a PID after the original parent exits.
            $unverifiedLinks.Add($entry.ProcessId, [ordered]@{
                process = $entry; parentCreationDate = $parentCreated; reason = $reason
            })
        }
    } while ($descendants.Count -gt $count)

    $installRoot = Split-Path -Parent $Context.Executable
    $manifest = Test-Path -LiteralPath (Join-Path $installRoot 'resources/app/studio-static/studio-static-manifest.json') -PathType Leaf
    $legacyPayload = @(
        'resources/runtime/node/node.exe'
        'resources/app/.next/standalone/server.js'
        'resources/app/desktop/bridge/host.mjs'
        'resources/runtime/cli-update/npm-runtime'
    ) | Where-Object { Test-Path -LiteralPath (Join-Path $installRoot $_) }

    Save-Json 'q3-installed-runtime.json' ([ordered]@{
        version = $Context.Version
        visitId = $Context.VisitId
        attemptId = $Context.AttemptId
        shellPid = $rootId
        shellCreationDate = $root.CreationDate
        studioObserved = $true
        staticStudioManifest = $manifest
        legacyPayload = @($legacyPayload)
        descendants = $descendants.ToArray()
        unverifiedProcessLinks = @($unverifiedLinks.Values)
    })
    if (@($descendants | Where-Object Name -EQ 'node.exe').Count) {
        Stop-Step 'q3-legacy-process-observed' 'Node was observed below the installed shell while Studio was open.' -AppFailure
    }
    if ($legacyPayload) {
        Stop-Step 'q3-legacy-payload-observed' 'A retired runtime resource was found in the installation.' -AppFailure
    }
    if (!$manifest) {
        Stop-Step 'q3-static-manifest-missing' 'The installation did not contain the expected static Studio manifest.' -AppFailure
    }
    if (@($unverifiedLinks.Values | Where-Object Reason -EQ 'order-unavailable').Count) {
        Stop-Step 'q3-process-order-unavailable' 'The creation order of a possible descendant could not be established.'
    }
    End-Step 'Observed the synthetic project and composer, the static manifest, and no Node descendant in the process snapshot.'
}
