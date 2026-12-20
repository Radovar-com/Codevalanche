import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import * as installedIdentity from "../../scripts/codevalanche-desktop-install-identity.mjs"
import * as sourceIdentity from "../../scripts/codevalanche-desktop-source-identity.mjs"

const repository = process.cwd()
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")
function fixture(t: { after: (fn: () => void) => void }, git = true) {
  const root = mkdtempSync(path.join(os.tmpdir(), "cv-source-identity-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (file: string, bytes: string | Buffer) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), bytes) }
  write("package.json", JSON.stringify({ name: "synthetic-source", version: "0.2.7", engines: { node: process.version.slice(1) } }))
  write("package-lock.json", '{"lockfileVersion":3}')
  write(".node-version", process.version.slice(1))
  write("app/source.ts", "export const value = 1\n")
  write(".gitignore", "desktop/src-tauri/runtime/\nmetadata.json\nempty-hooks/\n")
  for (const file of ["write-codevalanche-desktop-build-info.mjs", "codevalanche-desktop-tauri-release-binding.mjs", "codevalanche-desktop-source-identity.mjs", "codevalanche-desktop-git-binding.mjs", "codevalanche-desktop-version.mjs"]) {
    const source = path.join(repository, "scripts", file)
    if (existsSync(source)) write(`scripts/${file}`, readFileSync(source))
  }
  const payloadFile = "synthetic payload fixture; never executable"
  const runGit = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim()
  if (git) {
    mkdirSync(path.join(root, "empty-hooks"))
    runGit("init", "--quiet")
    runGit("add", ".")
    runGit("-c", `core.hooksPath=${path.join(root, "empty-hooks")}`, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture")
  }
  const run = (extra: Record<string, string> = {}, args: string[] = []) => {
    const env = { ...process.env, CODEVALANCHE_DESKTOP_COMMIT: "", CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_BUILD_BINDING: "", CODEVALANCHE_DESKTOP_BUILD_INFO_PATH: path.join(root, "metadata.json"), ...extra }
    const result = spawnSync(process.execPath, [path.join(root, "scripts/write-codevalanche-desktop-build-info.mjs"), ...args], { cwd: root, env, encoding: "utf8", windowsHide: true })
    return { ...result, info: result.status === 0 ? JSON.parse(readFileSync(path.join(root, "metadata.json"), "utf8")) : null }
  }
  return { root, write, run, runGit, payloadFile }
}

test("build-info binds actual clean commit/tree and critical input bytes, and carries no Node runtime", t => {
  const f = fixture(t)
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.info.sourceIdentity?.git?.commit, f.runGit("rev-parse", "HEAD"))
  assert.equal(result.info.sourceIdentity.git.tree, f.runGit("rev-parse", "HEAD^{tree}"))
  assert.equal(result.info.sourceIdentity.git.dirty, false)
  assert.equal(result.info.sourceIdentity.schema, "codevalanche.desktop.source-identity@2")
  assert.equal("runtime" in result.info.sourceIdentity, false, "the application ships no Node runtime to describe")
  assert.equal(result.info.sourceIdentity.inputs.find((v: { path: string }) => v.path === ".node-version").sha256, digest(process.version.slice(1)))
  assert.equal(result.info.sourceIdentity.inputs.find((v: { path: string }) => v.path === "package-lock.json").sha256, digest('{"lockfileVersion":3}'))
  assert.equal(result.info.sourceIdentity.releaseBindable, true)
})

test("dirty source keeps its base commit but cannot attest clean release inputs", t => {
  const f = fixture(t)
  f.write("app/source.ts", "export const value = 2\n")
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.info.sourceIdentity?.git?.dirty, true)
  assert.match(result.info.sourceIdentity.git.diffSha256, /^[a-f0-9]{64}$/u)
  assert.equal(result.info.sourceIdentity.releaseBindable, false)
})

test("archive without Git keeps a declared commit unverified and never invents a tree", t => {
  const f = fixture(t, false)
  const result = f.run({ CODEVALANCHE_DESKTOP_COMMIT: "a".repeat(40) })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.info.commit, "unknown")
  assert.equal(result.info.sourceIdentity.kind, "archive")
  assert.equal(result.info.sourceIdentity.declaredCommit, "a".repeat(40))
  assert.deepEqual(result.info.sourceIdentity.git, { commit: null, tree: null, sourcePrefix: null, dirty: null, diffSha256: null })
  assert.equal(result.info.sourceIdentity.releaseBindable, false)
})

test("a declared commit cannot replace the actual checked-out Git identity", t => {
  const f = fixture(t)
  const result = f.run({ CODEVALANCHE_DESKTOP_COMMIT: "a".repeat(40) })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /source_declared_commit_mismatch/u)
})

