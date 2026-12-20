import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_ENGINE_HOST_PACKAGE,
  CODEVALANCHE_TERMINAL_LAUNCHER_PACKAGE,
  stageCodevalancheDesktopNativeExePackage,
  verifyCodevalancheDesktopStagedNativeExePackage,
} from "../../scripts/prepare-codevalanche-engine-host-package.mjs"
import { CODEVALANCHE_WHISPER_SERVER_PACKAGE } from "../../scripts/prepare-codevalanche-whisper-server-package.mjs"
import { codevalancheDesktopTauriPayloadPreparerCommands } from "../../scripts/codevalanche-desktop-tauri-build-steps.mjs"
import {
  CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP,
  CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PATHS,
} from "../../scripts/codevalanche-desktop-tauri-payload.mjs"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const buildScriptPath = path.join(repoRoot, "scripts", "build-codevalanche-desktop-tauri-windows.mjs")
const gitSha = "ab".repeat(20)

test("the Tauri resource map owns every native payload and excludes on-demand llama bytes", () => {
  const resources = CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP as Record<string, string>
  const expected = {
    "../../.creator/engine-host-package/": "resources/runtime/engine-host/",
    "../../.creator/engine-control-package/": "resources/runtime/engine-control/",
    "../../.creator/kernel-host-package/": "resources/runtime/kernel-host/",
    "../../.creator/bridge-tls-package/": "resources/runtime/bridge-tls/",
    "../../.creator/safe-reset-package/": "resources/runtime/safe-reset/",
    "../../.creator/windows-power-package/": "resources/runtime/windows-power/",
    "../../.creator/process-supervisor-package/": "resources/runtime/process-supervisor/",
    "../../.creator/whisper-server-package/": "resources/runtime/whisper-server/",
    "../../.creator/account-credential-authority-package/": "resources/runtime/account-credentials/",
    "../../.creator/rust-downloader-package/": "resources/native/",
    "../../.creator/automation-delivery-package/": "resources/native/",
    "../../.creator/updater-verification-package/": "resources/native/",
    "../../.creator/pty-host-package/": "resources/native/",
    "../../.creator/terminal-launcher-package/": "resources/native/",
  }
  for (const [source, destination] of Object.entries(expected)) {
    assert.equal(resources[source], destination, `${source} is not staged to ${destination}`)
  }
  assert.equal(resources["../../public/"], undefined, "the native product serves the verified static export")
  assert.equal(resources["../studio-static/out/"], "resources/app/studio-static/")
  assert.equal(resources["build-info/creator-desktop-build-info.json"], "resources/build-info/creator-desktop-build-info.json")
  const libDesktopSource = Object.entries(resources).find(([, destination]) => destination === "resources/app/lib/desktop/")?.[0]
  assert.ok(libDesktopSource && path.isAbsolute(libDesktopSource) && libDesktopSource.endsWith("native-lib-desktop/"))
  assert.equal(Object.values(resources).some(destination => /runtime\/node|\.next\/standalone|app\/desktop\/bridge/u.test(destination)), false)
  // On Windows a stage on another drive has an absolute relative() result.
  const outsideCheckout = (stage: string) => {
    const rel = path.relative(repoRoot, stage)
    return path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)
  }
  assert.equal(outsideCheckout(repoRoot), false)
  assert.equal(outsideCheckout(path.join(repoRoot, "..cache")), false)
  assert.equal(outsideCheckout(path.join(repoRoot, "nested", "stage")), false)
  assert.equal(outsideCheckout(path.join(repoRoot, "..", "sibling")), true)
  assert.equal(
    outsideCheckout(CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PATHS.appStageDir),
    true,
    "deep NSIS resource sources must stage outside the worktree path",
  )
  assert.equal(Object.keys(resources).some((source) => source.includes("llama-server-package")), false)
  assert.equal(Object.values(resources).some((target) => target.includes("grok-build")), false)
})

