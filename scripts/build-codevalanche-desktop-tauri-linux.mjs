// Linux x86_64 Tauri build for Codevalanche Desktop, producing a local .deb.
//
// The Linux counterpart of scripts/build-codevalanche-desktop-tauri-windows.mjs.
// It runs the SAME shared steps through the same modules (build environment,
// source identity, version, build info, the Rust payload preparers, the static
// Studio export, the licence notices, the Tauri CLI pinned by the lockfile, the
// unpacked staging) and leaves out only what is Windows by nature: NSIS, the
// installer template and hooks, WebView2, the Visual C++ runtime, PE checks,
// Defender, the update feed and manifest, publishing.
//
// The payload map is derived from the Windows one
// (scripts/codevalanche-desktop-tauri-payload-linux.mjs); the .deb keeps the
// Windows install layout under /usr/lib/codevalanche
// (scripts/codevalanche-desktop-deb.mjs explains why).
//
// It never publishes, signs, uploads or installs. The output is a LOCAL test
// package: not release-bindable, and the shell built here keeps update
// delivery off (sidecar.rs update_feed_url_for_channel).
//
// Usage (on Ubuntu 24.04 x86_64, from the repository root):
//   node scripts/build-codevalanche-desktop-tauri-linux.mjs
//   node scripts/build-codevalanche-desktop-tauri-linux.mjs --reuse-staged   # skip the preparers
//   node scripts/build-codevalanche-desktop-tauri-linux.mjs --stop-after-unpacked
//
// Environment: CARGO_TARGET_DIR (shared target), CODEVALANCHE_DESKTOP_RELEASE_CHANNEL
// (dev|stable, default stable), CODEVALANCHE_DESKTOP_ALLOW_DIRTY_LOCAL_BUILD=1 for
// a build from uncommitted sources, CODEVALANCHE_NATURAL_VOICE_BUNDLE_SOURCE for the
// voice files (scripts/prepare-codevalanche-natural-voice-package.mjs).

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildCodevalancheDesktopBuildEnvironments } from "./codevalanche-desktop-build-env.mjs"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"
import { claimCodevalancheInstallerCargoTarget } from "./codevalanche-desktop-cargo-target-owner.mjs"
import { buildCodevalancheDesktopDeb, CODEVALANCHE_DEB_MAIN_EXECUTABLE, codevalancheDebVersion } from "./codevalanche-desktop-deb.mjs"
import { isCodevalancheElfFile } from "./codevalanche-desktop-elf.mjs"
import { assertCodevalancheDesktopCleanGitBinding } from "./codevalanche-desktop-git-binding.mjs"
import { resolveCodevalancheDesktopBuildChannel } from "./codevalanche-desktop-tauri-release-binding.mjs"
import { assertDisciplineReceipt } from "./release/discipline-receipt-gate.mjs"
import { dailyProbeReceiptFileName, requirePreviousApp, runDailyProbe } from "./release/daily-probe-gate.mjs"
import { displayCodevalancheDesktopVersion, readCodevalancheDesktopVersion } from "./codevalanche-desktop-version.mjs"
import { assertCodevalancheDesktopPackagedSourceIdentity, assertCodevalancheDesktopSourceIdentity } from "./codevalanche-desktop-source-identity.mjs"
import { measureCodevalancheTauriCliIdentity } from "./codevalanche-desktop-build-tool-identity.mjs"
import { withRestoredFileBytes } from "./codevalanche-desktop-tauri-build-files.mjs"
import { stageCodevalancheDesktopTauriUnpackedPayload } from "./codevalanche-desktop-tauri-unpacked-staging.mjs"
import { resolveCodevalancheDesktopSatellitePins, satelliteResourceKey } from "./codevalanche-desktop-satellite-pins.mjs"
import { cleanupCodevalancheDesktopTauriPayload, writeCodevalancheDesktopTauriThirdPartyNotices } from "./codevalanche-desktop-tauri-payload.mjs"
import { resolveCodevalancheDesktopTauriLinuxPayload } from "./codevalanche-desktop-tauri-payload-linux.mjs"
import { verifyCodevalancheCodexCliLinuxPackage } from "./prepare-codevalanche-codex-cli-package-linux.mjs"
import {
  codevalancheDesktopPosixToolchainHomes,
  codevalancheDesktopTauriPayloadPreparerCommands,
  codevalancheDesktopTauriStaleResourcePaths,
} from "./codevalanche-desktop-tauri-build-steps.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const srcTauriDir = path.join(repoRoot, "desktop", "src-tauri")
const argv = new Set(process.argv.slice(2))
const allowed = new Set(["--reuse-staged", "--stop-after-unpacked"])
for (const flag of argv) if (!allowed.has(flag)) throw new Error(`[tauri-build-linux] invalid_argument:${flag}`)
if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error("[tauri-build-linux] this build runs on Linux x86_64 (Ubuntu 24.04) (see README.md, Build from source)")
}
const reuseStaged = argv.has("--reuse-staged")
const allowDirty = process.env.CODEVALANCHE_DESKTOP_ALLOW_DIRTY_LOCAL_BUILD === "1"