test("a leftover staged Node runtime from an older build never enters the identity", t => {
  const f = fixture(t)
  const clean = f.run()
  assert.equal(clean.status, 0, clean.stderr)
  // desktop/src-tauri/runtime/ is ignored, so the checkout stays clean.
  f.write("desktop/src-tauri/runtime/node/node.exe", "stale bytes from an older build")
  f.write("desktop/src-tauri/runtime/node/codevalanche-node-runtime.json", JSON.stringify({ schema: "codevalanche.desktop.node-runtime@1", executable: "node.exe", nodeVersion: "v1.2.3" }))
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.info.sourceIdentity, clean.info.sourceIdentity)
  assert.equal(result.info.sourceIdentity.releaseBindable, true)
})

test("provenance contains no local paths or secret environment", t => {
  const f = fixture(t)
  const result = f.run({ SYNTHETIC_PRIVATE_TOKEN: "do-not-persist-this-content" })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!JSON.stringify(result.info.sourceIdentity).includes(f.root))
  assert.ok(!JSON.stringify(result.info.sourceIdentity).includes("do-not-persist-this-content"))
})

test("a source archive nested in another checkout cannot borrow that checkout's commit", t => {
  const parent = fixture(t)
  const archive = path.join(parent.root, "archive")
  mkdirSync(archive)
  for (const file of ["package.json", "package-lock.json", ".node-version"]) writeFileSync(path.join(archive, file), readFileSync(path.join(parent.root, file)))
  mkdirSync(path.join(archive, "scripts"))
  for (const file of ["write-codevalanche-desktop-build-info.mjs", "codevalanche-desktop-tauri-release-binding.mjs", "codevalanche-desktop-source-identity.mjs", "codevalanche-desktop-git-binding.mjs", "codevalanche-desktop-version.mjs"]) writeFileSync(path.join(archive, "scripts", file), readFileSync(path.join(parent.root, "scripts", file)))
  const runArchive = () => spawnSync(process.execPath, [path.join(archive, "scripts/write-codevalanche-desktop-build-info.mjs")], { cwd: archive, env: { ...process.env, CODEVALANCHE_DESKTOP_COMMIT: "", CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_BUILD_BINDING: "", CODEVALANCHE_DESKTOP_BUILD_INFO_PATH: path.join(archive, "metadata.json") }, encoding: "utf8", windowsHide: true })
  const result = runArchive()
  assert.equal(result.status, 0, result.stderr)
  const info = JSON.parse(readFileSync(path.join(archive, "metadata.json"), "utf8"))
  assert.equal(info.sourceIdentity.kind, "archive")
  assert.equal(info.commit, "unknown")
  writeFileSync(path.join(archive, ".gitignore"), "metadata.json\n")
  parent.runGit("add", "archive")
  parent.runGit("-c", `core.hooksPath=${path.join(parent.root, "empty-hooks")}`, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "tracked monorepo product")
  const monorepo = runArchive()
  assert.equal(monorepo.status, 0, monorepo.stderr)
  const tracked = JSON.parse(readFileSync(path.join(archive, "metadata.json"), "utf8"))
  assert.equal(tracked.sourceIdentity.kind, "git")
  assert.equal(tracked.sourceIdentity.git.sourcePrefix, "archive")
  assert.equal(tracked.commit, parent.runGit("rev-parse", "HEAD"))
})

test("a schema @1 identity that still carries a Node runtime is refused", t => {
  const f = fixture(t)
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  const runtime = { status: "unavailable", pin: process.version, nodeVersion: null, sha256: null, sizeBytes: null, platform: null, arch: null }
  assert.throws(() => sourceIdentity.assertCodevalancheDesktopSourceIdentity({ ...result.info.sourceIdentity, runtime }), /source_identity_invalid/u)
  assert.throws(() => sourceIdentity.assertCodevalancheDesktopSourceIdentity({ ...result.info.sourceIdentity, schema: "codevalanche.desktop.source-identity@1" }), /source_identity_invalid/u)
})

