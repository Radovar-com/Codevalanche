# -WhisperOnly leaves out the natural voice and the ONNX runtime, for a run that only transcribes.
param([switch]$VerifyOnly, [switch]$WhisperOnly)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows fixture preparer; see FN4-REPRO.md for Linux/macOS.' }
$reproCheckout = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$reproTools = Join-Path $reproCheckout '.fn4-tools'
function AbsoluteEnv([string]$Name) {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if (-not $value -or $value -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$))') { throw "Set an explicit absolute $Name." }
    [IO.Path]::GetFullPath($value)
}
function Scoped([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    if (-not $full.StartsWith($reproTools + [IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)) { throw 'Generated fixtures must stay inside this checkout/.fn4-tools.' }
    $ancestor = $full
    while ($ancestor) {
        if (Test-Path -LiteralPath $ancestor) {
            if ((Get-Item -LiteralPath $ancestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Fixture reparse points are refused.' }
        }
        $ancestor = [IO.Path]::GetDirectoryName($ancestor)
    }
    $full
}
function Digest([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Verify([string]$Path,[long]$Bytes,[string]$Sha) {
    $null = Scoped $Path
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf) -or (Get-Item -LiteralPath $Path).Length -ne $Bytes -or (Digest $Path) -ne $Sha.ToLowerInvariant()) { throw "Pinned fixture integrity check failed: $([IO.Path]::GetFileName($Path))" }
}
function Pinned([string]$Url,[string]$Path,[long]$Bytes,[string]$Sha) {
    $null = Scoped $Path
    if (Test-Path -LiteralPath $Path -PathType Leaf) { Verify $Path $Bytes $Sha; return }
    if ($VerifyOnly) { throw "Missing fixture in VerifyOnly: $([IO.Path]::GetFileName($Path))" }
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
    $part = Scoped ($Path + '.download-part')
    Invoke-WebRequest -Uri $Url -OutFile $part -TimeoutSec 600
    Verify $part $Bytes $Sha
    Move-Item -LiteralPath $part -Destination $Path
}
function EntryDigest($Entry) {
    $stream=$Entry.Open();$algorithm=[Security.Cryptography.SHA256]::Create()
    try { ([BitConverter]::ToString($algorithm.ComputeHash($stream))).Replace('-','').ToLowerInvariant() }
    finally { $stream.Dispose();$algorithm.Dispose() }
}
function ExtractEntry($Entry,[string]$Destination) {
    $null=Scoped $Destination
    $expected=EntryDigest $Entry
    if (Test-Path -LiteralPath $Destination -PathType Leaf) { Verify $Destination $Entry.Length $expected; return }
    if ($VerifyOnly) { throw "Missing extracted fixture in VerifyOnly: $([IO.Path]::GetFileName($Destination))" }
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Destination)) | Out-Null
    $inputStream=$Entry.Open();$outputStream=[IO.File]::Open($Destination,[IO.FileMode]::CreateNew)
    try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose();$inputStream.Dispose() }
    Verify $Destination $Entry.Length $expected
}
function WriteJson([string]$Path,$Value) {
    $null=Scoped $Path
    if (-not $VerifyOnly) { [IO.File]::WriteAllText($Path,($Value|ConvertTo-Json -Depth 12)+"`n",[Text.UTF8Encoding]::new($false)) }
}
$reproNode=AbsoluteEnv 'FN4_NODE_EXECUTABLE'
$reproCargoTarget=AbsoluteEnv 'CARGO_TARGET_DIR'
$reproTestRoot=Scoped (AbsoluteEnv 'FN4_TEST_ROOT')
if (-not (Test-Path -LiteralPath $reproNode -PathType Leaf)) { throw 'FN4_NODE_EXECUTABLE does not exist.' }
if ((& $reproNode --version).Trim() -ne 'v24.24.0') { throw 'FN4 requires the explicit Node v24.24.0 reference runtime.' }
if (-not $VerifyOnly) { [IO.Directory]::CreateDirectory($reproTestRoot)|Out-Null }
if (-not (Test-Path -LiteralPath $reproTestRoot -PathType Container)) { throw 'FN4_TEST_ROOT must exist in VerifyOnly.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$reproTmp=Scoped (Join-Path $reproTestRoot 'tmp')
if (-not $VerifyOnly) { [IO.Directory]::CreateDirectory($reproTmp)|Out-Null }
$env:TEMP=$reproTmp;$env:TMP=$reproTmp;$env:TMPDIR=$reproTmp
$env:NODE_ENV='test'
$env:CODEVALANCHE_WORKSPACE_GIT_INIT='0'
$env:CODEVALANCHE_DESKTOP_USER_DATA_DIR=Join-Path $reproTestRoot 'reference-user'
$env:CODEVALANCHE_WORKSPACE_ROOT=Join-Path $reproTestRoot 'reference-workspaces'
$env:CODEVALANCHE_DESKTOP_USAGE_STORE_PATH=Join-Path $reproTestRoot 'reference-usage.json'
$reproCatalog=Get-Content -LiteralPath (Join-Path $reproCheckout 'desktop/native/rust/codevalanche-conversations/src/voice/catalog.json') -Raw|ConvertFrom-Json
if (-not $WhisperOnly) {
$reproRevision='aafc6e32416a594460b32413efc49d7fe4ce6d46'
$env:FN4_VOICE_ASSETS=Scoped (Join-Path $reproTools "voice-assets/$reproRevision")
if (@($reproCatalog.assets).Count -ne 11) { throw 'Expected the pinned eleven-asset ONNX/preprocessing catalog.' }
if (-not $VerifyOnly) { & (Join-Path $PSScriptRoot 'fn4-download-assets.ps1') -DestinationRoot $env:FN4_VOICE_ASSETS }
foreach($asset in $reproCatalog.assets) { Verify (Scoped (Join-Path $env:FN4_VOICE_ASSETS $asset.relativePath)) $asset.bytes $asset.sha256 }

$reproDescriptor=Get-Content -LiteralPath (Join-Path $reproCheckout 'desktop/native/runtime/onnxruntime.package.json') -Raw|ConvertFrom-Json
$reproOrt=@($reproDescriptor.artifacts|Where-Object target -eq 'x86_64-pc-windows-msvc')
if ($reproDescriptor.version -ne '1.30.0' -or $reproOrt.Count -ne 1 -or $reproOrt[0].archiveSha256 -ne 'c6ba983baf5681af108599675d2a89c2d145512d02de28aed0bff177cd0ba949') { throw 'Unexpected official ORT descriptor identity.' }
$reproOrt=$reproOrt[0]
$env:FN4_ORT_ARCHIVE=Scoped (Join-Path $reproTools 'onnxruntime-official/onnxruntime-win-x64-1.30.0.zip')
Pinned $reproOrt.url $env:FN4_ORT_ARCHIVE $reproOrt.archiveBytes $reproOrt.archiveSha256
$env:FN4_ORT_PACKAGE_ROOT=Scoped (Join-Path $reproTools ('onnxruntime-official/'+$reproOrt.archiveRoot))
$zip=[IO.Compression.ZipFile]::OpenRead($env:FN4_ORT_ARCHIVE)
try {
    foreach($item in $reproOrt.payload) {
        $entry=$zip.GetEntry($reproOrt.archiveRoot+'/'+$item.path)
        if (-not $entry) { throw 'Official ORT archive payload is missing.' }
        $destination=Scoped (Join-Path $env:FN4_ORT_PACKAGE_ROOT $item.path)
        ExtractEntry $entry $destination
        Verify $destination $item.bytes $item.sha256
    }
    foreach($name in @('LICENSE','ThirdPartyNotices.txt')) {
        $entry=$zip.GetEntry($reproOrt.archiveRoot+'/'+$name)
        if (-not $entry) { throw 'Official ORT licensing payload is missing.' }
        ExtractEntry $entry (Scoped (Join-Path $env:FN4_ORT_PACKAGE_ROOT $name))
    }
} finally { $zip.Dispose() }
$env:FN4_ORT_LIBRARY=Scoped (Join-Path $env:FN4_ORT_PACKAGE_ROOT $reproOrt.library)
}

$reproWhisperRoot=Scoped (Join-Path $reproTools 'whisper-official')
$reproWhisperArchive=Scoped (Join-Path $reproWhisperRoot 'whisper-bin-x64-v1.9.2.zip')
$reproWhisperUrl='https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip'
$reproWhisperSha='49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a'
Pinned $reproWhisperUrl $reproWhisperArchive 8194445 $reproWhisperSha
$zip=[IO.Compression.ZipFile]::OpenRead($reproWhisperArchive)
try {
    $servers=@($zip.Entries|Where-Object Name -eq 'whisper-server.exe')
    if ($servers.Count -ne 1) { throw 'Expected one official whisper-server executable.' }
    $prefix=$servers[0].FullName.Substring(0,$servers[0].FullName.Length-$servers[0].Name.Length)
    $package=Scoped (Join-Path (Join-Path $reproWhisperRoot 'payload') $prefix)
    $files=[ordered]@{}
    foreach($entry in $zip.Entries) {
        if ($entry.FullName -ne $prefix+$entry.Name) { continue }
        if ($entry.Name -eq 'whisper-server.exe' -or $entry.Name -in @('whisper.dll','ggml.dll','ggml-base.dll','SDL2.dll') -or $entry.Name -like 'ggml-cpu-*.dll') {
            ExtractEntry $entry (Scoped (Join-Path $package $entry.Name))
            $files[$entry.Name]=EntryDigest $entry
        }
    }
    $exe=Scoped (Join-Path $package 'whisper-server.exe')
    if ($files['whisper-server.exe'] -ne '9e581a4a2b7bd5aec0993f5794fea3d65af2d7f5921cf51c2a4e4b5a3a464d89') { throw 'Unexpected official whisper-server identity.' }
    $manifestPath=Scoped (Join-Path $package 'codevalanche-whisper-package.json')
    if ($VerifyOnly) {
        $manifest=Get-Content -LiteralPath $manifestPath -Raw|ConvertFrom-Json
        if ($manifest.schema -ne 'codevalanche.whisper-server.package@1' -or $manifest.exeSha256 -ne $files['whisper-server.exe']) { throw 'Whisper package manifest mismatch.' }
        foreach($name in $files.Keys) { if ($manifest.files.$name -ne $files[$name]) { throw 'Whisper manifest payload mismatch.' } }
        foreach($property in $manifest.files.PSObject.Properties) {
            $name=$property.Name
            if ($name -ne [IO.Path]::GetFileName($name) -or $name -in @('.','..')) { throw 'Whisper manifest names must be plain files.' }
            $entry=$zip.GetEntry($prefix+$name)
            if (-not $entry -or $property.Value -ne (EntryDigest $entry)) { throw 'Whisper manifest differs from the pinned archive.' }
            Verify (Scoped (Join-Path $package $name)) $entry.Length $property.Value
        }
    } else { WriteJson $manifestPath ([ordered]@{schema='codevalanche.whisper-server.package@1';exeFile='whisper-server.exe';exeSha256=$files['whisper-server.exe'];files=$files;upstream='ggml-org/whisper.cpp';version='1.9.2';archiveSha256=$reproWhisperSha}) }
} finally { $zip.Dispose() }
$model=@($reproCatalog.variants|Where-Object id -eq 'whisper-small-q5')
if ($model.Count -ne 1 -or $model[0].sizeBytes -ne 190085487 -or $model[0].sha256 -ne 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb') { throw 'Unexpected pinned small-q5 catalog identity.' }
$model=$model[0]
$modelStore=Scoped (Join-Path $reproWhisperRoot 'models')
$modelPath=Scoped (Join-Path (Join-Path $modelStore $model.id) $model.file)
Pinned ('https://huggingface.co/'+$model.repo+'/resolve/main/'+$model.file) $modelPath $model.sizeBytes $model.sha256
$fsutil=Join-Path ([Environment]::GetFolderPath('System')) 'fsutil.exe'
$links=@(& $fsutil hardlink list $modelPath 2>$null|Where-Object { $_.Trim() })
if ($LASTEXITCODE -ne 0 -or $links.Count -ne 1) { throw 'The verified model must have one directory entry; native containment rejects hard links.' }
$modelReceipt=Scoped (Join-Path ([IO.Path]::GetDirectoryName($modelPath)) 'model.json')
WriteJson $modelReceipt ([ordered]@{format='codevalanche-voice-model-receipt/v1';modelId=$model.id;repo=$model.repo;file=$model.file;sizeBytes=$model.sizeBytes;sha256=$model.sha256;installedAt=[DateTime]::UtcNow.ToString('o')})
if ($VerifyOnly) {
    $installed=Get-Content -LiteralPath $modelReceipt -Raw|ConvertFrom-Json
    if ($installed.format -ne 'codevalanche-voice-model-receipt/v1' -or $installed.modelId -ne $model.id -or $installed.repo -ne $model.repo -or $installed.file -ne $model.file -or $installed.sizeBytes -ne $model.sizeBytes -or $installed.sha256 -ne $model.sha256) { throw 'Whisper model-store receipt mismatch.' }
}
$env:FN4_WHISPER_TEST_RECEIPT=Scoped (Join-Path $reproTools 'whisper-test-receipt.json')
WriteJson $env:FN4_WHISPER_TEST_RECEIPT ([ordered]@{version='1.9.2';archiveUrl=$reproWhisperUrl;archiveSha256=$reproWhisperSha;exe=$exe;manifest=$manifestPath;model=$modelPath;modelId=$model.id;modelBytes=$model.sizeBytes;modelSha256=$model.sha256;modelStoreRoot=$modelStore})
if ($VerifyOnly) {
    $receipt=Get-Content -LiteralPath $env:FN4_WHISPER_TEST_RECEIPT -Raw|ConvertFrom-Json
    if ($receipt.model -ne $modelPath -or $receipt.modelSha256 -ne $model.sha256 -or $receipt.exe -ne $exe -or $receipt.manifest -ne $manifestPath -or $receipt.modelStoreRoot -ne $modelStore -or $receipt.archiveSha256 -ne $reproWhisperSha) { throw 'Whisper test receipt differs from verified local fixtures.' }
}
if (-not $env:FN4_CORPUS_KEEP_DIR) { $env:FN4_CORPUS_KEEP_DIR=Join-Path $reproTestRoot 'voice-corpus' }
$env:FN4_CORPUS_KEEP_DIR=Scoped $env:FN4_CORPUS_KEEP_DIR
$env:FN4_CORPUS_MANIFEST=Join-Path $env:FN4_CORPUS_KEEP_DIR 'manifest.json'
$env:FN4_VOICE_PROOF_PATH=Join-Path $reproTestRoot ('voice-inference-reproduction-'+[Guid]::NewGuid().ToString()+'.json')
if ($env:FN4_REFERENCE_ORT_LIBRARY) { $null=AbsoluteEnv 'FN4_REFERENCE_ORT_LIBRARY' }
[ordered]@{verifyOnly=[bool]$VerifyOnly;whisperOnly=[bool]$WhisperOnly;onnxAssets=$(if ($WhisperOnly) {0} else {11});ortArchiveSha256=$(if (-not $WhisperOnly) {$reproOrt.archiveSha256});ortRuntimeSha256=$(if (-not $WhisperOnly) {$reproOrt.payload[0].sha256});whisperArchiveSha256=$reproWhisperSha;whisperModelSha256=$model.sha256;modelSingleLink=$true;microphoneCapturePerformed=$false}|ConvertTo-Json -Compress
