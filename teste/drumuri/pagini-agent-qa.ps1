param(
    [Parameter(Mandatory)][ValidateSet('Status', 'Login', 'Smoke')][string]$Action,
    [ValidateSet('codex', 'claude', 'both', 'acp', 'acpconfig', 'antigravity')][string]$Agent = 'both',
    [string]$Label = 'candidat pagini',
    [ValidateSet(0, 1)][int]$Etapa = 0,
    [string]$AcpConnectionId,
    [string]$Candidate,
    [string]$Results,
    [Parameter(Mandatory)][string]$QaRoot
)
$ErrorActionPreference = 'Stop'
$roamingRoot = [IO.Path]::GetFullPath($QaRoot)
if ($roamingRoot.StartsWith('\\') -or ($roamingRoot -split '[\\/]' | Where-Object { $_ -in @('creator-desktop', '.claude', '.codex') })) {
    throw 'Foloseste un director dedicat benzilor de test.'
}
$lanes = @{ codex = 1; claude = 2; acp = 3; acpconfig = 3; antigravity = 4 }
$isAcp = $Agent -in @('acp', 'acpconfig', 'antigravity')
if ($isAcp -and ($Etapa -ne 1 -or $Action -ne 'Smoke')) { throw 'Probele ACP si Antigravity se lanseaza doar cu -Etapa 1 -Action Smoke, pe conexiuni deja configurate in QA.' }
$agents = if ($Agent -eq 'both') { @('codex', 'claude') } else { @($Agent) }
if ($Action -eq 'Login' -and $Agent -eq 'both') { throw 'Alege un singur agent pentru autentificare.' }
if ($Action -eq 'Smoke' -and (!$Candidate -or !$Results)) { throw 'Pentru Smoke sunt necesare -Candidate si -Results.' }

function Ensure-DirectFolder([string]$Folder) {
    if ([IO.File]::GetAttributes($Folder) -band [IO.FileAttributes]::ReparsePoint) {
        throw "Directorul QA este redirectionat: $Folder"
    }
}

