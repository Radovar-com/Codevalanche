// FN-8: what each installer payload profile carries, read from the payload
// manifest itself (no staging), plus the installer and build seams that make a
// payload without Node installable and buildable.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_DESKTOP_STATIC_STUDIO_DESTINATION,
  CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES,
  assertCodevalancheStaticStudioExport,
  planCodevalancheDesktopTauriPayload,
} from "../../scripts/codevalanche-desktop-tauri-payload.mjs"
import { classifyCodevalancheThirdPartyNoticesDestination } from "../../scripts/release/third-party-notices/codevalanche-desktop-third-party-notices.mjs"
import { STATIC_APPLICATION_DOCUMENTS, writeVerifiedStaticStudioManifest } from "../../scripts/astra129/build-static-studio.mjs"
import { codevalancheDesktopTauriStaleResourcePaths } from "../../scripts/codevalanche-desktop-tauri-build-steps.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
// Committed text: a Windows checkout turns LF into CRLF on disk.
// Cargo's executable suffix, the rule the build scripts and the shell's
// `executable!` use: `.exe` on Windows, the bare name on Linux.
const EXE = process.platform === "win32" ? ".exe" : ""
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), "utf8").replace(/\r\n/gu, "\n")

// Both builds prune the stale root resources through the shared list
// (scripts/codevalanche-desktop-tauri-build-steps.mjs), in every release folder.
function assertBuildPrunesRootFile(name: string) {
  const roots = { cargoOutputRoot: path.join(repoRoot, "out"), srcTauriDir: path.join(repoRoot, "desktop", "src-tauri"), repoRoot }
  const stale = codevalancheDesktopTauriStaleResourcePaths(roots)
  for (const directory of [roots.cargoOutputRoot, path.join(roots.srcTauriDir, "target", "release"), path.join(repoRoot, "target", "release")]) {
    assert.ok(stale.includes(path.join(directory, name)), `${name} is not pruned from ${directory}`)
  }
  for (const script of ["scripts/build-codevalanche-desktop-tauri-windows.mjs", "scripts/build-codevalanche-desktop-tauri-linux.mjs"]) {
    assert.match(read(script), /for \(const stale of codevalancheDesktopTauriStaleResourcePaths\(\{ cargoOutputRoot, srcTauriDir, repoRoot \}\)\)/u, script)
  }
}

function shipped(profile: string): string[] {
  const { resources } = planCodevalancheDesktopTauriPayload(profile) as { resources: Record<string, string | null> }
  return Object.values(resources).filter((destination): destination is string => destination !== null).sort()
}

const NODE_BACKEND = [
  "resources/runtime/node/",
  "resources/app/.next/standalone/",
  "resources/app/.next/standalone/public/",
  "resources/app/desktop/bridge/",
]
const RUST_AND_DATA = [
  "resources/runtime/kernel-host/",
  "resources/runtime/engine-host/",
  "resources/runtime/codex-cli/",
  "resources/native/",
  "resources/runtime-packs/codevalanche-pack-signing-public.pem",
  "resources/runtime-packs/codevalanche-harness-manifest-trusted-keys.json",
  "resources/build-info/creator-desktop-build-info.json",
  "THIRD-PARTY-NOTICES.txt",
]

// Runtime packs ship as pinned METADATA only, one descriptor per pack (and its
// signature when present); the payloads themselves come later through the
// downloader. A folder mapping would ship whatever lies in runtime-packs/.
function assertRuntimePackMetadataOnly(profile: string, destinations: string[]) {
  const packs = destinations.filter(destination => destination.startsWith("resources/runtime-packs/"))
  for (const destination of packs) {
    assert.match(destination, /^resources\/runtime-packs\/[^/]+\.(?:pem|json|json\.sig)$/u, `${profile} ships ${destination}`)
  }
  const descriptors = packs.filter(destination => destination.endsWith(".codevalanche-runtime-pack.json"))
  for (const pack of ["whisper-cpp-", "codex-cli-", "llama-cpp-"]) {
    assert.equal(descriptors.filter(destination => destination.startsWith(`resources/runtime-packs/${pack}`)).length, 1, `${profile}: one ${pack} descriptor`)
  }
}