test("installed metadata is bound to the existing post-bundle inventory and measured installer, never to legacy metadata alone", t => {
  const { verifyInstalledSourceBinding } = installedIdentity
  const f = fixture(t)
  const produced = f.run()
  assert.equal(produced.status, 0, produced.stderr)
  const info = produced.info
  info.buildLabel = "fixture"
  info.artifactVersion = `${info.version}-fixture`
  const buildInfoBytes = Buffer.from(JSON.stringify(info))
  const installerBytes = Buffer.from("synthetic installer fixture; never executed")
  const file = (path: string, bytes: Buffer) => ({ path, size: bytes.length, sha256: digest(bytes) })
  const postBundleFiles = [file("Codevalanche.exe", Buffer.from("synthetic app fixture")), file("resources/build-info/creator-desktop-build-info.json", buildInfoBytes), file("resources/runtime/engine-host/codevalanche-engine-host.exe", Buffer.from(f.payloadFile)), file("resources/public/Încercare file.txt", Buffer.from("Unicode names remain supported"))]
  const buildReceipt = { schema: "codevalanche.desktop.tauri-build-receipt@1", shell: "tauri", rehearsal: false, releaseBindable: true, sourceIdentity: info.sourceIdentity, commit: info.commit, version: info.version, buildLabel: info.buildLabel, channel: info.channel, installer: { fileName: "fixture.exe", sizeBytes: installerBytes.length, sha512: createHash("sha512").update(installerBytes).digest("base64") } }
  const input = { buildReceipt, buildInfoBytes, installerBytes, postBundleFiles, installedFiles: structuredClone(postBundleFiles) }
  assert.equal(verifyInstalledSourceBinding(input).ok, true)
  for (const relative of ["Codevalanche.exe", "resources/build-info/creator-desktop-build-info.json", "resources/runtime/engine-host/codevalanche-engine-host.exe"]) {
    const installedFiles = input.installedFiles.map(row => row.path === relative ? { ...row, sha256: "f".repeat(64) } : row)
    assert.equal(verifyInstalledSourceBinding({ ...input, installedFiles }).ok, false, relative)
  }
  assert.equal(verifyInstalledSourceBinding({ ...input, installerBytes: Buffer.from("changed") }).ok, false)
  // No Node runtime ships: one in the inventory refuses the binding.
  const withNode = [...postBundleFiles, file("resources/runtime/node/node.exe", Buffer.from("stray"))]
  assert.deepEqual(verifyInstalledSourceBinding({ ...input, postBundleFiles: withNode, installedFiles: structuredClone(withNode) }).errors, ["installed_payload_node_runtime_present"])
  const forged = JSON.parse(buildInfoBytes.toString())
  forged.sourceIdentity.git.tree = "b".repeat(40)
  assert.equal(verifyInstalledSourceBinding({ ...input, buildInfoBytes: Buffer.from(JSON.stringify(forged)) }).ok, false)
  const legacy = { ...buildReceipt, sourceIdentity: undefined }
  assert.equal(verifyInstalledSourceBinding({ ...input, buildReceipt: legacy }).status, "legacy-unattested")
  const installDir = String.raw`C:\Fixture\Codevalanche`
  const guid = installedIdentity.PRODUCTION_UNINSTALL_GUID
  const entry = { hive: "HKCU", view: "Registry64", key: guid, installLocation: installDir, uninstallString: `"${installDir}\\uninstall.exe"`, displayVersion: info.version, executable: { path: `${installDir}\\Codevalanche.exe`, fileVersion: info.version, productVersion: info.version } }
  assert.equal(installedIdentity.verifyInstalledIdentity([entry], { guid, installDir, version: info.version, sourceBinding: input }).ok, true)
  assert.equal(installedIdentity.verifyInstalledIdentity([entry], { guid, installDir, version: info.version, sourceBinding: { ...input, installerBytes: Buffer.from("changed") } }).ok, false, "the normal identity verifier cannot discard a requested source binding")
})

test("the source checkpoint rejects source changes after metadata generation", t => {
  const f = fixture(t)
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotThrow(() => sourceIdentity.assertCodevalancheDesktopSourceUnchanged(f.root, result.info.sourceIdentity))
  f.write("app/source.ts", "export const value = 3\n")
  assert.throws(() => sourceIdentity.assertCodevalancheDesktopSourceUnchanged(f.root, result.info.sourceIdentity), /source_identity_changed_during_build/u)
})

test("malformed or legacy installation source metadata is refused without throwing or inventing provenance", () => {
  assert.equal(installedIdentity.verifyInstalledSourceBinding(null).ok, false)
  assert.equal(installedIdentity.verifyInstalledSourceBinding({}).status, "legacy-unattested")
})