function Find-OfficialCli([string]$Name) {
    if ($Name -eq 'codex') {
        $package = Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($package) {
            $exe = Join-Path $package.InstallLocation 'app/resources/codex.exe'
            if (Test-Path -LiteralPath $exe -PathType Leaf) { return $exe }
        }
    } else {
        $exe = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.local/bin/claude.exe'
        if (Test-Path -LiteralPath $exe -PathType Leaf) { return $exe }
    }
    return (Get-Command "$Name.exe" -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
}

$failed = $false
if ($Action -eq 'Smoke') {
    if (!$isAcp) {
        $dirs = @((Split-Path -Parent (Find-OfficialCli 'codex')), (Split-Path -Parent (Find-OfficialCli 'claude')))
        $env:Path = (($dirs + $env:Path) -join ';')
    }
    $node = Join-Path $env:ProgramFiles 'nodejs/node.exe'
    if (!(Test-Path -LiteralPath $node -PathType Leaf)) {
        $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    }
}
for ($ancestor = [IO.DirectoryInfo]::new($roamingRoot); $null -ne $ancestor; $ancestor = $ancestor.Parent) {
    if ($ancestor.Exists) { Ensure-DirectFolder $ancestor.FullName }
}
[void][IO.Directory]::CreateDirectory($roamingRoot)
foreach ($name in $agents) {
    $lane = $lanes[$name]
    $profile = Join-Path $roamingRoot "creator-desktop-test-$lane"
    $qaHome = Join-Path $profile 'agent-home'
    $windowsHome = Join-Path $profile 'qa-windows-home'
    $appData = Join-Path $windowsHome 'AppData'
    $local = Join-Path $appData 'Local'
    $roaming = Join-Path $appData 'Roaming'
    $temp = Join-Path $local 'Temp'
    $codexDir = Join-Path $qaHome '.codex'
    $claudeDir = Join-Path $qaHome '.claude'
    Ensure-DirectFolder $roamingRoot
    foreach ($folder in @($profile, $qaHome, $windowsHome, $appData, $local, $roaming, $temp, $codexDir, $claudeDir)) {
        if (!(Test-Path -LiteralPath $folder)) { [void][IO.Directory]::CreateDirectory($folder) }
        Ensure-DirectFolder $folder
    }
    if ($Action -eq 'Smoke') {
        $repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
        $env:STACHETA_EXE = (Resolve-Path -LiteralPath $Candidate).Path
        $env:STACHETA_REZULTATE = Join-Path ([IO.Path]::GetFullPath($Results)) $name
        $env:STACHETA_APPDATA = $roamingRoot
        $env:STACHETA_QA_PREPARED_LANE = "$lane"
        $env:STACHETA_FEREASTRA = if ($name -in @('antigravity', 'acpconfig')) { 'vizibila' } else { 'deoparte' }
        $env:STACHETA_PAGINI_ETAPA = "$Etapa"
        $env:STACHETA_PAGINI_ACP = if ($isAcp) { $name } else { '' }
        $env:STACHETA_PAGINI_CONEXIUNE = $AcpConnectionId
        if (Test-Path -LiteralPath $env:STACHETA_REZULTATE) { throw 'Alege un director nou de rezultate.' }
        [void][IO.Directory]::CreateDirectory($env:STACHETA_REZULTATE)
        Push-Location -LiteralPath $repo
        try {
            $suite = if ($name -eq 'acpconfig') { 'pagini-agent-acp-configurare.spec.ts' } elseif ($isAcp) { 'pagini-agent-acp.spec.ts' } else { 'pagini-agent-etapa0.spec.ts' }
            & $node node_modules/@playwright/test/cli.js test -c teste/drumuri/playwright.config.ts $suite --workers=1 --grep $name
            if ($LASTEXITCODE -ne 0) { $failed = $true }
            & $node teste/drumuri/rezultat.mjs $env:STACHETA_REZULTATE "$Label, etapa $Etapa" --candidat
            if ($LASTEXITCODE -ne 0) { $failed = $true }
        } finally { Pop-Location }
        continue
    }

    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Find-OfficialCli $name
    $start.WorkingDirectory = $qaHome
    $start.UseShellExecute = $false
    $start.EnvironmentVariables.Clear()
    foreach ($key in @('SYSTEMROOT','WINDIR','COMSPEC','PROCESSOR_ARCHITECTURE','SYSTEMDRIVE','ProgramFiles','ProgramFiles(x86)','ProgramW6432')) {
        $value = [Environment]::GetEnvironmentVariable($key)
        if ($value) { $start.EnvironmentVariables[$key] = $value }
    }
    $childEnv = @{ HOME=$qaHome; USERPROFILE=$windowsHome; LOCALAPPDATA=$local; APPDATA=$roaming; CODEX_HOME=$codexDir; CLAUDE_CONFIG_DIR=$claudeDir;
        TEMP=$temp; TMP=$temp; PATH="$env:SystemRoot\System32;$env:SystemRoot"; DISABLE_TELEMETRY='1'; DISABLE_ERROR_REPORTING='1' }
    foreach ($entry in $childEnv.GetEnumerator()) { $start.EnvironmentVariables[$entry.Key]=$entry.Value }
    if ($Action -eq 'Login') {
        $start.Arguments = if ($name -eq 'codex') { 'login --device-auth' } else { 'auth login' }
        $process = [Diagnostics.Process]::Start($start)
        $process.WaitForExit()
        exit $process.ExitCode
    }
    $start.Arguments = if ($name -eq 'codex') { 'login status' } else { 'auth status' }
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.CreateNoWindow = $true
    $process = [Diagnostics.Process]::Start($start)
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(30000)
    if (!$finished) { $process.Kill(); $process.WaitForExit() }
    $joined = $stdout.Result + ' ' + $stderr.Result
    $observation = 'unknown'
    if ($name -eq 'claude') {
        try {
            $payload = ConvertFrom-Json -InputObject $stdout.Result -ErrorAction Stop
            if ($payload.loggedIn -is [bool]) { $observation = if ($payload.loggedIn) { 'authenticated' } else { 'unauthenticated' } }
        } catch { }
    } elseif ($joined -match 'not (logged in|signed in|authenticated)') { $observation = 'unauthenticated' }
    elseif ($joined -match 'logged in (using|with)') { $observation = 'authenticated' }
    [PSCustomObject]@{ agent=$name; qaLane=$lane; observation=$observation; exitCode=$process.ExitCode; timedOut=(!$finished) }
}
if ($failed) { exit 1 }
