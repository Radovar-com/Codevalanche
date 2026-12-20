const filenames = new Set([
  "approval.txt", "mode-ask.txt", "mode-full.txt",
  "hold-T117.txt", "hold-T118.txt", "hold-T119.txt", "hold-T120.txt", "t202.txt",
  "t225-allow.txt", "t225-deny.txt", "t226-allow.txt", "t226-deny.txt", "drum2.txt",
])
export const POWERSHELL_BYTES_VERIFIED = "PLAYLIST_BYTES_VERIFIED"

/** A single PowerShell command; only allowlisted filenames and base64 test bytes enter shell syntax. */
export function powershellFileCommand(relative: string, content: string) {
  if (!filenames.has(relative)) throw Error("Numele fișierului nu aparține probei de aprobare.")
  const encoded = Buffer.from(content, "utf8").toString("base64")
  const target = `[System.IO.Path]::Combine((Get-Location).ProviderPath,'${relative}')`
  return `[System.IO.File]::WriteAllBytes(${target},[System.Convert]::FromBase64String('${encoded}')); if ([System.Convert]::ToBase64String([System.IO.File]::ReadAllBytes(${target})) -cne '${encoded}') { throw 'PLAYLIST_BYTES_MISMATCH' }; [System.Console]::WriteLine('${POWERSHELL_BYTES_VERIFIED}')`
}
