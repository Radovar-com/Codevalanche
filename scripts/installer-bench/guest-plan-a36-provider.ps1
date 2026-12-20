#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string]$LogPath,
    [Parameter(Mandatory)] [ValidatePattern('^[a-f0-9]{12}$')] [string]$Marker,
    [Parameter(Mandatory)] [ValidatePattern('^[a-f0-9]{32}$')] [string]$Witness
)

$ErrorActionPreference = 'Stop'
$model = 'a36-synthetic-provider'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$state = @{ savedId = ''; discoveredId = ''; controlId = '' }

function Write-Observation($Kind, $Fields) {
    $row = @{ kind = $Kind; source = 'synthetic-provider' } + $Fields
    [IO.File]::AppendAllText($LogPath, (($row | ConvertTo-Json -Depth 8 -Compress) + [char]10), $utf8)
}

function Read-Line($Stream) {
    $line = New-Object Text.StringBuilder
    for ($i = 0; $i -lt 16384; $i++) {
        $byte = $Stream.ReadByte()
        if ($byte -eq 10) { return $line.ToString().TrimEnd([char]13) }
        if ($byte -lt 0) { break }
        [void]$line.Append([char]$byte)
    }
    throw [IO.IOException]::new('Incomplete or oversized HTTP header.')
}

function Read-Request($Stream) {
    $first = Read-Line $Stream
    $length = 0
    while ($line = Read-Line $Stream) {
        if ($line -match '^Content-Length:\s*(\d+)$') { $length = [int]$Matches[1] }
    }
    if ($length -gt 8388608) { throw [IO.IOException]::new('Oversized HTTP request.') }
    $bytes = [byte[]]::new($length)
    for ($offset = 0; $offset -lt $length; $offset += $read) {
        $read = $Stream.Read($bytes, $offset, $length - $offset)
        if (!$read) { throw [IO.IOException]::new('Incomplete HTTP body.') }
    }
    $body = if ($length) { ConvertFrom-Json ($utf8.GetString($bytes)) }
    @{ path = ($first -split ' ', 3)[0..1] -join ' '; body = $body }
}

function Write-Http($Stream, $Status, $Type, $Text) {
    $bytes = $utf8.GetBytes($Text)
    $header = @("HTTP/1.1 $Status", "Content-Type: $Type", "Content-Length: $($bytes.Length)", 'Connection: close', '', '') -join ([string][char]13 + [char]10)
    $headerBytes = $utf8.GetBytes($header)
    $Stream.Write($headerBytes, 0, $headerBytes.Length)
    $Stream.Write($bytes, 0, $bytes.Length)
}

function Write-Json($Stream, $Status, $Value) {
    Write-Http $Stream $Status 'application/json' ($Value | ConvertTo-Json -Depth 8 -Compress)
}

function Frame($Type, $Payload, $Sequence) {
    $data = (@{ type = $Type; sequence_number = $Sequence } + $Payload) | ConvertTo-Json -Compress -Depth 12
    "event: $Type" + [char]10 + "data: $data" + [char]10 + [char]10
}

function Write-Stream($Stream, $Id, $Reply, $Call) {
    $response = @{
        id = "resp_a36_$Id"; object = 'response'; created_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        status = 'in_progress'; model = $model; output = @()
    }
    $frames = Frame 'response.created' @{ response = $response } 0
    $frames += Frame 'response.in_progress' @{ response = $response } 1
    $seq = 2
    if ($Call) {
        $arguments = @{ name = $Call.name; arguments = $Call.arguments } | ConvertTo-Json -Depth 8 -Compress
        $item = @{
            type = 'function_call'; id = "callitem_$Id"; call_id = $Call.id; name = 'missions_invoke'
            arguments = ''; status = 'in_progress'
        }
        $frames += Frame 'response.output_item.added' @{ output_index = 0; item = $item } ($seq++)
        $address = @{ item_id = $item.id; output_index = 0 }
        $frames += Frame 'response.function_call_arguments.delta' ($address + @{ delta = $arguments }) ($seq++)
        $frames += Frame 'response.function_call_arguments.done' ($address + @{ arguments = $arguments }) ($seq++)
        $item.arguments = $arguments
    } else {
        $item = @{ type = 'message'; id = "msg_$Id"; role = 'assistant'; status = 'in_progress'; phase = 'final_answer'; content = @() }
        $part = @{ type = 'output_text'; text = ''; annotations = @() }
        $address = @{ item_id = $item.id; output_index = 0; content_index = 0 }
        $frames += Frame 'response.output_item.added' @{ output_index = 0; item = $item } ($seq++)
        $frames += Frame 'response.content_part.added' ($address + @{ part = $part }) ($seq++)
        $frames += Frame 'response.output_text.delta' ($address + @{ delta = $Reply }) ($seq++)
        $frames += Frame 'response.output_text.done' ($address + @{ text = $Reply }) ($seq++)
        $part.text = $Reply
        $frames += Frame 'response.content_part.done' ($address + @{ part = $part }) ($seq++)
        $item.content = @($part)
    }
    $item.status = 'completed'
    $frames += Frame 'response.output_item.done' @{ output_index = 0; item = $item } ($seq++)
    $response.status = 'completed'
    $response.output = @($item)
    $response.usage = @{ input_tokens = 1; output_tokens = 1; total_tokens = 2 }
    $frames += Frame 'response.completed' @{ response = $response } $seq
    Write-Http $Stream '200 OK' 'text/event-stream' $frames
}

