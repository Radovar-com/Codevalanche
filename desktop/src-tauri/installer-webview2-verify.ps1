# Codevalanche Desktop - WebView2 bootstrapper signature check (CV-018).
#
# Security audit, 17 Oct 2026: the stock Tauri template downloaded (or
# extracted) Microsoft's WebView2 bootstrapper to the FIXED path
# $TEMP\MicrosoftEdgeWebview2Setup.exe and ran it with ExecWait, unchecked.
# Anything running as the user could pre-create or swap that file and have the
# installer start it.
#
# installer-webview2-bootstrapper.nsh now writes it to a fresh, exclusively
# created file inside the per-run $PLUGINSDIR, opens it with a handle that
# denies writers, deletion and renaming, and runs THIS check against those
# locked bytes before ExecWait. The path crosses as process environment, never
# as command text.
#
# Exit 0 only when the file carries a VALID Authenticode signature (the whole
# chain verified by WinVerifyTrust) whose signer is Microsoft Corporation (both
# CN and O). Every other outcome is non-zero and the installer refuses.

$ErrorActionPreference = 'Stop'
try {
  $path = [Environment]::GetEnvironmentVariable('CODEVALANCHE_WEBVIEW2_BOOTSTRAPPER', 'Process')
  if ([string]::IsNullOrEmpty($path) -or -not [System.IO.Path]::IsPathRooted($path)) { exit 10 }
  $item = Get-Item -LiteralPath $path -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { exit 11 }

  $signature = Get-AuthenticodeSignature -LiteralPath $path
  if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) { exit 12 }
  $signer = $signature.SignerCertificate
  if ($null -eq $signer) { exit 13 }

  # The signer's distinguished name, one RDN per line, so a comma inside a
  # value can never fake a second attribute.
  $rdns = $signer.SubjectName.Format($true) -split "`r?`n" |
    ForEach-Object { $_.Trim() } |
    Where-Object { $_ -ne '' }
  if (-not ($rdns -ccontains 'CN=Microsoft Corporation')) { exit 14 }
  if (-not ($rdns -ccontains 'O=Microsoft Corporation')) { exit 15 }

  # The chain again, explicitly, for the signer certificate itself.
  $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain
  $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
  if (-not $chain.Build($signer)) { exit 16 }
  exit 0
} catch {
  exit 19
}
