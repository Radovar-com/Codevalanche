#requires -Version 5.1
param(
    [Parameter(Mandatory)] [string] $LogPath,
    [Parameter(Mandatory)] [ValidatePattern('^A39-[0-9A-F]{12}$')] [string] $Marker
)

$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$model = 'a39-synthetic-provider'
$replies = @(
    'Inventory checked.',
    'The next stop check was inconclusive.',
    'Inventory checked.'
)
$decisions = @(
    '{"decision":"continue","reason":"Two entries remain"}',
    '{"decision":"stop","reason":""}',
    '{"decision":"stop","reason":"All entries verified"}'
)
$script:runCount = 0

function Write-A39Event($Kind, [hashtable]$Fields) {
    $entry = @{ kind = $Kind; source = 'synthetic-provider'; atUtc = [DateTime]::UtcNow.ToString('o') } + $Fields
    [IO.File]::AppendAllText($LogPath, (($entry | ConvertTo-Json -Depth 10 -Compress) + [char]10), $utf8)
}

function Write-A39Http($Stream, $Status, $Type, [string]$Content) {
    $line = [string][char]13 + [char]10
    $data = $utf8.GetBytes($Content)
    $header = @("HTTP/1.1 $Status", "Content-Type: $Type", "Content-Length: $($data.Length)", 'Connection: close', '', '') -join $line
    $bytes = $utf8.GetBytes($header)
    $Stream.Write($bytes, 0, $bytes.Length)
    $Stream.Write($data, 0, $data.Length)
}

function Write-A39Json($Stream, $Status, $Value) {
    Write-A39Http $Stream $Status 'application/json' ($Value | ConvertTo-Json -Depth 10 -Compress)
}

function Read-A39Header($Stream) {
    $line = [Text.StringBuilder]::new()
    for ($i = 0; $i -lt 8192; $i++) {
        $next = $Stream.ReadByte()
        if ($next -lt 0) { throw [IO.EndOfStreamException]::new() }
        if ($next -eq 10) { return $line.ToString().TrimEnd([char]13) }
        [void]$line.Append([char]$next)
    }
    throw [IO.InvalidDataException]::new('Header line too long.')
}

function New-A39Frame($Type, $Fields, [int]$Sequence) {
    $json = (@{ type = $Type; sequence_number = $Sequence } + $Fields) | ConvertTo-Json -Depth 12 -Compress
    "event: $Type" + [char]10 + "data: $json" + [char]10 + [char]10
}

function Invoke-A39Request($Stream, [int]$RequestId) {
    $route = Read-A39Header $Stream
    $length = 0
    do {
        $header = Read-A39Header $Stream
        if ($header -match '^Content-Length:\s*(\d+)$') { $length = [int]$Matches[1] }
    } while ($header)
    if ($length -gt 1048576) { throw [IO.InvalidDataException]::new('Request too long.') }
    $bytes = [byte[]]::new($length)
    for ($offset = 0; $offset -lt $length; $offset += $count) {
        $count = $Stream.Read($bytes, $offset, $length - $offset)
        if ($count -le 0) { throw [IO.EndOfStreamException]::new() }
    }
    if ($route -cmatch '^GET /v1/models HTTP/') {
        Write-A39Event 'catalog' @{ requestId = $RequestId; model = $model }
        Write-A39Json $Stream '200 OK' @{ object = 'list'; data = @(@{ id = $model; object = 'model'; owned_by = 'synthetic'; loaded_context_length = 32768 }) }
        return
    }
    if ($route -cnotmatch '^POST /v1/responses HTTP/') {
        Write-A39Json $Stream '404 Not Found' @{}
        return
    }
    $request = ConvertFrom-Json -InputObject ($utf8.GetString($bytes))
    if ($request.model -eq 42) {
        Write-A39Event 'responses-probe' @{ requestId = $RequestId; status = 400 }
        Write-A39Json $Stream '400 Bad Request' @{ error = @{ type = 'invalid_request_error'; param = 'model'; message = 'Model must be a string.' } }
        return
    }

    $prompt = @($request.input | Where-Object role -CEQ 'user' | ForEach-Object content |
        Where-Object type -CEQ 'input_text' | ForEach-Object text) -join [char]10
    if ($request.model -cne $model -or $request.stream -ne $true -or !$prompt.Contains($Marker)) {
        Write-A39Event 'unexpected-request' @{ requestId = $RequestId }
        Write-A39Json $Stream '400 Bad Request' @{ error = @{ message = 'Expected a streaming A39 synthetic turn.' } }
        return
    }
    $run = ++$script:runCount
    Write-A39Event 'automation-turn' @{ requestId = $RequestId; run = $run; model = $model; prompt = $prompt }
    if ($run -gt $replies.Count) {
        Write-A39Json $Stream '400 Bad Request' @{ error = @{ message = 'Unexpected fourth automation turn.' } }
        return
    }

    $receipt = "$Marker request $RequestId."
    $reply = $replies[$run - 1] + ' ' + $receipt + [char]10 + 'CODEVALANCHE_AUTOMATION_DECISION ' + $decisions[$run - 1]
    $response = @{ id = "resp_a39_$RequestId"; object = 'response'; model = $model
        created_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds(); status = 'in_progress'; output = @() }
    $item = @{ id = "msg_a39_$RequestId"; type = 'message'; role = 'assistant'; status = 'in_progress'; phase = 'final_answer'; content = @() }
    $part = @{ type = 'output_text'; text = ''; annotations = @() }
    $address = @{ item_id = $item.id; output_index = 0; content_index = 0 }
    $frames = New-A39Frame 'response.created' @{ response = $response } 0
    $frames += New-A39Frame 'response.in_progress' @{ response = $response } 1
    $frames += New-A39Frame 'response.output_item.added' @{ output_index = 0; item = $item } 2
    $frames += New-A39Frame 'response.content_part.added' ($address + @{ part = $part }) 3
    $frames += New-A39Frame 'response.output_text.delta' ($address + @{ delta = $reply }) 4
    $frames += New-A39Frame 'response.output_text.done' ($address + @{ text = $reply }) 5
    $part.text = $reply
    $frames += New-A39Frame 'response.content_part.done' ($address + @{ part = $part }) 6
    $item.status = 'completed'
    $item.content = @($part)
    $frames += New-A39Frame 'response.output_item.done' @{ output_index = 0; item = $item } 7
    $response.status = 'completed'
    $response.output = @($item)
    $response.usage = @{ input_tokens = 1; output_tokens = 1; total_tokens = 2 }
    $frames += New-A39Frame 'response.completed' @{ response = $response } 8
    Write-A39Http $Stream '200 OK' 'text/event-stream' $frames
    Write-A39Event 'response-completed' @{ requestId = $RequestId; run = $run; reply = $reply }
}

if (Test-Path -LiteralPath $LogPath) { throw 'Use a fresh A39 log.' }
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$requestId = 0
try {
    $listener.Start()
    Write-A39Event 'ready' @{ baseUrl = "http://127.0.0.1:$($listener.LocalEndpoint.Port)/v1"; model = $model }
    while ($true) {
        if (!$listener.Pending()) {
            Start-Sleep -Milliseconds 50
            continue
        }
        $client = $listener.AcceptTcpClient()
        try {
            $stream = $client.GetStream()
            $stream.ReadTimeout = 3000
            $stream.WriteTimeout = 3000
            Invoke-A39Request $stream (++$requestId)
        } catch [IO.IOException] {
            Write-A39Event 'transport-error' @{ requestId = $requestId; detail = $_.Exception.GetType().Name }
        } finally {
            $client.Dispose()
        }
    }
} finally {
    $listener.Stop()
}