function Invoke-Exchange($Client, $Id) {
    $stream = $Client.GetStream()
    $stream.ReadTimeout = 4000
    $stream.WriteTimeout = 4000
    $request = Read-Request $stream
    $body = $request.body
    if ($request.path -ceq 'GET /v1/models') {
        Write-Observation 'catalog' @{ requestId = $Id; model = $model }
        Write-Json $stream '200 OK' @{ object = 'list'; data = @(@{ id = $model; object = 'model'; owned_by = 'synthetic'; loaded_context_length = 32768 }) }
        return
    }
    if ($request.path -cne 'POST /v1/responses') {
        Write-Json $stream '404 Not Found' @{}
        return
    }
    if ($body.model -eq 42) {
        Write-Observation 'responses-probe' @{ requestId = $Id; status = 400 }
        Write-Json $stream '400 Bad Request' @{ error = @{ type = 'invalid_request_error'; param = 'model'; message = 'model must be a string' } }
        return
    }
    if ($body.model -cne $model -or $body.stream -ne $true) {
        Write-Observation 'request-rejected' @{ requestId = $Id }
        Write-Json $stream '400 Bad Request' @{ error = @{ type = 'invalid_request_error'; message = 'Expected the synthetic streaming model.' } }
        return
    }

    $last = $body.input | Select-Object -Last 1
    $stages = '(save|list-a|read-a|save-b|list-b|read-b-own|read-b)'
    if ($last.type -ceq 'function_call_output' -and $last.call_id -cmatch "^a36_$($Marker)_$stages$") {
        $stage = $Matches[1]
        $answer = if ($last.output -is [string]) { ConvertFrom-Json $last.output }
            else { ConvertFrom-Json (@($last.output | ForEach-Object text) -join [char]10) }
        $reply = "A36 verification $Marker $stage"
        if ($stage -ceq 'save' -and $answer.ok) { $state.savedId = $answer.result.id }
        if ($stage -ceq 'save-b' -and $answer.ok) { $state.controlId = $answer.result.id }
        if ($stage -ceq 'list-a' -and $answer.ok) {
            $state.discoveredId = ($answer.results | Where-Object title -CEQ "Result $Marker" | Select-Object -First 1).id
        }
        if ($stage -cin @('read-a', 'read-b-own') -and $answer.ok) { $reply += ": $($answer.result.content)" }
        Write-Observation 'tool-result' @{ requestId = $Id; stage = $stage; callId = $last.call_id; answer = $answer; reply = $reply }
        Write-Stream $stream $Id $reply $null
        return
    }

    $user = $body.input | Where-Object role -CEQ 'user' | Select-Object -Last 1
    $prompt = @($user.content | Where-Object type -CEQ 'input_text' | ForEach-Object text) -join [char]10
    if ($prompt -cnotmatch "(?m)^A36 $Marker $stages\r?$") {
        Write-Stream $stream $Id 'Synthetic provider ready.' $null
        return
    }
    $stage = $Matches[1]
    if ('missions_invoke' -cnotin @($body.tools | ForEach-Object name)) {
        Write-Observation 'missions-tool-missing' @{ requestId = $Id; stage = $stage }
        Write-Stream $stream $Id 'A36 Missions invocation unavailable.' $null
        return
    }
    $name, $arguments = switch ($stage) {
        'save' { 'missions_save_result'; @{ title = "Result $Marker"; content = "Synthetic result $Witness" } }
        'save-b' { 'missions_save_result'; @{ title = "Control $Marker"; content = "Control result $Witness" } }
        'read-a' { 'missions_read_result'; @{ id = $state.discoveredId } }
        'read-b-own' { 'missions_read_result'; @{ id = $state.controlId } }
        'read-b' { 'missions_read_result'; @{ id = $state.savedId } }
        default { 'missions_list_results'; @{} }
    }
    $call = @{ name = $name; arguments = $arguments; id = "a36_$($Marker)_$stage" }
    Write-Observation 'tool-call' @{ requestId = $Id; stage = $stage; callId = $call.id; prompt = $prompt; operation = $name }
    Write-Stream $stream $Id '' $call
}

if (Test-Path -LiteralPath $LogPath) { throw 'Use a new provider log in the synthetic scenario directory.' }
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$id = 0
try {
    $listener.Start()
    Write-Observation 'ready' @{ baseUrl = "http://127.0.0.1:$($listener.LocalEndpoint.Port)/v1"; model = $model }
    while ($true) {
        # Let Stop-Job interrupt an idle listener between requests.
        if (!$listener.Pending()) {
            Start-Sleep -Milliseconds 25
            continue
        }
        $client = $listener.AcceptTcpClient()
        try {
            Invoke-Exchange $client (++$id)
        } catch [IO.IOException] {
            Write-Observation 'transport-error' @{ requestId = $id }
        } finally {
            $client.Dispose()
        }
    }
} finally {
    $listener.Stop()
}
