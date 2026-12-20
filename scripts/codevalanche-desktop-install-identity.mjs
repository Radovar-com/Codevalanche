// Read-only acceptance authority. DisplayName is descriptive, never identity.
import { spawnSync } from "node:child_process"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { assertCodevalancheDesktopSourceIdentity } from "./codevalanche-desktop-source-identity.mjs"
import { assertCodevalancheDesktopTauriReleaseBinding } from "./codevalanche-desktop-tauri-release-binding.mjs"

export const PRODUCTION_UNINSTALL_GUID = "ea2317f8-f722-5812-9850-4dffeedd924d"

function normalizeWindowsPath(value) {
  const text = String(value || "").trim().replace(/^"(.*)"$/u, "$1")
  return path.win32.isAbsolute(text) ? path.win32.normalize(text).replace(/[\\/]+$/u, "").toLowerCase() : null
}

export function verifyInstalledIdentity(entries, expected) {
  const errors = []
  const target = normalizeWindowsPath(expected.installDir)
  if (!target || !expected.version || !expected.guid) errors.push("expected_identity_incomplete")
  const matches = entries.filter((entry) => entry.hive === "HKCU" && entry.view === "Registry64"
    && String(entry.key || "").toLowerCase() === String(expected.guid).toLowerCase())
  if (matches.length !== 1) return { ok: false, errors: [...errors, "canonical_entry_not_unique"], entry: null }
  const entry = matches[0]
  if (normalizeWindowsPath(entry.installLocation) !== target) errors.push("install_location_mismatch")
  const uninstallTarget = /^"([^"]+)"(?:\s|$)/u.exec(entry.uninstallString || "")?.[1]
  if (normalizeWindowsPath(uninstallTarget) !== `${target}\\uninstall.exe`) errors.push("uninstaller_location_mismatch")
  if (entry.displayVersion !== expected.version) errors.push("registry_version_mismatch")
  if (normalizeWindowsPath(entry.executable?.path) !== `${target}\\codevalanche.exe`) errors.push("executable_location_mismatch")
  if (entry.executable?.fileVersion !== expected.version || entry.executable?.productVersion !== expected.version) {
    errors.push("executable_version_mismatch")
  }
  const sourceBinding = expected.sourceBinding === undefined ? null : verifyInstalledSourceBinding(expected.sourceBinding)
  if (sourceBinding && !sourceBinding.ok) errors.push(...sourceBinding.errors)
  return { ok: errors.length === 0, errors, entry, ...(sourceBinding ? { sourceBinding } : {}) }
}

/** Source binding only. Inputs are measured by the existing artifact/inventory authority.
 * Does not run an installer, inspect profiles, certify signatures or grant release acceptance.
 */