test("native ships no Node backend, only the static pages and native data", () => {
  const native = shipped("native")
  for (const destination of NODE_BACKEND) assert.ok(!native.includes(destination), `native ships ${destination}`)
  assert.ok(native.includes(CODEVALANCHE_DESKTOP_STATIC_STUDIO_DESTINATION))
  assert.ok(native.includes("resources/app/lib/desktop/"), "native lib/desktop data files")
  for (const destination of RUST_AND_DATA) assert.ok(native.includes(destination), `native lacks ${destination}`)
  assertRuntimePackMetadataOnly("native", native)
})

test("full is a native product alias with static pages and no Node backend", () => {
  const full = shipped("full")
  for (const destination of [...RUST_AND_DATA, "resources/app/lib/desktop/"]) {
    assert.ok(full.includes(destination), `full lacks ${destination}`)
  }
  for (const destination of NODE_BACKEND) assert.ok(!full.includes(destination), `full ships ${destination}`)
  assertRuntimePackMetadataOnly("full", full)
  assert.ok(full.includes(CODEVALANCHE_DESKTOP_STATIC_STUDIO_DESTINATION))
  // lib/desktop comes once, from the Node runtime stage, never twice.
  const { resources } = planCodevalancheDesktopTauriPayload("full") as { resources: Record<string, string | null> }
  assert.equal(Object.values(resources).filter(destination => destination === "resources/app/lib/desktop/").length, 1)
})

test("runtime and shell contain only native shell resources", () => {
  const runtime = shipped("runtime")
  assert.ok(!runtime.includes("resources/runtime/node/"))
  for (const destination of NODE_BACKEND.slice(1)) assert.ok(!runtime.includes(destination))
  assert.ok(!runtime.includes(CODEVALANCHE_DESKTOP_STATIC_STUDIO_DESTINATION))
  const shell = shipped("shell")
  for (const destination of [...NODE_BACKEND, CODEVALANCHE_DESKTOP_STATIC_STUDIO_DESTINATION, "resources/app/lib/desktop/"]) {
    assert.ok(!shell.includes(destination), `shell ships ${destination}`)
  }
  assert.deepEqual([...CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES], ["shell", "runtime", "full", "native"])
})

test("every destination any profile ships is classified for the notices", () => {
  for (const profile of CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES) {
    for (const destination of shipped(profile)) {
      assert.notEqual(classifyCodevalancheThirdPartyNoticesDestination(destination), null, `${profile}: ${destination}`)
    }
  }
  assert.equal(classifyCodevalancheThirdPartyNoticesDestination("resources/app/studio-static/_next/x.js"), "next-static-export")
})

test("the static export must carry every page before it is packaged", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fn8-static-export-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  assert.throws(() => assertCodevalancheStaticStudioExport(root), /static page export missing/u)
  // Every page the export must carry except one: the refusal names exactly it.
  const documents = Object.fromEntries(Object.keys(STATIC_APPLICATION_DOCUMENTS).filter(route => route !== "/404").map(route => [route, {}]))
  assert.ok(Object.keys(documents).length >= 2, "the page list is not empty")
  fs.writeFileSync(path.join(root, "studio-static-manifest.json"), JSON.stringify({ documents }))
  assert.throws(() => assertCodevalancheStaticStudioExport(root), /lacks \/404$/u)
  for (const file of Object.values(STATIC_APPLICATION_DOCUMENTS)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), "<html></html>")
  }
  await writeVerifiedStaticStudioManifest(root)
  assert.ok(assertCodevalancheStaticStudioExport(root))
})

test("the native installer embeds no retired Node provider authority", () => {
  assert.equal(fs.existsSync(path.join(repoRoot,"desktop/src-tauri/installer-assets/installer-appcontainer-provider-authority.ps1")),false)
  for(const file of ["installer-hooks.nsh","installer-process-authority.nsh","installer-rollback.nsh","installer-rollback-restore.nsh"]){
    assert.doesNotMatch(read(`desktop/src-tauri/${file}`),/codevalancheDesktop(?:StageProviderAuthority|RunProviderAuthority|RunProviderSnapshot)/u,file)
  }
  assert.match(read("desktop/src-tauri/installer-hooks.nsh"),/codevalancheDesktopStopExactInstalledSidecar/u)
})

