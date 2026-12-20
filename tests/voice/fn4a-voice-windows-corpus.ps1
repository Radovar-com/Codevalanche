$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$output = $env:FN4A_CORPUS_OUT
if (-not [System.IO.Path]::IsPathRooted($output)) { throw 'FN4A_CORPUS_OUT must be absolute' }
[System.IO.Directory]::CreateDirectory($output) | Out-Null
$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
$rows = @()
try {
    $voices = @($synth.GetInstalledVoices() | Where-Object Enabled)
    if ($voices.Count -eq 0) { throw 'No Windows speech voices installed' }
    $phrases = @(
        @{ language = 'ro'; text = 'Mâine dimineață, Ștefan și Țicu testează vocea în Helsinki.' },
        @{ language = 'en'; text = 'Tomorrow morning we will test the local voice engine.' }
    )
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $index = 0
    foreach ($voice in $voices) {
        $synth.SelectVoice($voice.VoiceInfo.Name)
        foreach ($phrase in $phrases) {
            $name = "windows-$index-$($phrase.language)"
            $file = [System.IO.Path]::Combine($output, "$name.wav")
            $synth.SetOutputToWaveFile($file, $format)
            $synth.Speak($phrase.text)
            $synth.SetOutputToNull()
            $rows += @{ name = $name; wav = $file; language = $phrase.language; reference = $phrase.text; engine = 'Windows System.Speech'; voice = $voice.VoiceInfo.Name; voiceCulture = $voice.VoiceInfo.Culture.Name; sampleRate = 16000 }
        }
        $index++
    }
} finally { $synth.Dispose() }
ConvertTo-Json -InputObject @($rows) -Depth 5 -Compress
