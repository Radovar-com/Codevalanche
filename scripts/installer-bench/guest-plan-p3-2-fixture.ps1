function Stop-P32GitLabFixture($Fixture) {
    Stop-Job -Job $Fixture.Job
    Remove-Job -Job $Fixture.Job
}

function Start-P32GitLabFixture($Directory, $Head, $Branch) {
    $ready = Join-Path $Directory 'p3-2-fixture-ready.txt'
    $journal = Join-Path $Directory 'p3-2-fixture-events.jsonl'
    $modeFile = Join-Path $Directory 'p3-2-fixture-mode.txt'
    $job = Start-Job -ArgumentList $ready, $journal, $modeFile, $Head, $Branch -ScriptBlock {
        param($Ready, $Journal, $ModeFile, $Head, $Branch)
        $ErrorActionPreference = 'Stop'
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $utf8 = [Text.UTF8Encoding]::new($false)
        $crlf = [string][char]13 + [char]10
        try {
            $listener.Start()
            $origin = 'http://127.0.0.1:' + $listener.LocalEndpoint.Port
            $api = '/api/v4/projects/synthetic%2Fnested%2Fproject/merge_requests'
            $list = $api + '?state=opened&scope=all&source_branch=' + [Uri]::EscapeDataString($Branch) + '&per_page=20'
            $web = $origin + '/synthetic/nested/project/-/merge_requests/37'
            $identity = @{ iid = 37; source_project_id = 81; target_project_id = 81; source_branch = $Branch }
            $detail = $identity.Clone()
            $detail.target_branch = 'main'
            $detail.title = 'Synthetic MR for P3-2'
            $detail.state = 'opened'
            $detail.draft = $true
            $detail.sha = $Head
            $detail.author = @{ username = 'p3-2-author' }
            $detail.detailed_merge_status = 'conflict'
            $detail.web_url = $web
            $detail.head_pipeline = @{ id = 12; status = 'running'; sha = $Head; source = 'merge_request_event' }

            [IO.File]::WriteAllText($Ready, $origin, $utf8)
            while ($true) {
                if (!$listener.Pending()) {
                    Start-Sleep -Milliseconds 50
                    continue
                }
                $client = $listener.AcceptTcpClient()
                try {
                    $client.ReceiveTimeout = 2000
                    $client.SendTimeout = 2000
                    $stream = $client.GetStream()
                    $reader = [IO.StreamReader]::new($stream)
                    $request = $reader.ReadLine()
                    $credential = $false
                    for ($i = 0; $i -lt 64; $i++) {
                        $header = $reader.ReadLine()
                        if (!$header) { break }
                        if ($header -match '^(Authorization|Private-Token|Job-Token|Cookie)\s*:') { $credential = $true }
                    }

                    $kind = 'unexpected'
                    $status = '404 Not Found'
                    $body = '{"message":"unknown fixture route"}'
                    $mode = 'running'
                    if (Test-Path -LiteralPath $ModeFile) { $mode = [IO.File]::ReadAllText($ModeFile) }
                    if (!$credential -and $request -cmatch '^GET (\S+) HTTP/1\.[01]$') {
                        # URI clients may normalize the case of the percent escapes.
                        if ($Matches[1] -eq $list) {
                            $kind = 'list'
                            $status = '200 OK'
                            $body = ConvertTo-Json -InputObject @($identity) -Depth 6 -Compress
                            if ($mode -eq 'empty') { $body = '[]' }
                            if ($mode -eq 'unavailable') {
                                $status = '503 Service Unavailable'
                                $body = '{"message":"synthetic GitLab failure"}'
                            }
                        } elseif ($Matches[1] -eq "$api/37") {
                            $kind = 'detail'
                            $status = '200 OK'
                            $detail.head_pipeline.status = $mode
                            $body = ConvertTo-Json -InputObject $detail -Depth 6 -Compress
                        }
                    }
                    $event = @{ route = $kind; status = $status; mode = $mode; credentialHeaderPresent = $credential }
                    [IO.File]::AppendAllText($Journal, (ConvertTo-Json -InputObject $event -Compress) + $crlf, $utf8)
                    $payload = $utf8.GetBytes($body)
                    $headers = [Text.Encoding]::ASCII.GetBytes(@(
                        "HTTP/1.1 $status", 'Content-Type: application/json', "Content-Length: $($payload.Length)", 'Connection: close', '', ''
                    ) -join $crlf)
                    $stream.Write($headers, 0, $headers.Length)
                    $stream.Write($payload, 0, $payload.Length)
                } catch [IO.IOException] {
                    # The calling side may abandon its read before the fixture replies.
                } finally {
                    $client.Dispose()
                }
            }
        } finally {
            $listener.Stop()
        }
    }
    $fixture = [pscustomobject]@{ Job = $job; Origin = $null; Journal = $journal; ModeFile = $modeFile }
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($timer.Elapsed.TotalSeconds -lt 15 -and $job.State -in 'Running', 'NotStarted') {
            if (Test-Path -LiteralPath $ready) {
                $origin = [IO.File]::ReadAllText($ready)
                if ($origin -match '^http://127\.0\.0\.1:\d+$') {
                    $fixture.Origin = $origin
                    return $fixture
                }
            }
            Start-Sleep -Milliseconds 100
        }
        throw "P3-2 loopback fixture did not start (job state: $($job.State))."
    } catch {
        Stop-P32GitLabFixture $fixture
        throw
    }
}

function Get-P32GitLabEvents($Fixture) {
    if (Test-Path -LiteralPath $Fixture.Journal) {
        foreach ($line in [IO.File]::ReadAllLines($Fixture.Journal)) {
            if ($line) { ConvertFrom-Json -InputObject $line }
        }
    }
}