const channel = resolveCodevalancheDesktopBuildChannel(process.env)
const { baseBuildEnv: bootstrapEnv } = buildCodevalancheDesktopBuildEnvironments({ sourceEnv: process.env, publish: false })
const commit = allowDirty ? null : assertCodevalancheDesktopCleanGitBinding(repoRoot, bootstrapEnv).head
if (commit) await assertDisciplineReceipt({ repoRoot, commit })
// The unpacked app is tried before it becomes a package; a stop after the unpacked check makes none.
const previousApp = commit && !argv.has("--stop-after-unpacked") ? requirePreviousApp(process.env) : null
const version = readCodevalancheDesktopVersion(repoRoot)
const displayVersion = displayCodevalancheDesktopVersion(version)
const buildLabel = commit ? `${channel}-${commit.slice(0, 12)}` : `dev.linux-${new Date().toISOString().replace(/[-:]/gu, "").slice(0, 15)}`
const distDir = path.join(repoRoot, "dist-tauri-linux")
// A repackaging of the same app version carries a Debian revision (env, digits only).
const debVersion = codevalancheDebVersion(displayVersion, process.env.CODEVALANCHE_DESKTOP_DEB_REVISION)
const packageName = `codevalanche_${debVersion}_amd64.deb`
const { baseBuildEnv } = buildCodevalancheDesktopBuildEnvironments({
  sourceEnv: process.env,
  publish: false,
  metadata: {
    CODEVALANCHE_DESKTOP_BUILD_LABEL: buildLabel,
    ...(commit ? { CODEVALANCHE_DESKTOP_COMMIT: commit } : {}),
    CODEVALANCHE_DESKTOP_CURRENT_VERSION: version,
    CODEVALANCHE_DESKTOP_INSTALLER_NAME: packageName,
    CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: channel,
    CODEVALANCHE_DESKTOP_APP_NAME: "Codevalanche",
    CODEVALANCHE_DESKTOP_INSTALL_DIRECTORY_NAME: "codevalanche",
    CODEVALANCHE_DESKTOP_SIGNED_BUILD: "0",
    CODEVALANCHE_DESKTOP_PUBLISH_BUILD: "0",
    CODEVALANCHE_DESKTOP_SHELL: "tauri",
    CODEVALANCHE_DESKTOP_DIST_DIR: distDir,
    CODEVALANCHE_DESKTOP_INSTALL_IDENTITY: "production",
  },
})
baseBuildEnv.CARGO_TARGET_DIR = path.resolve(repoRoot, baseBuildEnv.CARGO_TARGET_DIR || "desktop/native/rust/target")
claimCodevalancheInstallerCargoTarget({ repoRoot, targetDirectory: baseBuildEnv.CARGO_TARGET_DIR })
delete baseBuildEnv.CARGO_BUILD_TARGET
Object.assign(baseBuildEnv, codevalancheDesktopPosixToolchainHomes(baseBuildEnv, homedir()))
const cargoOutputRoot = resolveCodevalancheCargoOutputDirectory({ workspaceRoot: srcTauriDir, env: baseBuildEnv })
process.once("exit", () => cleanupCodevalancheDesktopTauriPayload())

const log = (line) => console.log(`[tauri-build-linux] ${line}`)
log(`version ${displayVersion} (${version})  channel ${channel}  label ${buildLabel}`)
log(`source ${commit ?? "uncommitted (CODEVALANCHE_DESKTOP_ALLOW_DIRTY_LOCAL_BUILD=1)"}`)
log(`cargo target ${baseBuildEnv.CARGO_TARGET_DIR}`)

runNode(["scripts/contracts/check-agent-actions.mjs"])
const tauriCli = measureCodevalancheTauriCliIdentity({ repoRoot })
log(`tauri cli ${tauriCli.identity.version} ${tauriCli.entryPath}`)