test("the Rust terminal launcher replaces the node launcher (FN-7)", () => {
  assert.equal(CODEVALANCHE_TERMINAL_LAUNCHER_PACKAGE.exeFile, `codevalanche-terminal${process.platform === "win32" ? ".exe" : ""}`)
  const workspace = ["desktop", "native", "rust"]
  assert.deepEqual(CODEVALANCHE_TERMINAL_LAUNCHER_PACKAGE.workspace, workspace)
  assert.equal(CODEVALANCHE_TERMINAL_LAUNCHER_PACKAGE.crate, "codevalanche-desktop-host-domain")
  const hostDir = path.join(repoRoot, "desktop", "domains", "host")
  const manifest = readFileSync(path.join(hostDir, "Cargo.toml"), "utf8")
  const relativeWorkspace = /^workspace\s*=\s*"([^"]+)"$/m.exec(manifest)?.[1]
  assert.ok(relativeWorkspace)
  assert.equal(path.resolve(hostDir, relativeWorkspace), path.join(repoRoot, ...workspace))
  assert.match(manifest, /^name\s*=\s*"codevalanche-desktop-host-domain"$/m)
  assert.match(readFileSync(path.join(repoRoot, ...workspace, "Cargo.toml"), "utf8"), /"\.\.\/\.\.\/domains\/host"/u)
  assert.deepEqual([...CODEVALANCHE_TERMINAL_LAUNCHER_PACKAGE.cargoArguments], ["--locked", "--bin", "codevalanche-terminal"])
  const host = readFileSync(path.join(repoRoot, "desktop/domains/host/src/bin/codevalanche-terminal.rs"), "utf8")
  assert.match(host, /terminal::run\(/u)
  // The shell resolves the staged launcher beside the other native hosts.
  const composition = readFileSync(path.join(repoRoot, "desktop/src-tauri/src/native_composition/fn7.rs"), "utf8")
  assert.match(composition, /\.join\("native"\)/u)
  assert.match(composition, /codevalanche-terminal\{\}/u)
})

test("the installer ships the pinned chat templates and their licence (R16 / H-L10B-08)", async () => {
  const { CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG } = await import("../../lib/desktop/codevalancheDesktopLocalAiCatalog.ts")
  const resources = CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP as Record<string, string>
  assert.equal(resources["../chat-templates/"], "resources/runtime/chat-templates/")
  const source = path.resolve(repoRoot, "desktop", "src-tauri", "../chat-templates/")
  const overrides = CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG.flatMap((model) =>
    model.gguf?.chatTemplateOverride ? [model.gguf.chatTemplateOverride] : [])
  assert.ok(overrides.length > 0, "the catalog binds at least the DeepSeek R1 template")
  for (const override of overrides) {
    // Every bound template and its licence is a file the map's directory ships,
    // byte-identical to its pin: what the installer carries is what launches.
    for (const [file, pin] of [[override.file, override.sha256], [override.license.file, override.license.sha256]]) {
      const bytes = readFileSync(path.join(source, file!))
      assert.equal(createHash("sha256").update(bytes).digest("hex"), pin, `${file} ships with its pinned bytes`)
    }
  }
})

test("the Tauri build regenerates native packages before the bundler", () => {
  const source = readFileSync(buildScriptPath, "utf8")
  const bundleIndex = source.indexOf('runTauri(["build"')
  assert.ok(bundleIndex > 0)
  // The preparers come from the table both platforms share, in the Windows order.
  const table = source.indexOf('codevalancheDesktopTauriPayloadPreparerCommands("win32")')
  assert.ok(table > 0 && table < bundleIndex, "the shared preparers run before Tauri packaging")
  const supervisor = source.indexOf('"scripts/prepare-codevalanche-process-supervisor-package.mjs", "--dev"')
  assert.ok(supervisor > 0 && supervisor < table, "the supervisor is staged before the other preparers")
  assert.deepEqual(codevalancheDesktopTauriPayloadPreparerCommands("win32"), [
    ["scripts/prepare-codevalanche-engine-host-package.mjs", "--without-llama-server"],
    ["scripts/prepare-codevalanche-whisper-server-package.mjs"],
    ["scripts/prepare-codevalanche-vc-runtime-package.mjs"],
    ["scripts/prepare-codevalanche-natural-voice-package.mjs"],
    ["scripts/build-codevalanche-codex-job-launcher.mjs"],
    ["scripts/prepare-codevalanche-codex-cli-package.mjs"],
    ["scripts/prepare-codevalanche-engine-control-package.mjs"],
    ["scripts/prepare-codevalanche-kernel-host-package.mjs"],
    ["scripts/prepare-codevalanche-bridge-tls-package.mjs"],
    ["scripts/prepare-codevalanche-safe-reset-package.mjs"],
    ["scripts/prepare-codevalanche-cli-update-package.mjs"],
    ["scripts/prepare-codevalanche-account-credential-authority-package.mjs"],
    ["scripts/prepare-codevalanche-windows-power-package.mjs"],
    ["scripts/prepare-codevalanche-computer-use-package.mjs"],
  ])
  assert.match(source, /build-static-studio\.mjs", "--no-stage"/u)
})

test("the Tauri build audits dependencies and verifies unpacked bytes before NSIS", () => {
  const source = readFileSync(buildScriptPath, "utf8")
  const audit = source.indexOf("audit-codevalanche-desktop-runtime-dependencies.mjs")
  const noBundle = source.indexOf('runTauri(["build", "--no-bundle"')
  // b414ebf65 wraps each step in a build observation; the order is unchanged.
  const verify = source.indexOf('const artifactReport = buildObservations.measureSync("verify:prebundle"')
  const nsis = source.indexOf('runTauri(["bundle", "--bundles", "nsis"')
  assert.ok(audit >= 0 && noBundle > audit && verify > noBundle && nsis > verify)
  assert.doesNotMatch(source, /desktop:electron|build-codevalanche-desktop-electron/u)
})

test("build metadata is generated on both the rehearsal and the full branch", () => {
  // Every native build writes its own metadata, including reused rehearsal payloads.
  const source = readFileSync(buildScriptPath, "utf8")
  const call = 'runNpm(["run", "desktop:tauri:build-info"'
  const rehearsalBranch = source.indexOf("if (rehearsal) {", source.indexOf("Build metadata is written for EVERY build"))
  const fullBranch = source.indexOf("} else {", rehearsalBranch)
  const shell = source.indexOf('measureAsync("build:shell"')
  const rehearsalInfo = source.indexOf(call, rehearsalBranch)
  const fullInfo = source.indexOf(call, rehearsalInfo + 1)
  assert.ok(rehearsalBranch > 0 && rehearsalInfo > rehearsalBranch && rehearsalInfo < fullBranch)
  const prepare = source.indexOf('runNode(["scripts/prepare-codevalanche-process-supervisor-package.mjs", "--dev"]', fullBranch)
  assert.ok(prepare > fullBranch && fullInfo > prepare && fullInfo < shell)
  assert.equal(source.indexOf(call + ', "--", "--rehearsal"]'), rehearsalInfo)
  assert.equal(source.indexOf(call + ', "--", "--staged-supervisor"]'), fullInfo)
  assert.equal(source.indexOf(call), rehearsalInfo)
  assert.equal(source.indexOf(call, fullInfo + 1), -1)
})

test("package.json exposes only the Tauri desktop preparation and build routes", () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"))
  assert.equal(pkg.scripts["desktop:tauri:engine-host:prepare"], "node scripts/prepare-codevalanche-engine-host-package.mjs")
  assert.match(pkg.scripts["desktop:tauri:build:windows"], /build-codevalanche-desktop-tauri-windows\.mjs --payload native/u)
  assert.equal(Object.keys(pkg.scripts).some((name) => name.startsWith("desktop:electron")), false)
})