export function verifyInstalledSourceBinding(input = {}) {
  const { buildReceipt, buildInfoBytes, installerBytes, postBundleFiles, installedFiles } = input ?? {}
  if (!buildReceipt?.sourceIdentity) return { ok: false, status: "legacy-unattested", errors: ["source_identity_missing"] }
  try {
    const source = assertCodevalancheDesktopSourceIdentity(buildReceipt.sourceIdentity, { expectedCommit: buildReceipt.commit, requireRelease: true })
    const buildInfo = JSON.parse(Buffer.from(buildInfoBytes).toString("utf8"))
    if (!isDeepStrictEqual(buildInfo.sourceIdentity, source)) throw new Error("installed_source_identity_mismatch")
    const hash = (bytes, algorithm = "sha256", encoding = "hex") => createHash(algorithm).update(bytes).digest(encoding)
    const installer = Buffer.from(installerBytes)
    assertCodevalancheDesktopTauriReleaseBinding({ manifest: {
      commit: buildInfo.commit, version: buildInfo.version, buildLabel: buildInfo.buildLabel, channel: buildInfo.channel,
      installer: { fileName: buildReceipt.installer?.fileName, sizeBytes: installer.length, sha512: hash(installer, "sha512", "base64") },
    }, receipt: buildReceipt })
    const index = rows => {
      if (!Array.isArray(rows)) throw new Error("installed_payload_inventory_invalid")
      const result = new Map()
      for (const row of rows) {
        if (!row || typeof row.path !== "string" || /[\u0000-\u001f\u007f\\:]/u.test(row.path) || row.path.startsWith("/") || row.path.split("/").some(p => p === ".." || p === "." || p === "") || !Number.isSafeInteger(row.size) || row.size < 0 || !/^[a-f0-9]{64}$/u.test(row.sha256) || result.has(row.path.toLowerCase())) throw new Error("installed_payload_inventory_invalid")
        result.set(row.path.toLowerCase(), row)
      }
      return result
    }
    const expected = index(postBundleFiles), installed = index(installedFiles)
    const infoPath = "resources/build-info/creator-desktop-build-info.json"
    for (const required of ["codevalanche.exe", infoPath]) if (!expected.has(required)) throw new Error("installed_payload_required_binding_missing")
    // The application ships no Node runtime: a node.exe in either inventory is not ours.
    for (const rows of [expected, installed]) for (const key of rows.keys()) if (/(?:^|\/)node(?:\.exe)?$/u.test(key)) throw new Error("installed_payload_node_runtime_present")
    const infoEntry = expected.get(infoPath)
    if (infoEntry.sha256 !== hash(buildInfoBytes) || infoEntry.size !== Buffer.byteLength(buildInfoBytes)) throw new Error("installed_build_info_bytes_mismatch")
    for (const [key, wanted] of expected) {
      const actual = installed.get(key)
      if (!actual || wanted.size !== actual.size || wanted.sha256 !== actual.sha256) throw new Error("installed_payload_bytes_mismatch")
    }
    return { ok: true, status: "source-bound", errors: [], sourceIdentitySha256: source.identitySha256, qualification: "source-binding-only" }
  } catch (error) {
    // Static refusal labels only; never copy file contents, paths or error details.
    const code = String(error?.message || "")
    return { ok: false, status: "unattested", errors: [/^(?:source_|installed_|release_)[a-z0-9_]+$/u.test(code) ? code : "installed_source_binding_invalid"] }
  }
}

export function readInstalledIdentity(guid = PRODUCTION_UNINSTALL_GUID) {
  if (!/^[A-Za-z0-9-]{8,80}$/u.test(guid)) throw new Error("invalid_uninstall_identity")
  if (process.platform !== "win32") throw new Error("installed_identity_requires_windows")
  const script = String.raw`
$ErrorActionPreference='Stop'
$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64)
try {
  $key=$base.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall\'+$env:CODEVALANCHE_IDENTITY_GUID)
  if($null -eq $key){ 'null'; exit 0 }
  try {
    $location=[string]$key.GetValue('InstallLocation')
    $exe=$null
    if($location.Trim('"')) {
      $exePath=Join-Path $location.Trim('"') 'Codevalanche.exe'
      if(Test-Path -LiteralPath $exePath -PathType Leaf) {
        $info=(Get-Item -LiteralPath $exePath).VersionInfo
        $exe=[pscustomobject]@{path=$exePath;fileVersion=$info.FileVersion;productVersion=$info.ProductVersion}
      }
    }
    [pscustomobject]@{hive='HKCU';view='Registry64';key=$env:CODEVALANCHE_IDENTITY_GUID;
      displayName=$key.GetValue('DisplayName');displayVersion=$key.GetValue('DisplayVersion');
      installLocation=$location;uninstallString=$key.GetValue('UninstallString');executable=$exe} | ConvertTo-Json -Depth 4 -Compress
  } finally { $key.Dispose() }
} finally { $base.Dispose() }
`
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEVALANCHE_IDENTITY_GUID: guid },
  })
  if (result.status !== 0) throw new Error(`installed_identity_read_failed:${String(result.stderr || result.error || "").slice(0, 400)}`)
  return JSON.parse(result.stdout.trim())
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const option = (name) => { const index = process.argv.indexOf(name); return index < 0 ? null : process.argv[index + 1] }
  try {
    const guid = option("--guid") || PRODUCTION_UNINSTALL_GUID
    const entry = readInstalledIdentity(guid)
    const result = verifyInstalledIdentity(entry ? [entry] : [], {
      guid, installDir: option("--install-dir"), version: option("--version"),
    })
    console.log(JSON.stringify(result, null, 2))
    process.exitCode = result.ok ? 0 : 1
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
