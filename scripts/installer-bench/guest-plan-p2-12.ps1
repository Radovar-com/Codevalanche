#requires -Version 5.1

$localGenerationFixture = {
    param($Log, $RequestedModel, $ReportedModel)
    $ErrorActionPreference = 'Stop'
    $utf8 = [Text.UTF8Encoding]::new($false)
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    function Write-Event($Kind, $Fields) {
        $record = @{ kind = $Kind; utc = [DateTimeOffset]::UtcNow.ToString('o') } + $Fields
        [IO.File]::AppendAllText($Log, ($record | ConvertTo-Json -Compress) + "`n", $utf8)
    }
    try {
        $listener.Start()
        Write-Event 'ready' @{ endpoint = "http://127.0.0.1:$($listener.LocalEndpoint.Port)/v1" }
        while ($true) {
            if (Test-Path -LiteralPath "$Log.stop") { return }
            if (!$listener.Pending()) { Start-Sleep -Milliseconds 50; continue }
            $client = $listener.AcceptTcpClient()
            try {
                $stream = $client.GetStream()
                $stream.ReadTimeout = 3000
                $reader = [IO.StreamReader]::new($stream, $utf8)
                $first = $reader.ReadLine() -split ' ', 3
                $length = 0
                while ($line = $reader.ReadLine()) {
                    if ($line -match '^Content-Length:\s*(\d+)$') { $length = [int]$Matches[1] }
                }
                if ($length -gt 16384) { throw 'Unexpected payload size.' }
                $request = $null
                if ($length) {
                    $chars = [char[]]::new($length)
                    if ($reader.ReadBlock($chars, 0, $length) -ne $length) { throw 'Incomplete fixture request.' }
                    $request = ConvertFrom-Json -InputObject (-join $chars)
                }
                $status = '200 OK'
                switch -CaseSensitive ("$($first[0]) $($first[1])") {
                    'GET /v1/models' {
                        Write-Event 'catalog' @{ model = $RequestedModel }
                        $reply = @{ object = 'list'; data = @(
                            @{ id = 'a-p2-12-embedding'; object = 'model'; type = 'embedding'; owned_by = 'p2-12' },
                            @{ id = $RequestedModel; object = 'model'; owned_by = 'p2-12' }
                        ) }
                    }
                    'POST /v1/responses' {
                        $status = '400 Bad Request'
                        $kind = if ($request.model -eq 42 -and !$request.input) { 'protocol-metadata' } else { 'unexpected-inference' }
                        Write-Event $kind @{ route = $first[1] }
                        $reply = @{ error = @{ type = 'invalid_request_error'; param = 'model' } }
                    }
                    'POST /v1/chat/completions' {
                        Write-Event 'generation' @{ requestedModel = $request.model; reportedModel = $ReportedModel }
                        if ($request.model -cne $RequestedModel -or $request.stream -ne $false -or $request.max_tokens -notin (1..8)) {
                            $status = '400 Bad Request'; $reply = @{ error = 'unexpected_generation_request' }
                        } else {
                            $reply = @{ model = $ReportedModel; choices = @(@{ message = @{ role = 'assistant'; content = 'OK' }; finish_reason = 'stop' }) }
                        }
                    }
                    default { $status = '404 Not Found'; $reply = @{} }
                }
                $json = $reply | ConvertTo-Json -Compress -Depth 6
                $header = "HTTP/1.1 $status`r`nContent-Type: application/json`r`nContent-Length: $($utf8.GetByteCount($json))`r`nConnection: close`r`n`r`n"
                $bytes = $utf8.GetBytes($header + $json)
                $stream.Write($bytes, 0, $bytes.Length)
            } catch {
                Write-Event 'fixture-error' @{ message = $_.Exception.Message }
            } finally { $client.Dispose() }
        }
    } finally { $listener.Stop() }
}

function Read-P2ConnectionEvents($Log) {
    foreach ($line in (Get-Content -LiteralPath $Log -Encoding UTF8 -ErrorAction SilentlyContinue)) {
        try { ConvertFrom-Json -InputObject $line -ErrorAction Stop } catch { }
    }
}

