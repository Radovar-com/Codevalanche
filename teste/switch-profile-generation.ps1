param([Parameter(Mandatory)][string]$ExpectedRoot,[Parameter(Mandatory)][string]$NewRoot,[switch]$CarryEncryptedClaudeFixture,
    [string]$PowerShell7Path,[string]$PowerShell7Sha256)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot 'lib/Profil-Test.psm1') -Force
$witness=Switch-PlaylistProfileGeneration @PSBoundParameters
[pscustomobject]@{schema=$witness.schema;decision=$witness.decision;previousState=$witness.previousState;oldRootPreserved=$witness.oldRootPreserved;account=$witness.account;claudeFixture=$witness.claudeFixture;powershell7Registration=$witness.powershell7Registration}|ConvertTo-Json -Compress