rmSync(distDir, { recursive: true, force: true })
mkdirSync(distDir, { recursive: true })

// The Codex pin first: every later cargo build (engine control, the shell)
// compiles it in (windows_packs::CODEX_SHA256 on Linux).
if (!reuseStaged) runNode(["scripts/prepare-codevalanche-codex-cli-package-linux.mjs"])
const codex = verifyCodevalancheCodexCliLinuxPackage(path.join(repoRoot, ".creator", "codex-cli-package"))
baseBuildEnv.CODEVALANCHE_LINUX_CODEX_SHA256 = codex.entrypointSha256
log(`codex ${codex.engineVersion} pinned ${codex.entrypointSha256}`)

if (!reuseStaged) {
  runNode(["scripts/prepare-codevalanche-process-supervisor-package.mjs", "--dev"])
  runNode(["scripts/write-codevalanche-desktop-build-info.mjs", "--staged-supervisor"])
  // The Windows build's preparer table, Linux entries only
  // (scripts/codevalanche-desktop-tauri-build-steps.mjs). No llama.cpp (an
  // on-demand pack on Windows; none for Linux yet), no ConPTY host.
  for (const preparer of codevalancheDesktopTauriPayloadPreparerCommands("linux")) runNode(preparer)
  if (commit) assertCodevalancheDesktopCleanGitBinding(repoRoot, baseBuildEnv)
  runNode(["scripts/astra129/build-static-studio.mjs", "--no-stage"])
  runNode(["scripts/verify-codevalanche-desktop-engine-control-boot.mjs", "--exe", ".creator/engine-control-package/codevalanche-engine-control"])
} else {
  runNode(["scripts/write-codevalanche-desktop-build-info.mjs", "--staged-supervisor"])
}

const buildInfoPath = baseBuildEnv.CODEVALANCHE_DESKTOP_BUILD_INFO_PATH || path.join(srcTauriDir, "build-info", "creator-desktop-build-info.json")
const sourceIdentity = JSON.parse(readFileSync(buildInfoPath, "utf8")).sourceIdentity
assertCodevalancheDesktopSourceIdentity(sourceIdentity, commit ? { expectedCommit: commit } : {})
runNode(["scripts/write-codevalanche-desktop-release-notes.mjs", "--version", version])

const payload = resolveCodevalancheDesktopTauriLinuxPayload(log)
await writeCodevalancheDesktopTauriThirdPartyNotices(payload, { strict: false, log })
const overlayPath = path.join(distDir, "tauri.payload.linux.json")
writeFileSync(overlayPath, `${JSON.stringify({ version, bundle: { resources: payload.resources } }, null, 2)}\n`)
log(`payload: ${Object.values(payload.resources).filter((value) => value !== null).length} resource entries; dropped for Linux: ${payload.dropped.length}`)

// tauri-build copies resources but never removes vanished ones (see the
// Windows script): prune before the build so the tree means this map.
for (const stale of codevalancheDesktopTauriStaleResourcePaths({ cargoOutputRoot, srcTauriDir, repoRoot })) {
  if (existsSync(stale)) {
    rmSync(stale, { recursive: true, force: true })
    log(`pruned stale resource: ${stale}`)
  }
}

Object.assign(baseBuildEnv, resolveCodevalancheDesktopSatellitePins(repoRoot, {
  shipped: (directory) => typeof payload.resources[satelliteResourceKey(directory)] === "string",
}))
await withRestoredFileBytes(path.join(srcTauriDir, "Cargo.toml"), () => {
  run(process.execPath, [tauriCli.entryPath, "build", "--no-bundle", "--config", overlayPath], srcTauriDir)
})

const stagedRoot = stageCodevalancheDesktopTauriUnpackedPayload({
  cargoOutputRoot,
  mainExecutableName: CODEVALANCHE_DEB_MAIN_EXECUTABLE,
  stagedExecutableName: CODEVALANCHE_DEB_MAIN_EXECUTABLE,
  stageParent: process.env.CODEVALANCHE_DESKTOP_TAURI_STAGE_DIR || tmpdir(),
})
assertCodevalancheDesktopPackagedSourceIdentity(stagedRoot, sourceIdentity, { version, buildLabel, channel })
const verification = verifyCodevalancheDesktopLinuxPayload(stagedRoot, payload)
writeFileSync(path.join(distDir, "codevalanche-desktop-linux-payload.json"), `${JSON.stringify(verification, null, 2)}\n`)
log(`unpacked payload verified: ${verification.files} files, ${verification.executables.length} executables -> ${stagedRoot}`)
if (argv.has("--stop-after-unpacked")) {
  log(`stopped after the unpacked check; run ${path.join(stagedRoot, CODEVALANCHE_DEB_MAIN_EXECUTABLE)} to try it without installing`)
  process.exit(0)
}

