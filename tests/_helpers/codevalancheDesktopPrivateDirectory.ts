import { getEnvironment } from '../../lib/config/environment.ts'
import { spawnCodevalancheBackgroundProcess } from "../../lib/desktop/platform/codevalancheBackgroundProcess.ts"
import { chmod, lstat, mkdir, realpath } from "node:fs/promises"
import path from "node:path"
import { resolveCodevalancheWindowsSystemExecutable } from "./windowsSystemExecutable.ts"
import { codevalancheDesktopPlatform } from "../../lib/desktop/codevalancheDesktopPlatform.ts"

// The directory is data in the environment, never PowerShell source or argv.
// A fresh descriptor drops inherited AND explicit grants to other accounts.
// Only .NET calls, no cmdlets: with the module analysis cache off, resolving
// Get-Item or Get-Acl scanned every module on the path first. That cost about
// 0.4 s here and about 17 s on a hosted Windows runner, for each worker.
const ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  $dir = $env:CODEVALANCHE_PRIVATE_DIRECTORY",
  "  $item = [IO.DirectoryInfo]::new($dir)",
  "  if (!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 1 }",
  "  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
  "  $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit",
  // A fresh descriptor, never the one read back: .NET refuses to edit a DACL
  // that is not in canonical order, and such a DACL is inherited from any
  // parent whose rules some other tool wrote out of order. Only the sections
  // set here are persisted, so no SACL privilege is requested.
  "  $acl = [Security.AccessControl.DirectorySecurity]::new()",
  // Re-writing an owner that is already us needs WRITE_OWNER, which a
  // folder created under a broad parent (C:\x, Modify-only) does not grant.
  "  $owner = [IO.Directory]::GetAccessControl($dir, [Security.AccessControl.AccessControlSections]::Owner).GetOwner([Security.Principal.SecurityIdentifier])",
  "  if ($owner.Value -ne $sid.Value) { $acl.SetOwner($sid) }",
  "  $acl.SetAccessRuleProtection($true, $false)",
  "  $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)",
  "  $acl.AddAccessRule($rule)",
  "  [IO.Directory]::SetAccessControl($dir, $acl)",
  "  $check = [IO.Directory]::GetAccessControl($dir)",
  "  $rules = @($check.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))",
  "  if (!$check.AreAccessRulesProtected -or $check.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or $rules.Count -ne 1) { exit 1 }",
  "  $r = $rules[0]",
  "  if ($r.IdentityReference.Value -ne $sid.Value -or $r.IsInherited -or $r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $r.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $r.InheritanceFlags -ne $inherit) { exit 1 }",
  "  if ([IO.DirectoryInfo]::new($dir).Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }",
  "  [Console]::Out.Write('ok')",
  "} catch { exit 1 }",
].join("\n")

function applyWindowsAcl(directory: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const executable = resolveCodevalancheWindowsSystemExecutable("powershell.exe")
    const env: Record<string, string> = {
      CODEVALANCHE_PRIVATE_DIRECTORY: directory,
      PSModulePath: path.join(/*turbopackIgnore: true*/ path.dirname(executable), "Modules"),
      PSModuleAnalysisCachePath: "NUL",
    }
    for (const name of ["SystemRoot", "SYSTEMROOT", "windir", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
      if (getEnvironment()[name]) env[name] = getEnvironment()[name]!
    }
    // This metadata worker never starts in a workspace or loads user modules.
    const child = spawnCodevalancheBackgroundProcess(executable,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ACL_SCRIPT, "utf16le").toString("base64")],
      { cwd: path.dirname(executable), env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      output = ""
      clearTimeout(timer)
      if (ok) resolve()
      else reject(new Error("private_directory_permissions_unavailable"))
    }
    const timer = setTimeout(() => { child.kill(); finish(false) }, 30_000)
    child.stdout.on("data", chunk => {
      if (settled) return
      const text = String(chunk)
      if (output.length + text.length > 64) { child.kill(); finish(false); return }
      output += text
    })
    child.stderr.on("data", () => undefined)
    child.on("error", () => finish(false))
    child.on("close", code => finish(code === 0 && output === "ok"))
  })
}