test("the build stages no Node and no Next server for the native payload", () => {
  const build = read("scripts/build-codevalanche-desktop-tauri-windows.mjs")
  // No profile ships node.exe: nothing stages, pins or expects a Node runtime.
  assert.doesNotMatch(build, /ensure-codevalanche-desktop-node-runtime|shipsNodeRuntime|expectNodeRuntime|CODEVALANCHE_DESKTOP_NODE_RUNTIME_SOURCE|runtime", "node"/u)
  assert.doesNotMatch(build, /runNpm\(\["run", "build"\]/u)
  assert.match(build, /if \(shipsStaticPages\) runNode\(\["scripts\/astra129\/build-static-studio\.mjs", "--no-stage"\]/u)
  assert.equal(build.match(/assertCodevalancheDesktopPackagedSourceIdentity\((?:pre|post)BundleRoot, sourceIdentity,/gu)?.length, 2, "both identity checks")
  assert.equal(build.match(/verifyCodevalancheDesktopTauriArtifact\(\{/gu)?.length, 2, "both artifact verifications")
  // L9: native is the default profile and the shipped build.
  assert.match(build, /const payloadProfile = options\.payload \|\| "native"/u)
  assert.match(JSON.parse(read("package.json")).scripts["desktop:tauri:build:windows"], /--payload native$/u)
  // The update host ships alone: no npm runtime, no Node beside it.
  assert.doesNotMatch(build, /--without-npm-runtime/u)
  const preparer = read("scripts/prepare-codevalanche-cli-update-package.mjs")
  assert.doesNotMatch(preparer, /npm-runtime|--self-check|probe-registry/u)
  assert.ok(shipped("native").includes("resources/runtime/cli-update/"), "native ships the update host")
})

test("the accounts artifact scan asks a native payload only for the auth config it reads", async (t) => {
  const scanner = await import("../../scripts/verify-codevalanche-accounts-artifact.mjs")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fn8-accounts-scan-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const shared = path.join(root, "resources", "app", "lib", "desktop", "runtime-shared")
  fs.mkdirSync(shared, { recursive: true })
  fs.writeFileSync(path.join(shared, "creator-desktop-auth-config.json"), "{}")
  assert.equal(scanner.resolveCodevalancheDesktopPackagedAuthSurface(root, "native").ok, true)
  // The default scan validates the same native configuration.
  assert.deepEqual(scanner.resolveCodevalancheDesktopPackagedAuthSurface(root).missing, [])
  fs.rmSync(path.join(shared, "creator-desktop-auth-config.json"))
  assert.deepEqual(scanner.resolveCodevalancheDesktopPackagedAuthSurface(root, "native").missing, ["creator-desktop-auth-config.json"])
  const base = ["--root", root, "--expected-installer", "i", "--nsis-receipt", "n", "--receipt", "r"]
  assert.equal(scanner.parseCodevalancheAccountsArtifactScannerArgs([...base, "--payload", "native"]).payload, "native")
  assert.throws(() => scanner.parseCodevalancheAccountsArtifactScannerArgs([...base, "--payload", "nodeless"]), /scanner_argument_value_invalid/u)
  assert.match(read("scripts/build-codevalanche-desktop-tauri-windows.mjs"), /"--receipt", accountsScanReceiptPath,\n {4}"--payload", payloadProfile,/u)
})

test("every payload ships the agent process helper beside the executable, where the shell resolves it", async (t) => {
  const helper = await import("../../scripts/codevalanche-desktop-agent-process-host.mjs")
  const name = helper.CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME
  assert.equal(name, `codevalanche-agent-process-host${EXE}`)
  // Full and native (and the smaller profiles) put it at the install root.
  for (const profile of CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES) {
    const { resources } = planCodevalancheDesktopTauriPayload(profile) as { resources: Record<string, string | null> }
    assert.equal(resources[helper.CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_SOURCE], name, `${profile} ships the helper at the root`)
  }
  assert.equal(classifyCodevalancheThirdPartyNoticesDestination(name), "rust-host")
  // The shell looks for exactly that file next to its own executable.
  const plans = read("desktop/src-tauri/src/native_composition/agents_owners_plans.rs")
  assert.match(plans, /executable!\("codevalanche-agent-process-host"\)/u)
  assert.match(plans, /current_exe\(\)[\s\S]{0,120}exe\.parent\(\)\.map\(\|dir\| dir\.join\(name\)\)/u)

  // The preparer builds the helper from its crate and stages it where the map reads it.
  const preparer = await import("../../scripts/prepare-codevalanche-engine-host-package.mjs")
  const definition = preparer.CODEVALANCHE_AGENT_PROCESS_HOST_PACKAGE
  assert.equal(definition.exeFile, `codevalanche-agent-process-host${EXE}`)
  assert.deepEqual([...definition.cargoArguments], ["--locked", "--bin", "codevalanche-agent-process-host"])
  assert.equal(definition.crate, "codevalanche-agent-process")
  assert.match(read("desktop/native/rust/codevalanche-agent-process/Cargo.toml"), /name = "codevalanche-agent-process-host"/u)
  assert.equal(`../../.creator/${definition.outputDirectoryName}/${name}`, helper.CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_SOURCE)

  // The unpacked payload the gates inspect carries it beside the executable too.
  const { stageCodevalancheDesktopTauriUnpackedPayload } = await import("../../scripts/codevalanche-desktop-tauri-unpacked-staging.mjs")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fn8-helper-stage-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const release = path.join(root, "release")
  fs.mkdirSync(path.join(release, "resources"), { recursive: true })
  fs.writeFileSync(path.join(release, "codevalanche-desktop-shell.exe"), "exe")
  fs.writeFileSync(path.join(release, name), "helper")
  const staged = stageCodevalancheDesktopTauriUnpackedPayload({ cargoOutputRoot: release, stageParent: path.join(root, "stage") })
  assert.equal(fs.readFileSync(path.join(staged, name), "utf8"), "helper")

  // An update moves it aside with the payload and a rollback restores it.
  const items = (source: string, fn: string, call: string) => {
    const body = new RegExp(`Function ${fn}\\r?\\n([\\s\\S]*?)FunctionEnd`, "u").exec(source)?.[1] ?? ""
    const result: string[] = []
    let current = ""
    for (const line of body.split(/\r?\n/u)) {
      const set = /^\s*StrCpy \$CvUpdItem "([^"]+)"/u.exec(line)
      if (set) current = set[1]
      if (line.trim() === `Call ${call}`) result.push(current)
    }
    return result
  }
  const moved = items(read("desktop/src-tauri/installer-rollback.nsh"), "CodevalancheDesktopMoveAsideAll", "CodevalancheDesktopMoveAsideItem")
  const restored = items(read("desktop/src-tauri/installer-rollback-restore.nsh"), "CodevalancheDesktopRollback", "CodevalancheDesktopRestoreItem")
  // The installer only exists for Windows, whatever host reads its script.
  const installed = EXE ? name : `${name}.exe`
  assert.ok(moved.includes(installed) && moved.indexOf(installed) < moved.indexOf("resources"))
  const at = restored.indexOf(installed)
  assert.ok(at > restored.indexOf("resources") && at < restored.length - 1, "restored after resources, before the launcher")
  // The build prunes a stale copy beside the cargo output like the notices.
  assertBuildPrunesRootFile(name)
})

test("every payload ships the Claude permission bridge beside the executable, where the shell resolves it", async (t) => {
  const bridge = await import("../../scripts/codevalanche-desktop-claude-permission-bridge.mjs")
  const name = bridge.CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME
  assert.equal(name, `codevalanche-claude-permission-bridge${EXE}`)
  for (const profile of CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES) {
    const { resources } = planCodevalancheDesktopTauriPayload(profile) as { resources: Record<string, string | null> }
    assert.equal(resources[bridge.CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_SOURCE], name, `${profile} ships the bridge at the root`)
  }
  assert.equal(classifyCodevalancheThirdPartyNoticesDestination(name), "rust-host")
  // The shell looks for exactly that file next to its own executable; a
  // release build never looks anywhere else.
  const tools = read("desktop/src-tauri/src/native_composition/agents_tools.rs")
  assert.match(tools, /executable!\("codevalanche-claude-permission-bridge"\)/u)
  assert.match(tools, /current_exe\(\)\.ok\(\)\?\.parent\(\)\.map\(\|dir\| dir\.join\(name\)\)\?;\n\s*if !cfg!\(debug_assertions\) \|\| shipped\.is_file\(\) \{\n\s*return Some\(shipped\);/u)

  // The preparer builds the bridge from its crate and stages it where the map reads it.
  const preparer = await import("../../scripts/prepare-codevalanche-engine-host-package.mjs")
  const definition = preparer.CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE_PACKAGE
  assert.equal(definition.exeFile, `codevalanche-claude-permission-bridge${EXE}`)
  assert.deepEqual([...definition.cargoArguments], ["--locked", "--bin", "codevalanche-claude-permission-bridge"])
  assert.equal(definition.crate, "codevalanche-claude-permission-bridge")
  assert.deepEqual([...definition.workspace], ["desktop", "native", "rust"])
  assert.match(read("desktop/native/rust/codevalanche-claude-permission-bridge/Cargo.toml"), /name = "codevalanche-claude-permission-bridge"/u)
  assert.ok(fs.existsSync(path.join(repoRoot, "desktop/native/rust/codevalanche-claude-permission-bridge/src/main.rs")), "the crate's default bin is the bridge")
  assert.match(read("desktop/native/rust/Cargo.toml"), /"codevalanche-claude-permission-bridge",/u)
  assert.equal(`../../.creator/${definition.outputDirectoryName}/${name}`, bridge.CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_SOURCE)

  // The unpacked payload the gates inspect carries it beside the executable too.
  const { stageCodevalancheDesktopTauriUnpackedPayload } = await import("../../scripts/codevalanche-desktop-tauri-unpacked-staging.mjs")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fn8-bridge-stage-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const release = path.join(root, "release")
  fs.mkdirSync(path.join(release, "resources"), { recursive: true })
  fs.writeFileSync(path.join(release, "codevalanche-desktop-shell.exe"), "exe")
  fs.writeFileSync(path.join(release, name), "bridge")
  const staged = stageCodevalancheDesktopTauriUnpackedPayload({ cargoOutputRoot: release, stageParent: path.join(root, "stage") })
  assert.equal(fs.readFileSync(path.join(staged, name), "utf8"), "bridge")

  // An update moves it aside with the payload and a rollback restores it.
  const items = (source: string, fn: string, call: string) => {
    const body = new RegExp(`Function ${fn}\\r?\\n([\\s\\S]*?)FunctionEnd`, "u").exec(source)?.[1] ?? ""
    const result: string[] = []
    let current = ""
    for (const line of body.split(/\r?\n/u)) {
      const set = /^\s*StrCpy \$CvUpdItem "([^"]+)"/u.exec(line)
      if (set) current = set[1]
      if (line.trim() === `Call ${call}`) result.push(current)
    }
    return result
  }
  const moved = items(read("desktop/src-tauri/installer-rollback.nsh"), "CodevalancheDesktopMoveAsideAll", "CodevalancheDesktopMoveAsideItem")
  const restored = items(read("desktop/src-tauri/installer-rollback-restore.nsh"), "CodevalancheDesktopRollback", "CodevalancheDesktopRestoreItem")
  // The installer only exists for Windows, whatever host reads its script.
  const installed = EXE ? name : `${name}.exe`
  assert.ok(moved.includes(installed) && moved.indexOf(installed) < moved.indexOf("resources"))
  const at = restored.indexOf(installed)
  assert.ok(at > restored.indexOf("resources") && at < restored.length - 1, "restored after resources, before the launcher")
  // The build prunes a stale copy beside the cargo output like the helper.
  assertBuildPrunesRootFile(name)
})

test("n10 NATIV B2-curat: no payload ships a git guard, and nothing builds one (regula nativă: git rulează ca în CLI-ul agentului)", async () => {
  for (const profile of CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES) {
    const { resources } = planCodevalancheDesktopTauriPayload(profile) as { resources: Record<string, string | null> }
    const guard = Object.entries(resources).filter(([source, destination]) => /git-guard/u.test(source) || (typeof destination === "string" && /git-guard/u.test(destination)))
    assert.deepEqual(guard, [], `${profile}: no git guard in the payload`)
  }
  assert.ok(!fs.existsSync(path.join(repoRoot, "scripts/codevalanche-desktop-git-guard.mjs")), "the guard's resource map is deleted")
  const preparer = await import("../../scripts/prepare-codevalanche-engine-host-package.mjs")
  assert.equal((preparer as Record<string, unknown>).CODEVALANCHE_GIT_GUARD_PACKAGE, undefined, "nothing stages a guard")
  assert.doesNotMatch(read("scripts/prepare-codevalanche-engine-host-package.mjs"), /git.?guard/iu)
  assert.doesNotMatch(read("desktop/native/rust/codevalanche-agent-process/Cargo.toml"), /codevalanche-git-guard/u, "no guard program is built")
  assert.ok(!fs.existsSync(path.join(repoRoot, "desktop/native/rust/codevalanche-agent-process/src/bin/codevalanche-git-guard.rs")))
})
