#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$LogPath,
    [Parameter(Mandatory)][string]$ProofDirectory,
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9-]+$')][string]$Attempt
)

$ErrorActionPreference = 'Stop'
$model = 'p210-synthetic-provider'
$utf8 = [Text.UTF8Encoding]::new($false, $true)

function Write-Observation($Kind, $Fields) {
    $row = @{ kind = $Kind; atMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); source = 'synthetic-provider' } + $Fields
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

function Write-Stream($Stream, $Id, $Reply, $Tool, $CallId, $Arguments) {
    $response = @{
        id = "resp_p210_$Id"; object = 'response'; created_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        status = 'in_progress'; model = $model; output = @()
    }
    $frames = Frame 'response.created' @{ response = $response } 0
    $frames += Frame 'response.in_progress' @{ response = $response } 1
    $seq = 2
    if ($Tool) {
        $arguments = $Arguments | ConvertTo-Json -Depth 8 -Compress
        $item = @{
            type = 'function_call'; id = "callitem_$Id"; call_id = $CallId; name = $Tool.name
            arguments = ''; status = 'in_progress'
        }
        if ($Tool.namespace) { $item.namespace = $Tool.namespace }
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

function Find-P210Tool($Tools, [string[]]$Names) {
    foreach ($tool in $Tools) {
        if ($tool.name -cin $Names) { return @{ name = $tool.name; schema = $tool.parameters } }
        if ($tool.type -ceq 'namespace') {
            foreach ($member in $tool.tools) {
                if ($member.name -cin $Names) {
                    return @{ name = $member.name; schema = $member.parameters; namespace = $tool.name }
                }
            }
        }
    }
}

function Get-P210ReturnedSource($Output) {
    try {
        $result = $Output
        if ($result -is [array]) { $result = ($result | Select-Object -First 1).text }
        if ($result -is [string]) { $result = ConvertFrom-Json $result }
        if ($result.structuredContent) { $result = $result.structuredContent }
        if (!$result.agents -and $result.content) {
            $result = ConvertFrom-Json ($result.content | Select-Object -First 1).text
        }
        $agent = $result.agents | Select-Object -First 1
        @{ agentId = $agent.id; conversationId = $agent.conversationId; title = $agent.title; provenance = $agent.worktreeSource; ok = $result.ok; error = $result.error; state = $agent.state }
    } catch {
        @{ error = 'Tool output did not contain readable Missions JSON.' }
    }
}

function Get-P210FirstCommand($Output) {
    $text = if ($Output -is [array]) { ($Output | ForEach-Object text) -join [char]10 } else { [string]$Output }
    $match = [regex]::Match($text, '(?m)^P210-WITNESS (\{[^\r\n]*\})\r?$')
    if ($match.Success) { ConvertFrom-Json $match.Groups[1].Value }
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
    if ($request.path -cne 'POST /v1/responses') { Write-Json $stream '404 Not Found' @{}; return }
    if ($body.model -is [int] -and $body.model -eq 42) {
        Write-Observation 'responses-probe' @{ requestId = $Id; status = 400 }
        Write-Json $stream '400 Bad Request' @{ error = @{ type = 'invalid_request_error'; param = 'model'; message = 'model must be a string' } }
        return
    }
    if ($body.model -cne $model -or $body.stream -ne $true) {
        Write-Json $stream '400 Bad Request' @{ error = @{ type = 'invalid_request_error'; message = 'Expected the synthetic streaming model.' } }
        return
    }

    $message = $body.input | Where-Object role -CEQ 'user' | Select-Object -Last 1
    $prompt = @($message.content | Where-Object type -CEQ 'input_text' | ForEach-Object text) -join [char]10
    if ($message.content -is [string]) { $prompt = $message.content }
    $last = $body.input | Select-Object -Last 1
    if ($last.type -ceq 'function_call_output' -and $last.call_id -cmatch '^p210_mission_(commit-clean|commit|local)$') {
        $mode = $Matches[1]
        $report = Get-P210ReturnedSource $last.output
        Write-Observation 'missions-result' (@{ requestId = $Id; mode = $mode } + $report)
        $reply = if ($report.provenance) {
            "P2-10 source $mode | $($report.provenance.repository) | $($report.provenance.branch) | $($report.provenance.commit) | Local changes: $($report.provenance.hasLocalChanges)"
        } else { "P2-10 source $mode was not reported." }
        Write-Stream $stream $Id $reply
    } elseif ($last.type -ceq 'function_call_output' -and $last.call_id -cmatch '^p210_shell_(commit-clean|commit|local)$') {
        Write-Observation 'first-shell-result' @{ requestId = $Id; mode = $Matches[1]; attempt = $Attempt; witness = Get-P210FirstCommand $last.output }
        Write-Stream $stream $Id 'The first-command observation finished.'
    } elseif ($prompt -cmatch "\bP2-10-COORDINATOR $([regex]::Escape($Attempt))\b") {
        $tool = Find-P210Tool $body.tools @('missions_invoke')
        Write-Observation 'coordinator-proven' @{ requestId = $Id; attempt = $Attempt; missionsOffered = [bool]$tool }
        Write-Stream $stream $Id 'Coordinator fixture observed.'
    } elseif ($prompt -cmatch "\bP2-10 $([regex]::Escape($Attempt)) (commit-clean|commit|local)\b") {
        $mode = $Matches[1]
        $tool = Find-P210Tool $body.tools @('missions_invoke')
        if (!$tool) {
            Write-Observation 'missions-tool-missing' @{ requestId = $Id; mode = $mode }
            Write-Stream $stream $Id 'The native Missions invocation tool was unavailable.'
            return
        }
        $sourceMode = if ($mode -ceq 'local') { 'local' } else { 'commit' }
        $agent = @{ title = "P2-10-$mode-$Attempt"; isolation = 'worktree'; worktreeSource = $sourceMode
            instructions = "P2-10-WORKER $Attempt $mode. Run the fixture as your first shell command in the assigned folder." }
        Write-Observation 'delegate' @{ requestId = $Id; mode = $mode; attempt = $Attempt; title = "P2-10-$mode-$Attempt"; tool = $tool.name }
        Write-Stream $stream $Id '' $tool "p210_mission_$mode" @{ name = 'missions_start_agents'; arguments = @{ agents = @($agent) } }
    } elseif ($prompt -cmatch "\bP2-10-WORKER $([regex]::Escape($Attempt)) (commit-clean|commit|local)\b") {
        $mode = $Matches[1]
        $tool = Find-P210Tool $body.tools @('shell_command', 'exec_command')
        $probe = Join-Path $ProofDirectory "p2-10-first-$mode.ps1"
        if (!$tool -or !(Test-Path -LiteralPath $probe -PathType Leaf)) {
            Write-Observation 'first-shell-prerequisite-missing' @{ requestId = $Id; mode = $mode; shellOffered = [bool]$tool }
            Write-Stream $stream $Id 'The native shell or the synthetic probe was unavailable.'
            return
        }
        $key = if ($tool.name -ceq 'exec_command') { 'cmd' } else { 'command' }
        $arguments = @{}
        $arguments[$key] = 'powershell.exe -NoProfile -File "' + $probe + '"'
        Write-Observation 'first-shell-call' @{ requestId = $Id; mode = $mode; attempt = $Attempt; title = "P2-10-$mode-$Attempt"; tool = $tool.name }
        Write-Stream $stream $Id '' $tool "p210_shell_$mode" $arguments
    } else {
        Write-Stream $stream $Id 'Synthetic update observed.'
    }
}

$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$sequence = 0
try {
    $listener.Start()
    Write-Observation 'ready' @{ baseUrl = "http://127.0.0.1:$($listener.LocalEndpoint.Port)/v1"; model = $model }
    while ($true) {
        if (!$listener.Pending()) {
            Start-Sleep -Milliseconds 25
            continue
        }
        $client = $listener.AcceptTcpClient()
        try {
            $sequence++
            Invoke-Exchange $client $sequence
        } catch [IO.IOException] {
            Write-Observation 'transport-error' @{ requestId = $sequence }
        } finally {
            $client.Dispose()
        }
    }
} finally {
    $listener.Stop()
}