function Close-P2ConnectionFixture($Job, $Log) {
    [IO.File]::WriteAllText("$Log.stop", '')
    $null = Wait-Job $Job -Timeout 6
    Remove-Job $Job -Force -ErrorAction SilentlyContinue
    [IO.File]::Delete("$Log.stop")
}

function Get-P2ConnectionText {
    [InstallerBench.GuestUi]::Rows((Get-AppWindow)) | ForEach-Object { ($_ -split "`t", 5)[2] }
}

function Get-P2ConnectionProgramObservation($RowName, $Descendants) {
    if ($RowName -cnotmatch '^(?<program>Codex(?: CLI)?)(?=\s|v\d|$)') { return }
    $program = $Matches.program
    $signIn = @($Descendants | Where-Object { $_.kind -ceq 'ControlType.Button' -and $_.enabled -and $_.name -ceq 'Sign in' })
    if ($signIn.Count -ne 1) { return }
    $versionPattern = 'v\d+\.\d+\.\d+(?:[-+][\w.-]+)?'
    $versionNode = $Descendants | Where-Object { $_.kind -ceq 'ControlType.Text' -and $_.name -cmatch "^$versionPattern(?=\s|$)" } | Select-Object -First 1
    if ($versionNode -and $versionNode.name -cmatch "^(?<version>$versionPattern)") {
        $version = $Matches.version
        $source = 'descendant-text'
    } elseif ($RowName -cmatch ('^' + [regex]::Escape($program) + "\s*(?<version>$versionPattern)")) {
        $version = $Matches.version
        $source = 'list-item-name'
    } else { return }
    @{ program = $program; version = $version; versionSource = $source; session = $signIn[0].name; signInRuntimeId = $signIn[0].runtimeId }
}

function Read-P2ConnectionRow($Name) {
    $row = Find-Control $Name 'ListItem'
    if (!$row) { return }
    $descendants = @($row.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition) |
        ForEach-Object {
            $info = $_.Current
            @{ kind = $info.ControlType.ProgrammaticName; enabled = $info.IsEnabled; name = $info.Name; runtimeId = @($_.GetRuntimeId()) }
        })
    @{ name = $Name; runtimeId = @($row.GetRuntimeId()); descendants = $descendants }
}

function Read-P2ConnectionProgramWitness(
    $Rows = [InstallerBench.GuestUi]::Rows((Get-AppWindow)),
    [scriptblock]$ReadRow = ${function:Read-P2ConnectionRow}
) {
    $rowNames = @($Rows | ForEach-Object {
        $fields = $_ -split "`t", 5
        if ($fields[0] -ceq 'ControlType.ListItem' -and $fields[1] -ceq 'True') { $fields[2] }
    })
    $codexNames = @($rowNames | Where-Object { $_ -cmatch '^Codex(?: CLI)?(?=\s|v\d|$)' })
    $claudeNames = @($rowNames | Where-Object { $_ -cmatch '^Claude Code CLI' })
    if ($codexNames.Count -ne 1) { return }
    $codex = & $ReadRow $codexNames[0]
    if (!$codex) { return }
    $claude = if ($claudeNames.Count -eq 1) { & $ReadRow $claudeNames[0] }
    $observation = Get-P2ConnectionProgramObservation $codex.name $codex.descendants
    @{ observation = $observation; codex = $codex; claude = $claude; claudeNames = $claudeNames }
}

function Get-P2ConnectionGenerationObservation($Names, $ReportedModel, [DateTimeOffset]$ObservedAt) {
    if ($Names -cnotcontains $ReportedModel) { return }
    $localTime = $ObservedAt.ToLocalTime()
    $clock = '(?<![\d:])(?<hour>\d{1,2}):(?<minute>\d{2})(?![\d:])(?:\s*(?<period>[AP]\.?M\.?)(?![A-Za-z]))?'
    foreach ($displayed in $Names) {
        if ($displayed -notmatch $clock -or [int]$Matches.minute -ne $localTime.Minute) { continue }
        $hour = [int]$Matches.hour
        if ($Matches.period) {
            if ($hour -notin (1..12)) { continue }
            $hour %= 12
            if ($Matches.period.Replace('.', '') -eq 'PM') { $hour += 12 }
        }
        if ($hour -eq $localTime.Hour) { return @{ model = $ReportedModel; displayedTime = $displayed } }
    }
}

