#requires -Version 5.1
param(
    [Parameter(Mandatory)][string]$Tag,
    [Parameter(Mandatory)][string]$LogPath,
    [Parameter(Mandatory)][string]$ReleasePath
)

$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$model = 'f6-synthetic-provider'
$marker = "P16AFTER$Tag"
$prompt = "P16-$Tag. Continue with a synthetic answer."
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$heldClient = $null
$requestId = 0

function Write-Receipt($Kind, $Fields) {
    $receipt = @{ kind = $Kind; source = 'synthetic-provider'; atUtc = [DateTimeOffset]::UtcNow.ToString('o') } + $Fields
    [IO.File]::AppendAllText($LogPath, (($receipt | ConvertTo-Json -Compress) + "`n"), $utf8)
}
function Write-Wire($Stream, [string]$Text) {
    $bytes = $utf8.GetBytes($Text)
    $Stream.Write($bytes, 0, $bytes.Length)
}
function Write-JsonReply($Stream, $Status, $Data) {
    Write-Wire $Stream "HTTP/1.1 $Status`r`nContent-Type: application/json`r`nConnection: close`r`n`r`n$($Data | ConvertTo-Json -Compress -Depth 8)"
}
function Read-HttpLine($Stream) {
    $line = [Text.StringBuilder]::new()
    for ($i = 0; $i -lt 16384; $i++) {
        $next = $Stream.ReadByte()
        if ($next -lt 0) { throw [IO.EndOfStreamException]::new() }
        if ($next -eq 10) { return $line.ToString().TrimEnd([char]13) }
        [void]$line.Append([char]$next)
    }
    throw [IO.InvalidDataException]::new('Request line exceeds the fixture limit.')
}
function Format-Frame($Type, $Data, [int]$Sequence) {
    "event: $Type`ndata: " + ((@{ type = $Type; sequence_number = $Sequence } + $Data) | ConvertTo-Json -Compress -Depth 12) + "`n`n"
}