if (previousApp) {
  await runDailyProbe({
    repoRoot, previousApp, commit, env: process.env,
    executable: path.join(stagedRoot, CODEVALANCHE_DEB_MAIN_EXECUTABLE),
    receiptPath: path.join(distDir, dailyProbeReceiptFileName("linux")),
  })
}

const deb = buildCodevalancheDesktopDeb({
  stagedRoot,
  outputDirectory: distDir,
  version: debVersion,
  linuxConfigPath: path.join(srcTauriDir, "tauri.linux.conf.json"),
  srcTauriDir,
  workParent: process.env.CODEVALANCHE_DESKTOP_TAURI_STAGE_DIR || tmpdir(),
})
writeFileSync(path.join(distDir, "codevalanche-desktop-linux-build-receipt.json"), `${JSON.stringify({
  schema: "codevalanche.desktop.linux-build-receipt@1",
  generatedAt: new Date().toISOString(),
  releaseBindable: false,
  commit,
  version,
  displayVersion,
  debVersion,
  channel,
  buildLabel,
  tauriCli: tauriCli.identity,
  codex: { engineVersion: codex.engineVersion, entrypointSha256: codex.entrypointSha256 },
  sourceIdentity,
  droppedForLinux: payload.dropped,
  package: { path: deb.debPath, sha256: deb.sha256, sizeBytes: deb.sizeBytes, payloadFiles: deb.payloadFiles, payloadBytes: deb.payloadBytes },
  executables: deb.executables,
}, null, 2)}\n`)
log(`package ${deb.debPath}`)
log(`sha256 ${deb.sha256}  size ${(deb.sizeBytes / 1048576).toFixed(1)} MiB`)
log("not published, not signed, not installed")

// ---------------------------------------------------------------------------

/**
 * What the unpacked tree must hold before it becomes a package: the ELF shell,
 * every planned destination, an executable bit on every ELF image, no Windows
 * binaries, and a Codex tree that still matches its manifest.
 */
function verifyCodevalancheDesktopLinuxPayload(root, plan) {
  const errors = []
  const main = path.join(root, CODEVALANCHE_DEB_MAIN_EXECUTABLE)
  if (!existsSync(main) || !isCodevalancheElfFile(main)) errors.push(`main executable missing or not ELF: ${main}`)
  for (const [source, destination] of Object.entries(plan.resources)) {
    if (destination === null || source.includes("*")) continue
    if (!existsSync(path.join(root, destination))) errors.push(`planned destination missing: ${destination}`)
  }
  const executables = []
  let files = 0
  const walk = (directory) => {
    for (const name of readdirSafe(directory)) {
      const full = path.join(directory, name)
      const metadata = statSync(full)
      if (metadata.isDirectory()) { walk(full); continue }
      files += 1
      const relative = path.relative(root, full).split(path.sep).join("/")
      if (/\.(?:exe|dll)$/iu.test(name)) errors.push(`Windows binary in the Linux payload: ${relative}`)
      if (isCodevalancheElfFile(full)) {
        executables.push(relative)
        if ((metadata.mode & 0o111) === 0 && !/\.so(?:\.\d+)*$/u.test(name)) errors.push(`ELF without an executable bit: ${relative}`)
      }
    }
  }
  walk(root)
  try {
    verifyCodevalancheCodexCliLinuxPackage(path.join(root, "resources", "runtime", "codex-cli"))
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`[tauri-build-linux] payload ERROR ${error}`)
    throw new Error("[tauri-build-linux] linux_payload_verification_failed")
  }
  return { ok: true, files, executables: executables.sort() }
}

function readdirSafe(directory) {
  try {
    return readdirSync(directory).sort()
  } catch {
    return []
  }
}

function runNode(args) {
  run(process.execPath, args, repoRoot)
}

function run(command, args, cwd) {
  log(`$ ${path.basename(command)} ${args.join(" ")}`)
  const result = spawnSync(command, args, { cwd, env: baseBuildEnv, stdio: "inherit" })
  if (result.status !== 0) {
    throw new Error(`[tauri-build-linux] command failed (${result.status ?? result.error?.message}): ${args.join(" ")}`)
  }
}
