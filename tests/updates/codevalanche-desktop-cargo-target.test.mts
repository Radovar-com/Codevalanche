import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import type { TestContext } from "node:test"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))

// Each child gets a disposable checkout skeleton and a mocked Cargo process.
// Cargo writes distinct fresh bytes to its configured output, while every old
// workspace-local output contains stale bytes. Stagers must copy the fresh
// artifact, not merely find an executable with the expected name.
const harness = String.raw`
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { mock } from "node:test"
import { pathToFileURL } from "node:url"
const [repositoryRoot, fixtureRoot, kind, mode, platform = "win32"] = process.argv.slice(1)
Object.defineProperty(process, "platform", { value: platform })
Object.defineProperty(process, "arch", { value: platform === "darwin" ? "arm64" : "x64" })
const scripts = path.join(fixtureRoot, "scripts")
mkdirSync(scripts, { recursive: true })
const file = kind === "preload" ? "prepare-contained-fs-test-probe.mjs" : kind === "supervisor"
  ? "build-codevalanche-process-supervisor-rust.mjs"
  : "prepare-codevalanche-" + kind + "-package.mjs"
for (const entry of readdirSync(path.join(repositoryRoot, "scripts"), { withFileTypes: true })) {
  const source = path.join(repositoryRoot, "scripts", entry.name)
  const destination = path.join(scripts, entry.name)
  if (entry.name === file) copyFileSync(source, destination)
  else if (entry.isFile() && entry.name.endsWith(".mjs")) {
    writeFileSync(destination, "export * from " + JSON.stringify(pathToFileURL(source).href) + ";\n")
  }
}
for (const relative of [
  "tools/runtime-packs/codevalancheDesktopLlamaServerPackageVerification.ts",
  "tools/runtime-packs/codevalancheDesktopLlamaServerDistribution.ts",
  "scripts/probes/harness-update/common.mjs",
  "scripts/probes/lib/probe-profile.mjs",
]) {
  const destination = path.join(fixtureRoot, relative)
  mkdirSync(path.dirname(destination), { recursive: true })
  writeFileSync(destination, "export * from " + JSON.stringify(pathToFileURL(path.join(repositoryRoot, relative)).href) + ";\n")
}
// "../../domains/host" is desktop/domains/host: the engine-host package also stages the terminal launcher built there.
const workspaces = ["", "engine-host", "computer-use", "downloader", "pty-host", "updater-verification", "../../domains/host"]
const rustRoot = path.join(fixtureRoot, "desktop", "native", "rust")
for (const workspace of workspaces) {
  mkdirSync(path.join(rustRoot, workspace), { recursive: true })
  writeFileSync(path.join(rustRoot, workspace, "Cargo.toml"), "[workspace]\n")
}
const binaries = {
  "codevalanche-computer-use-host": "codevalanche-computer-use-host",
  "codevalanche-engine-control": "codevalanche-engine-control",
  "codevalanche-native-host": "codevalanche-native-host",
  "codevalanche-bridge-tls": "codevalanche-bridge-tls-host",
  "codevalanche-safe-reset": "codevalanche-safe-reset-host",
  "codevalanche-windows-power": "codevalanche-windows-power-host",
  "codevalanche-account-credential-authority": "codevalanche-account-credential-authority",
  "codevalanche-cli-update": "codevalanche-cli-update-host",
  "codevalanche-engine-host": "codevalanche-engine-host",
  "codevalanche-downloader": "codevalanche-downloader",
  "codevalanche-automation-delivery": "codevalanche-automation-delivery-host",
  "codevalanche-pty-host": "codevalanche-pty-host",
  "codevalanche-updater-verification": "codevalanche-updater-verification",
  "codevalanche-process-supervisor": "codevalanche-process-supervisor",
  "codevalanche-contained-fs": "codevalanche-contained-fs-probe",
  "codevalanche-share-lease-addon": "codevalanche_share_lease_addon.dll",
  "codevalanche-desktop-host-domain": "codevalanche-terminal",
  "codevalanche-agent-process": "codevalanche-agent-process-host",
  "codevalanche-claude-permission-bridge": "codevalanche-claude-permission-bridge",
}
const suffix = platform === "win32" ? ".exe" : ""
const binaryFile = (crate) => binaries[crate].endsWith(".dll") ? binaries[crate] : binaries[crate] + suffix
delete process.env.CARGO_BUILD_TARGET
delete process.env.CARGO_TARGET_DIR
if (mode !== "default") process.env.CARGO_TARGET_DIR = mode === "relative" ? "../../../shared cargo target" : path.join(fixtureRoot, "shared cargo target")
if (mode === "triple") process.env.CARGO_BUILD_TARGET = "x86_64-pc-windows-msvc"
process.env.CARGO_HOME = path.join(fixtureRoot, "cargo-home")
process.env.RUSTUP_HOME = path.join(fixtureRoot, "rustup-home")
for (const workspace of workspaces) {
  for (const triple of ["", "x86_64-pc-windows-msvc", "aarch64-apple-darwin"]) {
    const directory = path.join(rustRoot, workspace, "target", triple, "release")
    mkdirSync(directory, { recursive: true })
    for (const crate of Object.keys(binaries)) writeFileSync(path.join(directory, binaryFile(crate)), "stale " + crate)
  }
}
const toolRoot = path.join(fixtureRoot, "tools")
mkdirSync(path.join(toolRoot, "bin"), { recursive: true })
for (const name of ["cargo.exe", "rustc.exe", "bin/rustc.exe", "rustc", "bin/rustc"]) writeFileSync(path.join(toolRoot, name), "fixture " + name)
mkdirSync(path.join(rustRoot, "process-supervisor", "src"), { recursive: true })
writeFileSync(path.join(rustRoot, "process-supervisor", "src", "main.rs"), "fn main() {}")
const produced = new Map()
const builds = []
const cargo = (args, options = {}) => {
  if (args[0] !== "build") return "cargo fixture 1.0\n"
  const env = options.env || process.env
  const targetIndex = args.indexOf("--target")
  const target = targetIndex >= 0 ? args[targetIndex + 1] : env.CARGO_BUILD_TARGET || ""
  const profile = args.includes("--release") ? "release" : "debug"
  const directory = path.join(path.resolve(options.cwd, env.CARGO_TARGET_DIR || "target"), target, profile)
  mkdirSync(directory, { recursive: true })
  builds.push({ args, env, directory })
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "-p") continue
    const crate = args[index + 1]
    assert.ok(binaries[crate], "unrecognized Cargo package " + crate)
    const contents = Buffer.from("fresh " + crate + " from " + options.cwd + " target=" + target + " profile=" + profile)
    const artifact = path.join(directory, binaryFile(crate))
    writeFileSync(artifact, contents)
    produced.set(binaryFile(crate), { contents, artifact })
  }
  return ""
}
mock.module("node:child_process", { namedExports: {
  execFileSync(command, args, options) {
    if (command === "git") return "ab".repeat(20)
    assert.equal(command, "cargo")
    return cargo(args, options)
  },
  spawnSync(command, args, options) {
    if (String(command).includes("rustc")) {
      return { status: 0, stdout: args[0] === "--print" ? toolRoot : args[0] === "-vV" ? ("host: " + (platform === "win32" ? "x86_64-pc-windows-msvc" : platform === "darwin" ? "aarch64-apple-darwin" : "x86_64-unknown-linux-gnu") + "\n") : "rustc fixture 1.0\n", stderr: "" }
    }
    return { status: 0, stdout: cargo(args, options), stderr: "" }
  },
}})
const scriptUrl = pathToFileURL(path.join(scripts, file)).href
const captured = []
const originalWrite = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk) => { captured.push(String(chunk)); return true }
process.chdir(fixtureRoot)
process.argv = [process.execPath, kind === "supervisor" || kind === "preload" ? path.join(scripts, file) : "fixture-runner"]
if (kind === "supervisor") process.argv.push("--cargo", path.join(toolRoot, "cargo.exe"))
const module = await import(scriptUrl)
const outputRoot = path.join(fixtureRoot, ".creator", kind + "-package")
const functionNames = {
  "engine-control": "prepareCodevalancheEngineControlPackage",
  "computer-use": "prepareCodevalancheComputerUsePackage",
  "kernel-host": "prepareCodevalancheKernelHostPackage",
  "bridge-tls": "prepareCodevalancheBridgeTlsPackage",
  "safe-reset": "prepareCodevalancheSafeResetPackage",
  "windows-power": "prepareCodevalancheWindowsPowerPackage",
}
if (functionNames[kind]) module[functionNames[kind]]({ outputRoot })
if (kind === "engine-host") module.prepareCodevalancheDesktopEngineHostPackage({
  repositoryRoot: fixtureRoot,
  engineHostOutputRoot: outputRoot,
  downloaderOutputRoot: path.join(fixtureRoot, ".creator", "rust-downloader-package"),
  gitSha: "ab".repeat(20), cargo: path.join(toolRoot, "cargo.exe"), includeLlamaServer: false,
})
assert.ok(builds.length > 0, "the preparer must actually invoke Cargo")
for (const build of builds) {
  assert.equal(build.args.includes("--release"), true, "release flags stay unchanged")
  assert.equal(build.args.includes("--profile"), false, "no replacement profile")
}
if (kind === "preload") {
  const result = module.prepareCodevalancheNativeTestAuthorities({ repoRoot: fixtureRoot, build: false, env: {} })
  assert.equal(result.releaseRoot, builds[0].directory)
  for (const authority of Object.values(result.authorities)) {
    assert.equal(authority, produced.get(path.basename(authority)).artifact)
  }
  assert.equal(process.env.CODEVALANCHE_CONTAINED_FS_PROBE_EXE, produced.get("codevalanche-contained-fs-probe.exe").artifact)
} else if (kind === "supervisor") {
  const receipt = JSON.parse(captured.join(""))
  const expected = produced.get("codevalanche-process-supervisor" + suffix)
  assert.equal(receipt.executablePath, expected.artifact)
  assert.equal(receipt.executableSha256, createHash("sha256").update(expected.contents).digest("hex"))
  assert.ok(builds[0].args.includes(platform === "win32" ? "x86_64-pc-windows-msvc" : platform === "darwin" ? "aarch64-apple-darwin" : "x86_64-unknown-linux-gnu"), "the native compiler target selects the shipped artifact")
  assert.equal(receipt.evidenceClass, platform === "win32" ? "CI_MSVC_CANDIDATE" : "CI_UNIX_CANDIDATE")
} else {
  const packages = path.join(fixtureRoot, ".creator")
  let verified = 0
  for (const directory of readdirSync(packages, { withFileTypes: true })) {
    if (!directory.isDirectory()) continue
    for (const entry of readdirSync(path.join(packages, directory.name))) {
      const originalName = entry === "codevalanche-share-lease.node" ? "codevalanche_share_lease_addon.dll" : entry
      const expected = produced.get(originalName)
      if (!expected) continue
      assert.equal(readFileSync(path.join(packages, directory.name, entry), "utf8"), expected.contents.toString("utf8"), "staged " + entry + " must come from Cargo's configured target")
      assert.ok(existsSync(expected.artifact), "staging cleanup must retain Cargo's shared output")
      verified += 1
    }
  }
  assert.equal(verified, produced.size, "every built native payload was verified")
}
originalWrite("verified " + kind + " " + mode + " " + platform + "\n")
`