try {
    $listener.Start()
    Write-Receipt 'ready' @{ baseUrl = "http://127.0.0.1:$($listener.LocalEndpoint.Port)/v1"; model = $model }
    while ($true) {
        if ($heldClient) {
            if (!$sentDelta -and (Test-Path -LiteralPath $ReleasePath -PathType Leaf)) {
                Write-Wire ($heldClient.GetStream()) $deltaFrame
                Write-Receipt 'response-delta' @{ requestId = $heldId; attempt = $Tag; reply = $marker }
                $sentDelta = $true
            }
            if ($sentDelta -and (Test-Path -LiteralPath "$ReleasePath.complete" -PathType Leaf)) {
                Write-Wire ($heldClient.GetStream()) $releaseFrames
                Write-Receipt 'response-completed' @{ requestId = $heldId; attempt = $Tag; reply = $marker }
                $heldClient.Dispose()
                $heldClient = $null
            }
        }
        if (!$listener.Pending()) { Start-Sleep -Milliseconds 50; continue }
        $client = $listener.AcceptTcpClient()
        $requestId++
        try {
            $stream = $client.GetStream()
            $stream.ReadTimeout = 3000
            $stream.WriteTimeout = 3000
            $request = (Read-HttpLine $stream) -split ' ', 3
            $length = 0
            for ($header = Read-HttpLine $stream; $header; $header = Read-HttpLine $stream) {
                if ($header -match '^Content-Length:\s*(\d+)$') { $length = [int]$Matches[1] }
            }
            if ($length -gt 8388608) { throw [IO.InvalidDataException]::new('Request exceeds the fixture limit.') }
            if ($request[0] -ceq 'GET' -and $request[1] -ceq '/v1/models') {
                Write-Receipt 'catalog' @{ requestId = $requestId; model = $model }
                Write-JsonReply $stream '200 OK' @{ object = 'list'; data = @(@{ id = $model; object = 'model'; owned_by = 'p16'; loaded_context_length = 32768 }) }
                continue
            }
            $body = [byte[]]::new($length)
            for ($offset = 0; $offset -lt $length; $offset += $count) {
                $count = $stream.Read($body, $offset, $length - $offset)
                if ($count -eq 0) { throw [IO.EndOfStreamException]::new() }
            }
            $route = "$($request[0]) $(($request[1] -split '\?', 2)[0])"
            if ($request[0] -cne 'POST' -or $request[1] -cne '/v1/responses') {
                Write-Receipt 'route-unavailable' @{ requestId = $requestId; route = $route }
                Write-JsonReply $stream '404 Not Found' @{}
                continue
            }
            $inputData = ConvertFrom-Json -InputObject ($utf8.GetString($body))
            if ($inputData.model -is [int] -and $inputData.model -eq 42) {
                Write-Receipt 'responses-probe' @{ requestId = $requestId; status = 400 }
                Write-JsonReply $stream '400 Bad Request' @{ error = @{ message = 'Expected the fixture model'; param = 'model'; type = 'invalid_request_error' } }
                continue
            }
            $texts = @($inputData.input | Where-Object role -CEQ 'user' | ForEach-Object { $_.content } |
                Where-Object type -CEQ 'input_text' | ForEach-Object { $_.text })
            $modelMatches = $inputData.model -is [string] -and $inputData.model -ceq $model
            $streamRequested = $inputData.stream -is [bool] -and $inputData.stream
            $promptMatches = $prompt -cin $texts
            $alreadyHeld = [bool]$heldClient
            $releaseExists = Test-Path -LiteralPath $ReleasePath
            if (!$modelMatches -or !$streamRequested -or !$promptMatches -or $alreadyHeld -or $releaseExists) {
                Write-Receipt 'response-rejected' @{
                    requestId = $requestId; route = $route; modelMatches = $modelMatches; streamRequested = $streamRequested
                    promptMatches = $promptMatches; alreadyHeld = $alreadyHeld; releaseExists = $releaseExists
                }
                Write-JsonReply $stream '400 Bad Request' @{ error = @{ message = 'Expected one P1-6 prompt before release.' } }
                continue
            }
            $response = @{ id = "resp_p16_$Tag"; object = 'response'; created_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
                status = 'in_progress'; model = $model; output = @() }
            $item = @{ id = "msg_p16_$Tag"; type = 'message'; role = 'assistant'; status = 'in_progress'; phase = 'final_answer'; content = @() }
            $part = @{ type = 'output_text'; text = ''; annotations = @() }
            $address = @{ item_id = $item.id; output_index = 0; content_index = 0 }
            $initial = (Format-Frame 'response.created' @{ response = $response } 0) +
                (Format-Frame 'response.in_progress' @{ response = $response } 1) +
                (Format-Frame 'response.output_item.added' @{ output_index = 0; item = $item } 2) +
                (Format-Frame 'response.content_part.added' ($address + @{ part = $part }) 3)
            $deltaFrame = Format-Frame 'response.output_text.delta' ($address + @{ delta = $marker }) 4
            $releaseFrames = Format-Frame 'response.output_text.done' ($address + @{ text = $marker }) 5
            $part.text = $marker
            $releaseFrames += Format-Frame 'response.content_part.done' ($address + @{ part = $part }) 6
            $item.status = 'completed'
            $item.content = @($part)
            $releaseFrames += Format-Frame 'response.output_item.done' @{ output_index = 0; item = $item } 7
            $response.status = 'completed'
            $response.output = @($item)
            $response.usage = @{ input_tokens = 1; output_tokens = 1; total_tokens = 2 }
            $releaseFrames += Format-Frame 'response.completed' @{ response = $response } 8
            Write-Wire $stream "HTTP/1.1 200 OK`r`nContent-Type: text/event-stream`r`nConnection: close`r`n`r`n$initial"
            Write-Receipt 'response-held' @{ requestId = $requestId; attempt = $Tag; route = $route }
            $heldId = $requestId
            $sentDelta = $false
            $heldClient = $client
            $client = $null
        } catch [IO.IOException] {
            Write-Receipt 'transport-error' @{ requestId = $requestId; message = $_.Exception.Message }
        } finally {
            if ($client) { $client.Dispose() }
        }
    }
} finally {
    if ($heldClient) { $heldClient.Dispose() }
    $listener.Stop()
}
