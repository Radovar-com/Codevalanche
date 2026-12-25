import assert from "node:assert/strict"
import test, { after } from "node:test"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { getEnvironment } from "../../lib/config/environment.ts"
import { ensureCodevalancheDesktopHarnessPrivateRoot } from "../../lib/desktop/codevalancheDesktopClaudePermissionBridge.ts"
import { ensureCodevalancheDesktopPrivateDirectory } from "../../lib/desktop/codevalancheDesktopPrivateDirectory.ts"

// The shared parent must not outlive the file: an empty .audit-tmp at the root reds the sandbox pin. rmdir only removes it when empty.
after(async () => { await rmdir(path.resolve(process.cwd(), ".audit-tmp")).catch(() => {}) })

async function fixture(): Promise<string> {
  const base = path.resolve(process.cwd(), ".audit-tmp")
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(path.join(base, "cv-private-directory-"))
  assert.ok(path.resolve(root).startsWith(base + path.sep))
  return root
}

test("an already protected directory can be reused by later runs", async () => {
  const root = await fixture()
  try {
    const directory = path.join(root, "private")
    assert.equal(await ensureCodevalancheDesktopPrivateDirectory(directory), await ensureCodevalancheDesktopPrivateDirectory(directory))
    await writeFile(path.join(directory, "config.json"), "synthetic-only", { mode: 0o600 })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("private directory protection supports Windows paths beyond 260 characters", { skip: process.platform !== "win32" }, async () => {
  const root = await fixture()
  try {
    const directory = path.join(root, ...Array.from({ length: 6 }, (_, i) => `segment-${i}-${"x".repeat(35)}`))
    assert.ok(directory.length > 260)
    await mkdir(directory, { recursive: true })
    const protectedPath = await ensureCodevalancheDesktopPrivateDirectory(directory)
    const file = path.join(protectedPath, "private.json")
    await writeFile(file, "synthetic-only", { mode: 0o600 })
    assert.equal(await readFile(file, "utf8"), "synthetic-only")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("a private directory cannot redirect ACL changes through a final symlink", async t => {
  const root = await fixture()
  try {
    const target = path.join(root, "target")
    const link = path.join(root, "link")
    await mkdir(target)
    try { await symlink(target, link, process.platform === "win32" ? "junction" : "dir") }
    catch (error) { t.skip(`host cannot stage a directory link: ${(error as NodeJS.ErrnoException).code}`); return }
    await assert.rejects(ensureCodevalancheDesktopPrivateDirectory(link), /private_directory_indirection/u)
    assert.deepEqual(await readdir(target), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("POSIX private directory permissions are repaired even when it already exists", { skip: process.platform === "win32" }, async () => {
  const root = await fixture()
  try {
    await chmod(root, 0o755)
    assert.notEqual((await stat(root)).mode & 0o077, 0, "control: the old directory grants group/world access")
    await ensureCodevalancheDesktopPrivateDirectory(root)
    assert.equal((await stat(root)).mode & 0o077, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("MCP configuration is not written if Windows cannot verify a private directory", { skip: process.platform !== "win32" }, async () => {
  const root = await fixture()
  try {
    const script = `
      import { prepareCodevalancheDesktopPluginLaunchArgs } from './lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts';
      import { createCodevalancheDesktopUserMcpPluginEntry, createDefaultCodevalancheDesktopPluginRegistryDocument, upsertCodevalancheDesktopPluginEntry } from './lib/desktop/codevalancheDesktopPluginRegistry.ts';
      process.env.SystemRoot=process.env.CV_FAKE_WINDOWS;
      process.env.SYSTEMROOT=process.env.CV_FAKE_WINDOWS;
      const entry = createCodevalancheDesktopUserMcpPluginEntry({name:'Audit',transport:{type:'http',url:'https://mcp.example.invalid',headers:{Authorization:'synthetic-secret'}}});
      const document = upsertCodevalancheDesktopPluginEntry(createDefaultCodevalancheDesktopPluginRegistryDocument(),entry);
      const launch = await prepareCodevalancheDesktopPluginLaunchArgs({harness:'claude-code',workspaceId:'audit',document,tmpDir:process.env.CV_AUDIT_ROOT});
      console.log(JSON.stringify(launch.extraArgs));
      await launch.cleanup();
    `
    const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
      cwd: process.cwd(), encoding: "utf8", windowsHide: true,
      env: { ...process.env, CV_FAKE_WINDOWS: path.join(root, "missing-windows"), CV_AUDIT_ROOT: root,
        CODEVALANCHE_DESKTOP_USER_DATA_DIR: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root },
    })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout.includes("--mcp-config"), false)
    assert.equal(child.stdout.includes("synthetic-secret"), false)
    assert.deepEqual(await readdir(root), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const explicit of [false, true]) {
test(`S-07: Windows MCP files drop ${explicit ? "explicit" : "inherited"} grants to other users`, { skip: process.platform !== "win32" }, async () => {
  const base = path.resolve(process.cwd(), ".audit-tmp")
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(path.join(base, "cv-private-acl & %literal% 'quoted'-"))
  assert.ok(path.resolve(root).startsWith(base + path.sep))
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT
  assert.ok(systemRoot && path.isAbsolute(systemRoot))
  const script = "$a=Get-Acl -LiteralPath $env:CV_AUDIT_ACL_PATH; $r=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { [pscustomobject]@{sid=$_.IdentityReference.Value;allow=$_.AccessControlType -eq 'Allow';read=($_.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::ReadData) -ne 0} }); ConvertTo-Json -Compress -InputObject $r"
  const readableByEveryone = (file: string): boolean => {
    const result = spawnSync(path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, encoding: "utf8", env: { SystemRoot: systemRoot, TEMP: base, TMP: base, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, CV_AUDIT_ACL_PATH: file } })
    assert.equal(result.status, 0, result.stderr)
    const rules = JSON.parse(result.stdout) as Array<{ sid: string; allow: boolean; read: boolean }>
    return rules.some(rule => rule.sid === "S-1-1-0" && rule.allow && rule.read)
  }
  try {
    const grant = spawnSync(path.join(systemRoot, "System32", "icacls.exe"), [root, "/grant", "*S-1-1-0:(OI)(CI)RX"], { windowsHide: true, encoding: "utf8" })
    assert.equal(grant.status, 0, grant.stderr)
    assert.equal(readableByEveryone(root), true, "control: the synthetic parent must grant inherited read access")
    if (explicit) {
      const existing = path.join(root, "harness-private")
      await mkdir(existing)
      const extra = spawnSync(path.join(systemRoot, "System32", "icacls.exe"), [existing, "/grant", "*S-1-1-0:(OI)(CI)RX"], { windowsHide: true, encoding: "utf8" })
      assert.equal(extra.status, 0, extra.stderr)
      assert.equal(readableByEveryone(existing), true)
      await writeFile(path.join(existing, "existing-config.json"), "synthetic-only", { mode: 0o600 })
      assert.equal(readableByEveryone(path.join(existing, "existing-config.json")), true)
    }
    const privateRoot = await ensureCodevalancheDesktopHarnessPrivateRoot({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: root })
    assert.ok(privateRoot)
    if (explicit) {
      assert.equal(readableByEveryone(path.join(privateRoot, "existing-config.json")), false, "existing inherited grants must be repaired too")
      assert.equal(await readFile(path.join(privateRoot, "existing-config.json"), "utf8"), "synthetic-only", "hardening must preserve existing data")
    }
    const config = path.join(privateRoot, "mcp.json")
    await writeFile(config, '{"token":"synthetic-audit-token"}', { mode: 0o600 })
    assert.equal(readableByEveryone(config), false, "Windows ignores POSIX modes: a new private MCP file still grants inherited read access")
  } finally {
    assert.ok(path.resolve(root).startsWith(base + path.sep))
    await rm(root, { recursive: true, force: true })
  }
})
}


test("folders created inside an already protected folder need no second Windows worker", { skip: process.platform !== "win32" }, async () => {
  // 18 Oct 2026: each worker costs ~0.8-1 s and one Claude run prepares up to
  // four private folders. A missing SystemRoot makes any worker fail, so a
  // success below proves no worker ran, and the read-back proves the child
  // still carries only the inherited owner-only rule.
  const root = await fixture()
  const saved = { SystemRoot: process.env.SystemRoot, windir: process.env.windir }
  try {
    const privateRoot = await ensureCodevalancheDesktopPrivateDirectory(path.join(root, "harness-private"))
    process.env.SystemRoot = path.join(root, "missing-windows")
    process.env.windir = path.join(root, "missing-windows")
    const fresh = await ensureCodevalancheDesktopPrivateDirectory(await mkdtemp(path.join(privateRoot, "bridge-")), { fresh: true })
    const nested = await ensureCodevalancheDesktopPrivateDirectory(path.join(privateRoot, "plugins-run", "inner"))
    assert.equal(await ensureCodevalancheDesktopPrivateDirectory(privateRoot), privateRoot)
    // An existing folder this process never hardened still needs the worker.
    const foreign = path.join(root, "foreign")
    await mkdir(foreign)
    await assert.rejects(ensureCodevalancheDesktopPrivateDirectory(foreign), /private_directory_permissions_unavailable/u)
    // So does a protected folder that was replaced behind our back.
    await rm(privateRoot, { recursive: true, force: true })
    await mkdir(privateRoot)
    await assert.rejects(ensureCodevalancheDesktopPrivateDirectory(privateRoot), /private_directory_permissions_unavailable/u)
    process.env.SystemRoot = saved.SystemRoot
    process.env.windir = saved.windir
    for (const directory of [fresh, nested]) assert.ok(directory.startsWith(privateRoot + path.sep))
  } finally {
    process.env.SystemRoot = saved.SystemRoot
    process.env.windir = saved.windir
    await rm(root, { recursive: true, force: true })
  }
})

// A folder whose rules some other tool wrote out of canonical order (an
// explicit grant after an inherited one, as seen on a real %TEMP%), and .NET
// refuses to edit such a DACL. Staged with SetFileSecurityW, which writes the
// rules as given, and only inside this test's own folder.
const ACL_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
$dir = $env:CV_AUDIT_ACL_PATH
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($env:CV_AUDIT_ACL_MODE -eq 'unordered') {
  Add-Type -Namespace CvAudit -Name Native -MemberDefinition '[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool SetFileSecurityW(string name, int information, byte[] descriptor);'
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new("D:(A;OICIID;FA;;;$sid)(A;OICI;FA;;;$sid)(A;OICI;0x1200a9;;;S-1-1-0)")
  $bytes = [byte[]]::new($raw.BinaryLength); $raw.GetBinaryForm($bytes, 0)
  if (![CvAudit.Native]::SetFileSecurityW($dir, 4, $bytes)) { exit 2 }
}
$read = Get-Acl -LiteralPath $dir
$rules = @($read.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object {
  [pscustomobject]@{ sid = $_.IdentityReference.Value; allow = $_.AccessControlType -eq 'Allow'; rights = [int]$_.FileSystemRights; inherited = $_.IsInherited; inheritance = [int]$_.InheritanceFlags; propagation = [int]$_.PropagationFlags }
})
ConvertTo-Json -Compress -Depth 4 -InputObject ([pscustomobject]@{ me = $sid; canonical = $read.AreAccessRulesCanonical; protected = $read.AreAccessRulesProtected; owner = $read.GetOwner([Security.Principal.SecurityIdentifier]).Value; rules = @($rules) })
`
type AclReading = { me: string; canonical: boolean; protected: boolean; owner: string; rules: Array<{ sid: string; allow: boolean; rights: number; inherited: boolean; inheritance: number; propagation: number }> }
function readAcl(target: string, mode: "read" | "unordered" = "read"): AclReading {
  const systemRoot = getEnvironment().SystemRoot ?? getEnvironment().SYSTEMROOT
  assert.ok(systemRoot && path.isAbsolute(systemRoot))
  const result = spawnSync(path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ACL_PROBE, "utf16le").toString("base64")],
    { windowsHide: true, encoding: "utf8", env: { SystemRoot: systemRoot, TEMP: path.dirname(target), TMP: path.dirname(target), CV_AUDIT_ACL_PATH: target, CV_AUDIT_ACL_MODE: mode } })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout) as AclReading
}

test("a folder whose rules are out of canonical order still becomes owner-only", { skip: process.platform !== "win32" }, async () => {
  const root = await fixture()
  try {
    const directory = path.join(root, "unordered")
    await mkdir(directory)
    const staged = readAcl(directory, "unordered")
    assert.equal(staged.canonical, false, "control: the synthetic folder must hold rules out of canonical order")
    assert.ok(staged.rules.some(rule => rule.sid === "S-1-1-0"), "control: the synthetic folder grants Everyone read access")

    assert.equal(await ensureCodevalancheDesktopPrivateDirectory(directory), directory)
    const hardened = readAcl(directory)
    assert.equal(hardened.canonical, true)
    assert.equal(hardened.protected, true, "inheritance from the parent is cut")
    assert.equal(hardened.owner, hardened.me)
    // FullControl for this user alone, on the folder and everything created in it: never broader.
    assert.deepEqual(hardened.rules, [{ sid: hardened.me, allow: true, rights: 2032127, inherited: false, inheritance: 3, propagation: 0 }])
    const file = path.join(directory, "mcp.json")
    await writeFile(file, '{"token":"synthetic-audit-token"}', { mode: 0o600 })
    assert.deepEqual(readAcl(file).rules.map(rule => [rule.sid, rule.allow, rule.rights]), [[hardened.me, true, 2032127]], "a file inherits only the owner rule")
  } finally { await rm(root, { recursive: true, force: true }) }
})