function verifyPreparer(t: TestContext, kind: string, mode = "absolute", platform = "win32") {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "codevalanche-cargo-target-"))
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }))
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--experimental-test-module-mocks", "--input-type=module", "-e", harness, repositoryRoot, fixtureRoot, kind, mode, platform], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
    timeout: 30_000,
  })
  assert.equal(child.status, 0, child.stdout + child.stderr)
  assert.match(child.stdout, /verified/u)
}

for (const kind of ["engine-control", "computer-use", "kernel-host", "bridge-tls", "safe-reset", "windows-power", "account-credential-authority", "cli-update", "engine-host", "supervisor"]) {
  test(`${kind} stages fresh Cargo artifacts from the shared target directory`, (t) => verifyPreparer(t, kind))
}
test("the Unix supervisor stages the actual Linux Cargo artifact without an .exe suffix", (t) => verifyPreparer(t, "supervisor", "absolute", "linux"))
test("the Unix supervisor stages the actual Apple Cargo artifact without an .exe suffix", (t) => verifyPreparer(t, "supervisor", "absolute", "darwin"))
test("nested workspaces resolve a relative Cargo target from the build cwd", (t) => verifyPreparer(t, "engine-host", "relative"))
test("the target triple from CARGO_BUILD_TARGET selects the actual Cargo output", (t) => verifyPreparer(t, "kernel-host", "triple"))
test("standalone preparers retain workspace-local Cargo output by default", (t) => verifyPreparer(t, "computer-use", "default"))
test("account credentials retain the explicit Apple target when sharing Cargo output", (t) => verifyPreparer(t, "account-credential-authority", "absolute", "darwin"))
test("the native test preloader validates and exposes artifacts from the shared Cargo target", (t) => verifyPreparer(t, "preload"))