test("the packaged source check rejects changed build-info without launching anything", t => {
  const f = fixture(t)
  const produced = f.run()
  assert.equal(produced.status, 0, produced.stderr)
  const staged = mkdtempSync(path.join(os.tmpdir(), "cv-packaged-identity-"))
  t.after(() => rmSync(staged, { recursive: true, force: true }))
  const infoPath = path.join(staged, "resources/build-info/creator-desktop-build-info.json")
  mkdirSync(path.dirname(infoPath), { recursive: true })
  writeFileSync(infoPath, JSON.stringify(produced.info))
  assert.doesNotThrow(() => sourceIdentity.assertCodevalancheDesktopPackagedSourceIdentity(staged, produced.info.sourceIdentity))
  assert.throws(() => sourceIdentity.assertCodevalancheDesktopPackagedSourceIdentity(staged, produced.info.sourceIdentity, { version: "0.0.0-other" }), /source_packaged_metadata_mismatch/u)
  writeFileSync(infoPath, JSON.stringify({ ...produced.info, sourceIdentity: null }))
  assert.throws(() => sourceIdentity.assertCodevalancheDesktopPackagedSourceIdentity(staged, produced.info.sourceIdentity), /source_packaged_metadata_mismatch/u)
})

test("the existing builder records and checks the same source identity before and after NSIS extraction", () => {
  const builder = readFileSync(path.join(repository, "scripts/build-codevalanche-desktop-tauri-windows.mjs"), "utf8")
  assert.ok(builder.includes('runNpm(["run", "desktop:tauri:build-info", "--", "--staged-supervisor"]'), "full build records its staged helper")
  assert.ok(builder.includes('runNpm(["run", "desktop:tauri:build-info", "--", "--rehearsal"]'), "rehearsal records its own metadata")
  assert.equal(builder.includes("ensure-codevalanche-desktop-node-runtime"), false, "no Node runtime is prepared before the metadata")
  assert.ok(builder.includes("assertCodevalancheDesktopPackagedSourceIdentity(preBundleRoot, sourceIdentity,"))
  assert.ok(builder.includes("assertCodevalancheDesktopPackagedSourceIdentity(postBundleRoot, sourceIdentity,"))
  assert.match(builder, /sourceIdentity,\s*commit,/u)
})

test("the Windows build binds the actual fresh supervisor and rejects a different helper, source, commit or explicit binding", t => {
  const f = fixture(t)
  for (const file of ["scripts/prepare-codevalanche-process-supervisor-package.mjs", "lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs"]) {
    f.write(file, readFileSync(path.join(repository, file)))
  }
  const main = "desktop/native/rust/process-supervisor/src/main.rs"
  const root = ".creator/process-supervisor-package/"
  const helperFile = "codevalanche-process-supervisor" + (process.platform === "win32" ? ".exe" : "")
  const gitSha = f.runGit("rev-parse", "HEAD")
  const helperSha256 = digest("helper")
  const sourceSha256 = digest("source")
  const manifest = {
    schema: "codevalanche.process-supervisor.package@2", available: true, gitSha, sourceSha256, helperFile, helperSha256,
    evidenceClass: "DEV_FRESH_BUILD", evidenceReceiptSha256: helperSha256,
    signatureStatus: "unsigned_ci", signerSubjectSha256: null, signerThumbprintSha256: null, implementation: "native_rust", fallback: null,
  }
  const bytes = JSON.stringify(manifest) + "\n"
  const file = root + "creator-process-supervisor-package.json"
  f.write(main, "source")
  f.write(root + helperFile, "helper")
  f.write(file, bytes)
  const args = ["--staged-supervisor"]
  const built = f.run({}, args)
  assert.equal(built.status, 0, built.stderr)
  const binding = built.info.processSupervisor
  assert.equal(binding.available, true)
  assert.equal(binding.manifestSha256, digest(bytes))
  assert.equal(binding.sourceSha256, sourceSha256)
  assert.equal(binding.helperSha256, helperSha256)
  assert.equal(binding.gitSha, gitSha)
  assert.equal(binding.signatureStatus, "unsigned_ci")
  assert.equal(f.run().info.processSupervisor.available, false)
  const rehearsal = ["--rehearsal"]
  assert.equal(f.run({}, rehearsal).info.processSupervisor.available, false)
  assert.notEqual(f.run({ CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_BUILD_BINDING: JSON.stringify(binding) }, rehearsal).status, 0)
  assert.notEqual(f.run({}, [...args, ...rehearsal]).status, 0)
  const conflicting = JSON.stringify({ ...binding, helperSha256: digest("another") })
  assert.notEqual(f.run({ CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_BUILD_BINDING: conflicting }, args).status, 0)
  for (const [target, bad, original] of [
    [root + helperFile, "other", "helper"],
    [main, "other", "source"],
    [file, JSON.stringify({ ...manifest, gitSha: "0".repeat(40) }) + "\n", bytes],
  ]) {
    f.write(target, bad)
    assert.notEqual(f.run({}, args).status, 0, target)
    f.write(target, original)
  }
})