type DirectoryIdentity = Readonly<{ dev: bigint; ino: bigint }>

// Each Windows hardening is a ~0.8-1 s PowerShell worker, and one Claude run
// prepares up to four private folders (root, bridge, plugins). Measured
// 18 Oct 2026: 2.5-4 s added to every run start. A folder this process has
// already hardened keeps its protected DACL, and a folder freshly created
// inside it inherits exactly that one owner-only rule, so neither needs
// another worker. One cell across module copies (route chunks, tests).
const HARDENED_DIRECTORIES = Symbol.for("codevalanche.desktop.privateDirectory.hardened.v1")
const PENDING_DIRECTORIES = Symbol.for("codevalanche.desktop.privateDirectory.pending.v1")

function pendingDirectories(): Map<string, Promise<void>> {
  const cell = globalThis as Record<symbol, Map<string, Promise<void>> | undefined>
  return cell[PENDING_DIRECTORIES] ??= new Map()
}

function hardenOnce(canonical: string, identity: DirectoryIdentity): Promise<void> {
  const pending = pendingDirectories()
  const key = canonical.toLowerCase()
  const existing = pending.get(key)
  if (existing) return existing
  const operation = (async () => {
    // A caller can arrive between the first cache read and this operation.
    if (await isStillHardened(canonical)) return
    await applyWindowsAcl(canonical)
    const checked = await lstat(/*turbopackIgnore: true*/ canonical, { bigint: true })
    if (!checked.isDirectory() || checked.isSymbolicLink() || checked.dev !== identity.dev || checked.ino !== identity.ino) throw new Error("private_directory_identity_changed")
    hardenedDirectories().set(canonical, identity)
  })().finally(() => { pending.delete(key) })
  pending.set(key, operation)
  return operation
}

function hardenedDirectories(): Map<string, DirectoryIdentity> {
  const cell = globalThis as Record<symbol, Map<string, DirectoryIdentity> | undefined>
  return cell[HARDENED_DIRECTORIES] ??= new Map()
}

async function isStillHardened(canonical: string): Promise<boolean> {
  const known = hardenedDirectories().get(canonical)
  if (!known) return false
  const current = await lstat(/*turbopackIgnore: true*/ canonical, { bigint: true }).catch(() => null)
  if (current && current.isDirectory() && !current.isSymbolicLink() && current.dev === known.dev && current.ino === known.ino) return true
  hardenedDirectories().delete(canonical)
  return false
}

/**
 * Private before any plaintext write, including a fallback temporary folder.
 * `fresh`: the caller has just created `directory` itself (mkdtemp).
 */
export async function ensureCodevalancheDesktopPrivateDirectory(directory: string, options: Readonly<{ fresh?: boolean }> = {}): Promise<string> {
  const filesystem = codevalancheDesktopPlatform().filesystem
  const firstCreated = await mkdir(/*turbopackIgnore: true*/ directory, { recursive: true, mode: 0o700 })
  // NTFS object IDs can exceed Number precision; compare the exact identities.
  const before = await lstat(/*turbopackIgnore: true*/ directory, { bigint: true })
  if (!before.isDirectory() || before.isSymbolicLink()) throw new Error("private_directory_indirection")
  const canonical = await realpath(/*turbopackIgnore: true*/ directory)
  if (filesystem.privateDirectoryHardening === "windows_acl") {
    const createdTop = firstCreated ? await realpath(/*turbopackIgnore: true*/ firstCreated) : options.fresh ? canonical : null
    const inherits = createdTop !== null && await isStillHardened(path.dirname(createdTop))
    if (!inherits && !await isStillHardened(canonical)) await hardenOnce(canonical, { dev: before.dev, ino: before.ino })
  } else await chmod(/*turbopackIgnore: true*/ canonical, 0o700)
  const after = await lstat(/*turbopackIgnore: true*/ directory, { bigint: true })
  if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino) {
    throw new Error("private_directory_identity_changed")
  }
  if (filesystem.privateDirectoryHardening === "windows_acl") hardenedDirectories().set(canonical, { dev: after.dev, ino: after.ino })
  return canonical
}