test("Windows copied environments preserve mixed-case Cargo target and triple settings", async () => {
  const { resolveCodevalancheCargoOutputDirectory } = await import("../../scripts/codevalanche-desktop-cargo-target.mjs")
  const workspaceRoot = path.resolve("fixture", "workspace")
  assert.equal(resolveCodevalancheCargoOutputDirectory({
    workspaceRoot,
    platform: "win32",
    env: { cargo_target_dir: "../shared", Cargo_Build_Target: "x86_64-pc-windows-msvc" },
  }), path.resolve(workspaceRoot, "../shared", "x86_64-pc-windows-msvc", "release"))
})

test("CLI-update packaging cleans only its own output, never Cargo's release output", async () => {
  const { readFile } = await import("node:fs/promises")
  const source = await readFile(new URL("../../scripts/prepare-codevalanche-cli-update-package.mjs", import.meta.url), "utf8")
  // The probe mode (and its private cargo-target) is gone: the script builds
  // the release binary only, takes no arguments, and copies the binary out.
  assert.match(source, /if \(process\.argv\.length > 2\) \{\s*throw new Error\("\[cli-update-package\] this script takes no arguments"\)/u)
  assert.doesNotMatch(source, /probeMode|cargo-target"/u)
  // A test output root stays under scratchpad; the only tree removed is the
  // output root itself, inside its allowed root, so Cargo's output is never cleaned.
  assert.match(source, /if \(requestedOutputRoot && !isProbePathInside\(scratchParent, outputRoot\)\) \{/u)
  assert.deepEqual(source.match(/\b(?:safeRemoveProbeTree|rmSync|rm|unlinkSync)\([^)]*\)/gu), ["safeRemoveProbeTree(outputAllowedRoot, outputRoot)"])
  assert.match(source, /copyFileSync\(source, target\)/u)
})