function Invoke-PlanScenario {
    param($Context)

    Begin-Step 'p2-12-fixture' -OutsideApp
    $form = Join-Path $Context.InputDirectory 'guest-provider-setup.ps1'
    if (!(Test-Path -LiteralPath $form -PathType Leaf)) {
        Save-Json 'p2-12-missing-helper.json' @{ helper = 'guest-provider-setup.ps1' }
        Stop-Step 'p2-12-form-helper-missing' 'Stage the existing F6 helper for the local connection form.'
    }
    . $form
    $log = Join-Path $Context.WorkDirectory 'p2-12-loopback.jsonl'
    $requested = 'p2-12-catalog-model'
    $reported = 'p2-12-provider-reported-model'
    $name = 'P2-12 synthetic local server'
    $job = Start-Job -ScriptBlock $localGenerationFixture -ArgumentList $log, $requested, $reported
    try {
        $ready = Wait-Observation { Read-P2ConnectionEvents $log | Where-Object kind -CEQ 'ready' | Select-Object -First 1 } 15
        if (!$ready) {
            Save-Json 'p2-12-fixture-start.json' @{ state = [string]$job.State; diagnostic = (Receive-Job $job 2>&1 | Out-String) }
            Stop-Step 'p2-12-fixture-not-ready' 'The synthetic loopback endpoint did not start.'
        }
        End-Step @{ endpoint = $ready.endpoint; model = $requested }

        Begin-Step 'p2-12-program-without-session'
        Use-Control 'Settings' 'Button' 'p2-12-settings-not-observed'
        Use-Control 'Your AIs' 'Button' 'p2-12-your-ais-not-observed'
        Use-Control 'AI apps on this PC' 'Button' 'p2-12-apps-not-observed'
        $program = Wait-Observation {
            $witness = Read-P2ConnectionProgramWitness
            if ($witness.observation) { $witness }
        } 20
        Save-Screen 'p2-12-program'
        $programCapture = if ($program) { $program } else { Read-P2ConnectionProgramWitness }
        Save-Json 'p2-12-program.json' @{ hierarchy = $programCapture; profile = $Context.ProfileDirectory }
        End-Step @{ programPageOpened = $true; programWithoutSession = $program.observation }

        Begin-Step 'p2-12-configure-local-address'
        Use-Control 'Add connection' 'Button' 'p2-12-add-not-observed'
        Set-GuestProviderField 'Search connections' 'Local OpenAI-Compatible'
        Use-Control 'Local OpenAI-Compatible' 'Button' 'p2-12-local-offer-not-observed'
        Set-GuestProviderField 'Connection name' $name
        Set-GuestProviderField 'Local server address' $ready.endpoint
        Use-Control 'Save' 'Button' 'p2-12-save-not-observed'
        $finish = Wait-Observation {
            $later = Find-Control 'Verify later' 'Button'
            if ($later) { $later } else { Find-Control 'Continue' 'Button' }
        }
        if (!$finish) { Stop-Step 'p2-12-local-not-saved' 'The wizard did not accept the synthetic connection.' }
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $finish)
        Use-Control "Manage $name" 'Button' 'p2-12-local-row-not-observed'
        End-Step $ready.endpoint

        Begin-Step 'p2-12-catalog-before-generation'
        $catalog = Wait-Observation { Read-P2ConnectionEvents $log | Where-Object kind -CEQ 'catalog' | Select-Object -First 1 } 45
        $before = @(Read-P2ConnectionEvents $log)
        Save-Screen 'p2-12-before-generation'
        Save-Json 'p2-12-before-generation.json' @{ endpoint = $ready.endpoint; catalog = $catalog; events = $before }
        if (!$catalog) { Stop-Step 'p2-12-catalog-request-absent' 'The application did not read the loopback model catalog.' }
        if ($before.kind -contains 'generation' -or $before.kind -contains 'unexpected-inference') {
            Stop-Step 'p2-12-automatic-generation' 'The application requested inference before the explicit action.' -AppFailure
        }
        End-Step @{ catalogModel = $catalog.model; generationCount = 0 }

        Begin-Step 'p2-12-explicit-generation'
        $testControls = Wait-Observation {
            $picker = Find-Control 'Models' 'ComboBox'
            $testButton = Find-Control 'Test generation' 'Button'
            if ($picker -or $testButton) { @{ picker = $picker; button = $testButton } }
        } 18
        if (!$testControls) {
            Save-Screen 'p2-12-generation-action-missing'
            Save-Json 'p2-12-generation-action-missing.json' @{ expected = 'Test generation'; events = @(Read-P2ConnectionEvents $log) }
            Stop-Step 'p2-12-generation-action-absent' 'The catalog answered, but the named connection offers no Test generation action.' -AppFailure
        }
        if (!$testControls.picker) {
            Save-Screen 'p2-12-mixed-picker-missing'
            Stop-Step 'p2-12-mixed-picker-absent' 'The mixed catalog offers Test generation without a way to select a model.' -AppFailure
        }
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $testControls.picker)
        Use-Control $requested 'ListItem' 'p2-12-chat-model-not-observed'
        $button = Wait-Observation { Find-Control 'Test generation' 'Button' }
        if (!$button) { Stop-Step 'p2-12-generation-button-not-observed' 'The test action did not appear after selecting the chat model.' }
        $preClick = @(Get-P2ConnectionText)
        if ($preClick -notcontains $ready.endpoint -or $preClick -notcontains 'Models discovered' -or $preClick -notcontains 'No generation confirmed') {
            Save-Json 'p2-12-evidence-missing.json' @{ visible = $preClick; events = @(Read-P2ConnectionEvents $log) }
            Stop-Step 'p2-12-evidence-facts-absent' 'The connection did not display the address, discovered models and empty generation independently.' -AppFailure
        }
        $clickAt = [DateTimeOffset]::UtcNow
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $button)
        $receiptPath = Join-Path $Context.ProfileDirectory 'connection-evidence/openai-compatible-local.json'
        $receipt = Wait-Observation {
            if (Test-Path -LiteralPath $receiptPath -PathType Leaf) {
                Get-Content -LiteralPath $receiptPath -Raw -Encoding UTF8 | ConvertFrom-Json
            }
        } 30
        $observedAt = if ($receipt -and $receipt.proof.observedAtMs) { [DateTimeOffset]::FromUnixTimeMilliseconds([long]$receipt.proof.observedAtMs) }
        $events = @(Read-P2ConnectionEvents $log)
        $requests = @($events | Where-Object kind -CEQ 'generation')
        $result = Wait-Observation {
            $generation = Find-Control 'Last confirmed generation' 'Group'
            if (!$observedAt -or !$generation) { return }
            $descendants = @($generation.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition) |
                ForEach-Object { $_.Current.Name })
            Get-P2ConnectionGenerationObservation $descendants $reported $observedAt
        } 10
        Save-Screen 'p2-12-after-generation'
        Save-Json 'p2-12-after-generation.json' @{ clickedUtc = $clickAt.ToString('o'); receipt = $receipt; displayedGeneration = $result; events = $events }
        if ($requests.Count -ne 1 -or $events.kind -contains 'unexpected-inference' -or $requests[0].requestedModel -cne $requested -or
            !$observedAt -or $receipt.endpoint -cne $ready.endpoint -or $receipt.proof.model -cne $reported -or !$result -or
            [DateTimeOffset]$requests[0].utc -lt $clickAt -or $observedAt -lt ([DateTimeOffset]$requests[0].utc).AddMilliseconds(-1) -or $observedAt -gt [DateTimeOffset]::UtcNow) {
            Stop-Step 'p2-12-generation-not-confirmed' 'The displayed model and time did not match one explicit synthetic completion.' -AppFailure
        }
        if (!$program) { Stop-Step 'p2-12-program-session-not-observed' 'UI Automation did not prove a version and the Sign in descendant under the unique Codex row. See p2-12-program.tsv.' }
        End-Step @{ requestedModel = $requested; reportedModel = $reported; observedUtc = $observedAt.ToString('o') }
    } finally {
        Close-P2ConnectionFixture $job $log
        Save-Json 'p2-12-loopback.json' @(Read-P2ConnectionEvents $log)
    }
}
