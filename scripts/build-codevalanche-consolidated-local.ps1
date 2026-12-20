# Full, source-bound local Windows installer. Never publishes or installs.
#
# APP-03: this is the OWNER's build, so it names the dev channel explicitly (the
# one explicit switch to the dev feed; owner-fast calls it without arguments).
# The build script itself defaults to stable. A public installer built through
# this hardened path passes -Channel stable.
[CmdletBinding()]
param([ValidateSet('dev','stable')][string]$Channel = 'dev')
$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$node = Join-Path $repoRoot 'scratchpad/consolidated-node-runtime/node.exe'
$npmCli = Join-Path $repoRoot 'scratchpad/consolidated-node-runtime/node_modules/npm/bin/npm-cli.js'
if (!(Test-Path -LiteralPath $node) -or !(Test-Path -LiteralPath $npmCli)) { throw 'Pinned Node runtime or npm CLI is missing' }
$privateEnv = Join-Path $repoRoot '.env.local'
$backupBase = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Codevalanche/BuildBackups'))
$backupDir = Join-Path $backupBase ([guid]::NewGuid().ToString('N'))
$backupFile = Join-Path $backupDir '.env.local'
$previous = @{}
$names = @('PATH','NODE_ENV','npm_execpath','CODEVALANCHE_DESKTOP_RELEASE_CHANNEL')
$names += @(Get-ChildItem Env: | Where-Object { $_.Name -match '^(CODEVALANCHE_|CREATOR_|NEXT_PUBLIC_)' } | ForEach-Object {$_.Name})
$names = @($names | Select-Object -Unique)
foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }
$moved = $false
$beforeHash = $null
Push-Location $repoRoot
try {
  foreach ($name in $names) { if ($name -match '^(CODEVALANCHE_|CREATOR_|NEXT_PUBLIC_)') { [Environment]::SetEnvironmentVariable($name,$null,'Process') } }
  $env:PATH = "$(Split-Path -Parent $node);$env:PATH"
  $env:npm_execpath = $npmCli
  $env:NODE_ENV = 'production'
  $env:CODEVALANCHE_DESKTOP_RELEASE_CHANNEL = $Channel
  if (Test-Path -LiteralPath $privateEnv) {
    if ([IO.Path]::GetFullPath($privateEnv) -ne (Join-Path $repoRoot '.env.local') -or !([IO.Path]::GetFullPath($backupFile)).StartsWith($backupBase+[IO.Path]::DirectorySeparatorChar)) { throw 'Environment backup escaped the expected paths' }
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User, (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')), (New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))) {
      $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
    }
    Set-Acl -LiteralPath $backupDir -AclObject $acl
    $beforeHash = (Get-FileHash -LiteralPath $privateEnv -Algorithm SHA256).Hash
    Move-Item -LiteralPath $privateEnv -Destination $backupFile
    $moved = $true
  }
  & $node scripts/build-codevalanche-desktop-tauri-windows.mjs --payload full
  if ($LASTEXITCODE -ne 0) { throw "Full Tauri build failed with exit code $LASTEXITCODE" }
} finally {
  if ($moved) {
    if (Test-Path -LiteralPath $privateEnv) {
      if ((Get-FileHash -LiteralPath $privateEnv -Algorithm SHA256).Hash -ne $beforeHash) { throw "A new .env.local appeared. Original is preserved at $backupFile; refusing to overwrite either copy." }
    } else { Move-Item -LiteralPath $backupFile -Destination $privateEnv }
    if ((Get-FileHash -LiteralPath $privateEnv -Algorithm SHA256).Hash -ne $beforeHash) { throw 'Restored environment hash mismatch' }
  }
  foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name,$previous[$name],'Process') }
  Pop-Location
}