test("staged native manifests bind exact bytes and reject tampering", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-native-package-"))
  try {
    const sourceRoot = path.join(root, "source")
    const outputRoot = path.join(root, "output")
    mkdirSync(sourceRoot, { recursive: true })
    const sourceExe = path.join(sourceRoot, CODEVALANCHE_ENGINE_HOST_PACKAGE.exeFile)
    writeFileSync(sourceExe, Buffer.from("engine-host-fixture"))
    const staged = stageCodevalancheDesktopNativeExePackage({
      outputRoot,
      exePath: sourceExe,
      exeFile: CODEVALANCHE_ENGINE_HOST_PACKAGE.exeFile,
      manifestFile: CODEVALANCHE_ENGINE_HOST_PACKAGE.manifestFile,
      schema: CODEVALANCHE_ENGINE_HOST_PACKAGE.schema,
      gitSha,
      licence: "fixture",
      source: {
        command: "cargo build --release",
        crate: "fixture",
        rustcVersion: "rustc fixture",
        workspace: "fixture",
      },
    })
    assert.equal(staged.exeSha256, createHash("sha256").update("engine-host-fixture").digest("hex"))
    assert.equal(verifyCodevalancheDesktopStagedNativeExePackage({
      packageRoot: outputRoot,
      manifestFile: CODEVALANCHE_ENGINE_HOST_PACKAGE.manifestFile,
      schema: CODEVALANCHE_ENGINE_HOST_PACKAGE.schema,
    }).gitSha, gitSha)
    writeFileSync(path.join(outputRoot, CODEVALANCHE_ENGINE_HOST_PACKAGE.exeFile), "tampered")
    assert.throws(() => verifyCodevalancheDesktopStagedNativeExePackage({
      packageRoot: outputRoot,
      manifestFile: CODEVALANCHE_ENGINE_HOST_PACKAGE.manifestFile,
      schema: CODEVALANCHE_ENGINE_HOST_PACKAGE.schema,
    }), /exe_hash_mismatch/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the whisper package keeps its pinned runtime identity", () => {
  assert.equal(CODEVALANCHE_WHISPER_SERVER_PACKAGE.exeFile, "whisper-server.exe")
  assert.equal(CODEVALANCHE_WHISPER_SERVER_PACKAGE.outputDirectoryName, "whisper-server-package")
  assert.match(CODEVALANCHE_WHISPER_SERVER_PACKAGE.schema, /whisper-server/u)
})
