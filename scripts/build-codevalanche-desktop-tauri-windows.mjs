// Windows Tauri build for Codevalanche Desktop, producing a Tauri NSIS artifact.
//
// This is the only production desktop build path after the irreversible
// 2026-08-30 Electron deletion.
//
// THE ONE THING THIS BUILD MUST NOT DO IS INVENT A NEW RELEASE CONTRACT.
// Installed 0.1.37–0.1.39 clients read the public feed and promote nothing that
// does not match `installer.{fileName,sizeBytes,sha512}` through the Rust
// updater-verification gate. So this build reuses, UNMODIFIED:
//   * scripts/write-codevalanche-desktop-update-manifest.mjs
//   * scripts/write-codevalanche-desktop-update-feed.mjs
//   * scripts/publish-codevalanche-desktop-public-release.mjs
//   * scripts/verify-codevalanche-desktop-nsis-artifact.mjs
// all driven by CODEVALANCHE_DESKTOP_DIST_DIR plus the installer name. The one
// input they need that the Tauri bundler does not emit is `latest.yml`;
// scripts/write-codevalanche-desktop-tauri-latest-yml.mjs supplies it. Proven
// 2026-08-30 by regenerating the SHIPPED 0.1.39 feed from the shipped installer
// bytes: sha512, sizeBytes, url and fileName all matched the record the
// installed client wrote for itself.
//
// ---------------------------------------------------------------------------
// PAYLOAD PROFILES — what the artifact carries, stated rather than implied
// ---------------------------------------------------------------------------
// Tauri's `bundle.resources` map has NO exclusion filter (electron-builder's
// `files:` negations have no counterpart), and its glob form FLATTENS the
// directory structure. Both facts shape what can be shipped and how:
//
//   shell   — the Tauri executable, the Rust satellites, runtime-pack metadata
//             and icons. No Node sidecar, no Next payload. Fastest; proves the
//             template, the hooks and the artifact chain.
//   runtime — the same payload as `shell`: the packaged Node sidecar it once
//             added is retired, and no profile ships node.exe.
//   full    — the complete Tauri product payload: the Next standalone payload,
//             lib/desktop, desktop/bridge, public, and the CLI-update npm runtime,
//             plus the static export of every page (served by the shell in the
//             on-demand mode the shipped flags select).
//   native  — DEFAULT (L9). `shell` plus the static export of every page and
//             the lib/desktop data files native handlers read. NO node.exe, NO
//             Next standalone, no Node-only runtimes. The shell never launches
//             Node: every route is native (the census is strict), and a native
//             refusal is answered, never relayed. Third-party JavaScript that
//             needs Node uses the person's own installation.
//
// Whatever a run selects, the resulting receipt names the profile and the
// artifact verifier measures what is actually there.
//
// ---------------------------------------------------------------------------
// REHEARSAL MODE
// ---------------------------------------------------------------------------
// `--rehearsal` produces a REAL, installable artifact that is explicitly NOT
// release-bindable: it skips the clean-git-binding assertion and the NSIS
// commit-binding check, and reuses the already-staged `.next/standalone` and
// `.creator/*-package` payloads instead of rebuilding them. It refuses to
// combine with --signed or --publish, and it stamps `releaseBindable: false`
// into the artifact receipt so no downstream step can mistake the result for a
// release candidate. A release build runs without it and re-derives everything.
//
// Usage:
//   node scripts/build-codevalanche-desktop-tauri-windows.mjs --rehearsal
//   node scripts/build-codevalanche-desktop-tauri-windows.mjs --rehearsal --payload full
//   node scripts/build-codevalanche-desktop-tauri-windows.mjs --stop-after-unpacked-verify
//   node scripts/build-codevalanche-desktop-tauri-windows.mjs --publish

import { inspectWindowsPayload, windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { playlistInstallerSourceAlias } from "../teste/lib/installer-source-alias.mjs"
import { tmpdir } from "node:os"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"
import { claimCodevalancheInstallerCargoTarget } from "./codevalanche-desktop-cargo-target-owner.mjs"
import { createCodevalancheBuildDiskMonitor } from "./codevalanche-desktop-build-disk-monitor.mjs"
import { assertCodevalancheBuildDiskSpace } from "./codevalanche-desktop-build-disk.mjs"
import { createHash } from "node:crypto"
import { performance } from "node:perf_hooks"
import { createCodevalancheStageObservations } from "../lib/runtime/codevalancheStageObservations.ts"
import { describeCodevalancheBuildCommand, writeCodevalancheBuildObservations } from "./codevalanche-desktop-build-observations.mjs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { assertCodevalancheDesktopCleanGitBinding } from "./codevalanche-desktop-git-binding.mjs"
import { assertDisciplineReceipt } from "./release/discipline-receipt-gate.mjs"
import { codevalancheDesktopTestBuildInstaller, displayCodevalancheDesktopVersion, readCodevalancheDesktopVersion, refuseCodevalancheDesktopVersionNotAdvanced } from "./codevalanche-desktop-version.mjs"
import { dailyProbeReceiptFileName, requirePreviousApp, runDailyProbe } from "./release/daily-probe-gate.mjs"
import { resolveCodevalancheDesktopSatellitePins, satelliteResourceKey } from "./codevalanche-desktop-satellite-pins.mjs"
import { assertCodevalancheDesktopSourceIdentity, assertCodevalancheDesktopPackagedSourceIdentity, assertCodevalancheDesktopSourceUnchanged } from "./codevalanche-desktop-source-identity.mjs"
import {
  withRestoredFileBytes,
  writePayloadPathBudget,
} from "./codevalanche-desktop-tauri-build-files.mjs"
import {
  buildCodevalancheDesktopBuildEnvironments,
  readWindowsEnvValue,
} from "./codevalanche-desktop-build-env.mjs"
import {
  resolveCodevalancheDesktopBuildChannel,
  resolveCodevalancheDesktopTauriReleaseBindingState,
} from "./codevalanche-desktop-tauri-release-binding.mjs"
import { stageCodevalancheDesktopTauriUnpackedPayload, cleanupCodevalancheDesktopTauriUnpackedPayload } from "./codevalanche-desktop-tauri-unpacked-staging.mjs"
import { openCodevalancheDesktopNsisPayloadExtraction } from "./codevalanche-desktop-nsis-payload-extraction.mjs"
import { measureCodevalancheTauriCliIdentity } from "./codevalanche-desktop-build-tool-identity.mjs"
import { writeCodevalancheDesktopTauriLatestYml } from "./write-codevalanche-desktop-tauri-latest-yml.mjs"
import { writeCodevalancheDesktopSupplyChainEvidence } from "./codevalanche-desktop-supply-chain-evidence.mjs"
import { collectCodevalancheDesktopNsisInstallerSources } from "./codevalanche-desktop-nsis-installer-sources.mjs"
import { verifyCodevalancheDesktopTauriArtifact } from "./verify-codevalanche-desktop-tauri-artifact.mjs"
import {
  CODEVALANCHE_CODEX_CLI_RESOURCE_SUBPATH,
  verifyCodevalancheDesktopCodexCliPayload,
} from "./verify-codevalanche-desktop-codex-cli-payload.mjs"
import {
  cleanupCodevalancheDesktopTauriPayload,
  CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES,
  resolveCodevalancheDesktopTauriPayload,
  writeCodevalancheDesktopTauriThirdPartyNotices,
} from "./codevalanche-desktop-tauri-payload.mjs"
import {
  codevalancheDesktopTauriPayloadPreparerCommands,
  codevalancheDesktopTauriStaleResourcePaths,
} from "./codevalanche-desktop-tauri-build-steps.mjs"
import { assertCodevalancheDesktopVcRuntime } from "./codevalanche-desktop-vc-runtime.mjs"
import { applyPlaylistBridgeOverride } from "./codevalanche-playlist-bridge-override.mjs"
import { normalizeQaPackageSources, playlistMissionCliPackage } from "./codevalanche-playlist-mission-cli-package.mjs"
import { describeCodevalancheDesktopUpdateFeedTrustForLocalBuild } from "./release/update-feed-trust-gate.mjs"
import { DEFENDER_SCAN_RECEIPT_FILE_NAME, scanInstallerWithDefender } from "./release/defender-installer-scan.mjs"
import { acquireBuildLease, finalizePlaylistBuild, resolvePlaylistBuildDistDirectory } from "./codevalanche-playlist-build-gate.mjs"

const observationOrigin = { at: new Date().toISOString(), monotonicMs: performance.now() }
const repoRoot = fileURLToPath(new URL("..", import.meta.url))
// Keep the sharing-conflict descriptor alive through every exit cleanup.
const playlistBuildLease = acquireBuildLease()
process.once("exit", () => playlistBuildLease.release({ processExiting: true }))
import { checkJournalBudget, verifyRepairs } from './release/verify-candidate-repairs.mjs'
const argv = process.argv.slice(2)
const flags = new Set()
const options = {}
for (let index = 0; index < argv.length; index += 1) {
  const token = argv[index]
  if (!token.startsWith("--")) throw new Error(`[tauri-build] invalid_argument:${token}`)
  const name = token.slice(2)
  const next = argv[index + 1]
  if (next !== undefined && !next.startsWith("--")) {
    options[name] = next
    index += 1
  } else {
    flags.add(name)
  }
}
const allowedFlags = new Set(["publish", "signed", "stop-after-unpacked-verify", "rehearsal", "allow-production-identity-in-rehearsal"])
const allowedOptions = new Set(["payload", "install-identity"])
for (const flag of flags) {
  if (!allowedFlags.has(flag)) throw new Error(`[tauri-build] invalid_argument:--${flag}`)
}
for (const option of Object.keys(options)) {
  if (!allowedOptions.has(option)) throw new Error(`[tauri-build] invalid_argument:--${option}`)
}

const signed = flags.has("signed")
const publish = flags.has("publish")
const rehearsal = flags.has("rehearsal")
const stopAfterUnpackedVerify = flags.has("stop-after-unpacked-verify")
const payloadProfile = options.payload || "native"
if (!CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES.includes(payloadProfile)) {
  throw new Error(`[tauri-build] invalid_payload_profile:${payloadProfile}`)
}
// Whether the installer carries the static export of every page.
const shipsStaticPages = payloadProfile === "full" || payloadProfile === "native"
// A rehearsal artifact must not carry the shipped product's INSTALL IDENTITY.
// The production template writes the real uninstall entry (DisplayName,
// InstallLocation, UninstallString) into HKCU\...\Uninstall\ea2317f8-…, so
// installing a rehearsal build with that identity would repoint the owner's
// real Apps-&-Features entry at a scratch directory. `--install-identity
// rehearsal` generates a variant template with its own GUID and its own default
// directory, so an install rehearsal touches nothing the product owns.
const installIdentity = options["install-identity"] || "production"
if (!["production", "rehearsal"].includes(installIdentity)) {
  throw new Error(`[tauri-build] invalid_install_identity:${installIdentity}`)
}
if (installIdentity === "rehearsal" && !flags.has("rehearsal")) {
  throw new Error("[tauri-build] install_identity_rehearsal_requires_rehearsal_build")
}

// -- THE REHEARSAL <-> IDENTITY INVARIANT ------------------------------------
//
// Two ways to get this pairing wrong, and only one of them is loud on its own.
//
// A rehearsal build that quietly carries the PRODUCTION install identity writes
// the real product's uninstall entry (DisplayName, InstallLocation,
// UninstallString) into HKCU\...\Uninstall\ea2317f8-…, so installing it repoints
// the owner's real Apps-&-Features entry at wherever the rehearsal put it. That
// is a destructive side effect of a test, and until now it was the DEFAULT —
// `installIdentity` fell back to "production" and nothing said so.
//
// The sitting builds genuinely need production identity: the owner installs them
// over the real product. So the combination stays available — but it has to be
// ASKED FOR by name, and the receipt has to say it was asked for. An operator
// reading a receipt can then tell "this artifact was deliberately built to
// install as the real product" from "somebody forgot a flag".
const productionIdentityInRehearsal = flags.has("allow-production-identity-in-rehearsal")
if (rehearsal && installIdentity === "production" && !productionIdentityInRehearsal) {
  throw new Error(
    "[tauri-build] rehearsal_build_refuses_production_identity: a --rehearsal build carrying the "
    + "PRODUCTION install identity writes the real product's uninstall entry, so installing it "
    + "repoints the owner's real Apps & Features entry. Pass "
    + "--allow-production-identity-in-rehearsal to say that is intended (the sitting builds do), "
    + "or --install-identity rehearsal for an isolated artifact.",
  )
}
if (productionIdentityInRehearsal && !rehearsal) {
  throw new Error("[tauri-build] allow_production_identity_in_rehearsal_requires_rehearsal_build")
}
// The reverse can never be legitimate: a release-bindable artifact carries the
// shipped identity by definition, so a rehearsal identity on one would publish an
// installer that cannot upgrade the product it claims to be.
if (!rehearsal && installIdentity === "rehearsal") {
  throw new Error("[tauri-build] release_bindable_build_cannot_carry_rehearsal_identity")
}
// S2-UPDATE review B1: a local build may proceed with an unusable compiled
// update-feed trust list, but says so loudly; the publisher refuses to publish it.
{
  const feedTrustWarning = describeCodevalancheDesktopUpdateFeedTrustForLocalBuild()
  if (feedTrustWarning) console.warn(`[tauri-build]
${feedTrustWarning}`)
}
const allowDirtyLocalBuild = readWindowsEnvValue(
  process.env,
  "CODEVALANCHE_DESKTOP_ALLOW_DIRTY_LOCAL_BUILD",
) === "1"
const target = windowsTarget()
const crossCompile = target.arch !== process.arch
if (crossCompile && publish) throw new Error("[tauri-build] native_engine_boot_required_for_publish")
const { releaseBindable } = resolveCodevalancheDesktopTauriReleaseBindingState({
  rehearsal,
  allowDirtyLocalBuild,
  crossCompile,
})

if (stopAfterUnpackedVerify && (signed || publish)) {
  throw new Error("[tauri-build] stop_after_unpacked_verify_conflict")
}
if (allowDirtyLocalBuild && (signed || publish)) {
  throw new Error("[tauri-build] dirty_local_build_cannot_sign_or_publish")
}
if (rehearsal && (signed || publish)) {
  throw new Error("[tauri-build] rehearsal_builds_cannot_sign_or_publish")
}
if (signed) {
  // Certificate signing is deferred by owner decision (mandate, 2026-08-30).
  // Refusing here is the same refusal the Electron lane owes, made explicit
  // rather than producing an artifact labelled "signed" that carries no
  // signature.
  throw new Error("[tauri-build] signed_builds_require_a_certificate_which_is_deferred_by_owner_decision")
}

const { baseBuildEnv: bootstrapBaseBuildEnv } = buildCodevalancheDesktopBuildEnvironments({
  sourceEnv: process.env,
  publish,
})
// A release build binds the artifact to an exact clean HEAD. A rehearsal build
// states that it did not, rather than pretending the binding exists.
// APP-03: no channel named = the public stable build; dev only when named.
const releaseChannel = resolveCodevalancheDesktopBuildChannel(process.env)
const gitBinding = rehearsal
  ? { head: null }
  : assertCodevalancheDesktopCleanGitBinding(repoRoot, bootstrapBaseBuildEnv)
const commit = gitBinding.head
if (releaseBindable) await assertDisciplineReceipt({ repoRoot, commit })
// The unpacked app is tried before NSIS; a stop after the unpacked check makes no installer.
const previousApp = releaseBindable && !stopAfterUnpackedVerify ? requirePreviousApp(process.env) : null

// Owner 20 Oct 2026: simple numbering from 1.0.0. Every channel builds exactly
// the version package.json declares (three plain numbers, mirrored in
// tauri.conf.json and the shell's Cargo.toml/Cargo.lock, which must agree).
// Each EXE gets its own number from `npm run desktop:version:next`, committed
// before the build; the commit count no longer numbers anything and the sha
// rides only on the build label.
const version = readCodevalancheDesktopVersion(repoRoot)
if (!rehearsal) console.log('[tauri-build] verified repairs', verifyRepairs(repoRoot, commit, version))
const buildLabel = normalizeBuildLabel(
  process.env.CODEVALANCHE_DESKTOP_BUILD_LABEL
  // The channel word before the sha keeps the version comparison from folding
  // an all-digit sha into the build number (codevalancheDesktopUpdateStatus.ts).
  || (commit ? `${releaseChannel}-${commit.slice(0, 12)}` : createBuildLabel(`tauri.${payloadProfile}`)),
)
// A test build (`1.1.69+1`) is named the way people read it: Setup-1.1.69.1-….
const installerName = `Codevalanche-Desktop-Setup-${displayCodevalancheDesktopVersion(version)}-${buildLabel}${target.arch === "arm64" ? "-arm64" : ""}.exe`
const displayName = "Codevalanche"
const installDirectoryName = "Codevalanche"

const distDir = resolvePlaylistBuildDistDirectory({ repoRoot })
const srcTauriDir = path.join(repoRoot, "desktop", "src-tauri")
const installerPath = path.join(distDir, installerName)
const nsisReceiptPath = path.join(distDir, "codevalanche-desktop-nsis-receipt.json")
const accountsScanReceiptPath = path.join(distDir, "codevalanche-accounts-artifact-scan-receipt.json")
const artifactReceiptPath = path.join(distDir, "codevalanche-desktop-tauri-artifact-receipt.json")
const buildReceiptPath = path.join(distDir, "codevalanche-desktop-tauri-build-receipt.json")
const updateManifestPath = path.join(distDir, "creator-desktop-update-manifest.json")
const configOverlayPath = path.join(distDir, `tauri.payload.${payloadProfile}.json`)

const { baseBuildEnv } = buildCodevalancheDesktopBuildEnvironments({
  sourceEnv: process.env,
  publish,
  metadata: {
    CODEVALANCHE_DESKTOP_BUILD_LABEL: buildLabel,
    ...(commit ? { CODEVALANCHE_DESKTOP_COMMIT: commit } : {}),
    CODEVALANCHE_DESKTOP_CURRENT_VERSION: version,
    CODEVALANCHE_DESKTOP_INSTALLER_NAME: installerName,
    CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: releaseChannel,
    CODEVALANCHE_DESKTOP_APP_NAME: displayName,
    CODEVALANCHE_DESKTOP_INSTALL_DIRECTORY_NAME: installDirectoryName,
    CODEVALANCHE_DESKTOP_SIGNED_BUILD: "0",
    CODEVALANCHE_DESKTOP_PUBLISH_BUILD: publish ? "1" : "0",
    CODEVALANCHE_DESKTOP_SHELL: "tauri",
    CODEVALANCHE_DESKTOP_DIST_DIR: distDir,
  },
})
// Canonicalize once: Cargo runs from several different workspaces. Their
// independent fingerprints and release profiles remain under a common root.
baseBuildEnv.CODEVALANCHE_DESKTOP_WINDOWS_ARCH = target.arch
const tauriTargetArgs = crossCompile || process.env.CARGO_BUILD_TARGET || target.arch === "arm64"
  ? ["--target", target.triple] : []
if (tauriTargetArgs.length) baseBuildEnv.CARGO_BUILD_TARGET = target.triple
const inheritedCargoTarget = readWindowsEnvValue(baseBuildEnv, "CARGO_TARGET_DIR")
for (const key of Object.keys(baseBuildEnv)) {
  if (key.toUpperCase() === "CARGO_TARGET_DIR") delete baseBuildEnv[key]
}
baseBuildEnv.CARGO_TARGET_DIR = path.resolve(repoRoot, inheritedCargoTarget || "desktop/native/rust/target")
claimCodevalancheInstallerCargoTarget({ repoRoot, targetDirectory: baseBuildEnv.CARGO_TARGET_DIR })
if (!rehearsal && !crossCompile) console.log('[tauri-build] J200', checkJournalBudget(repoRoot, baseBuildEnv))
const cargoOutputRoot = resolveCodevalancheCargoOutputDirectory({ workspaceRoot: srcTauriDir, env: baseBuildEnv })
// Conservative additional headroom, not a qualification of the Windows peak.
// Grouped by volume so separate staging disks are checked independently.
const diskPreflight = assertCodevalancheBuildDiskSpace({ locations: [
  { path: repoRoot, requiredBytes: payloadProfile === "full" ? 2_000_000_000 : 500_000_000 },
  { path: baseBuildEnv.CARGO_TARGET_DIR, requiredBytes: 8_000_000_000 },
  { path: process.env.CODEVALANCHE_DESKTOP_TAURI_APP_STAGE_DIR || tmpdir(), requiredBytes: 1_000_000_000 },
  { path: process.env.CODEVALANCHE_DESKTOP_TAURI_STAGE_DIR || process.env.CODEVALANCHE_DESKTOP_TAURI_UNPACKED_ROOT || tmpdir(), requiredBytes: 2_000_000_000 },
] })
for (const volume of diskPreflight.volumes) {
  console.log(`[tauri-build] disk: need ${(volume.requiredBytes / 1e9).toFixed(2)} GB, have ${(volume.availableBytes / 1e9).toFixed(2)} GB`)
}
process.once("exit", () => cleanupCodevalancheDesktopTauriPayload())
const diskStages = []
const diskMonitor = createCodevalancheBuildDiskMonitor({ volumes: diskPreflight.volumes })
await diskMonitor.ready
const diskReceiptPath = path.join(distDir, "codevalanche-desktop-build-disk.json")
function writeDiskStage() {
  diskStages.push(diskMonitor.endStage())
  writeCodevalancheBuildObservations(diskReceiptPath, {
    schema: "codevalanche.build-disk-observations@1",
    qualification: "sampled-volume-observations-only",
    preflight: diskPreflight,
    stages: diskStages,
  })
}
function measureDiskStageSync(name, work) {
  diskMonitor.beginStage(name)
  try { return work() } finally { writeDiskStage() }
}

const buildObservationsPath = path.join(distDir, "codevalanche-desktop-build-observations.json")
const observedTools = { node: { version: process.version, sha256: createHash("sha256").update(readFileSync(process.execPath)).digest("hex") }, tauriCli: null, sevenZip: null }
let observedInstaller = null
const buildObservations = createCodevalancheStageObservations({
  started: observationOrigin,
  identity: { sourceCommit: releaseBindable ? commit : null, productVersion: version, channel: releaseChannel, payloadProfile,
    hostPlatform: process.platform, hostArch: process.arch,
    variant: stopAfterUnpackedVerify ? "unpacked-verification-only" : rehearsal ? "rehearsal" : allowDirtyLocalBuild ? "owner-dirty-build" : "build-pipeline", nodeVersion: process.version, nodeExecutableSha256: observedTools.node.sha256 },
  publish: (receipt) => writeCodevalancheBuildObservations(buildObservationsPath, { ...receipt, tools: observedTools, installer: observedInstaller }),
})
process.once("exit", (code) => {
  const receipt = buildObservations.finish(code === 0 ? "passed" : "failed")
  if (!receipt.complete) console.error("[tauri-build] stage observations incomplete; no performance qualification")
})
console.log("[tauri-build] shell: tauri")
console.log(`[tauri-build] payload profile: ${payloadProfile}`)
console.log(`[tauri-build] label: ${buildLabel}  channel: ${releaseChannel}`)
console.log(`[tauri-build] installer artifact: ${installerName}`)
console.log(`[tauri-build] output root: ${distDir}`)
if (rehearsal) {
  console.log("[tauri-build] REHEARSAL: not git-bound, not release-bindable, staged payloads reused")
}

runNode(["scripts/contracts/check-agent-actions.mjs"], bootstrapBaseBuildEnv)
const tauriCli = buildObservations.measureSync("setup:tauri-cli", () => {
const observedCli = resolveTauriCli()
if (!observedCli.ok) {
  throw new Error(
    `[tauri-build] ${observedCli.error}: add @tauri-apps/cli as an exact devDependency through the `
    + "repository package.json and package-lock.json workflow. "
    + "A globally installed CLI is refused on purpose — the bundler that runs must be the "
    + "bundler the lockfile pins.",
  )
}
  return observedCli
})
observedTools.tauriCli = tauriCli.identity
if (!existsSync(srcTauriDir)) throw new Error("[tauri-build] desktop/src-tauri does not exist")
assertBundleConfigurationMerged()
assertNsisCommandLinesFitStringLimit()
// The deleted shell's payload stage directory is gone after the 2026-08-30
// cutover: the committed tauri.conf.json declares no resources,
// and every remaining --config overlay source is created by its own preparer.

// ---------------------------------------------------------------------------
// Tauri release gates.
// ---------------------------------------------------------------------------
if (publish) runNode(["scripts/guard-codevalanche-desktop-release.mjs", "--final-source"], baseBuildEnv)
runNode(["scripts/audit-codevalanche-desktop-runtime-dependencies.mjs"], baseBuildEnv)

// Each EXE carries its own number: refuse to build a version that is not
// above the one this checkout's last successful build recorded (read before
// the output root is cleared). Rebuilding the same commit is a re-run.
const versionRefusal = refuseCodevalancheDesktopVersionNotAdvanced({
  previousReceipt: readPreviousBuildReceipt(buildReceiptPath),
  version,
  commit,
  rehearsal,
})
if (versionRefusal) throw new Error(`[tauri-build] ${versionRefusal}`)

rmSync(distDir, { recursive: true, force: true })
mkdirSync(distDir, { recursive: true })

// The generated NSIS template must be current with the pinned CLI. A stale
// template is how a Tauri upgrade silently drops one of the four compatibility
// patches, so this is a gate rather than a reminder.
runNode(["scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs", "--check"], baseBuildEnv)

// Build metadata is written for EVERY build, rehearsal included. It is the
// only source the packaged About dialog has for its version, commit and
// channel, it is staged into the bundle by the payload map, and it costs one
// JSON write — so a rehearsal that reused staged payloads no longer produces
// an installed app that answers "Version unavailable".
if (rehearsal) {
  runNpm(["run", "desktop:tauri:build-info", "--", "--rehearsal"], baseBuildEnv)
  // Reused rather than rebuilt, and named so the receipt is honest about it.
  buildObservations.measureSync("reuse:rehearsal-payload-check", () => assertStagedPayloadsPresent(), {
    cache: { state: "unknown", reason: "rehearsal selects staged payloads; producer/cache identity is not claimed" },
  })
} else {
  runNode(["scripts/prepare-codevalanche-process-supervisor-package.mjs", "--dev"], baseBuildEnv)
  runNpm(["run", "desktop:tauri:build-info", "--", "--staged-supervisor"], baseBuildEnv)
  // The payload preparers, declared once for both platforms with their order
  // and reasons (scripts/codevalanche-desktop-tauri-build-steps.mjs).
  for (const preparer of codevalancheDesktopTauriPayloadPreparerCommands("win32")) {
    runNode(preparer, baseBuildEnv)
  }
  assertCodevalancheDesktopCleanGitBinding(repoRoot, baseBuildEnv)
  // The static export of every page, served by the shell (FN-8a manifest).
  if (shipsStaticPages) runNode(["scripts/astra129/build-static-studio.mjs", "--no-stage"], baseBuildEnv)
  if (crossCompile) {
    // A foreign process cannot boot on this host. Validate the actual PE
    // and leave the health probe outstanding on a non-releasable candidate.
    inspectWindowsPayload(path.join(repoRoot, ".creator/engine-control-package"), target.arch)
    console.warn("[tauri-build] engine boot requires the target machine")
  } else {
    runNode([
      "scripts/verify-codevalanche-desktop-engine-control-boot.mjs",
      "--exe", ".creator/engine-control-package/codevalanche-engine-control.exe",
    ], baseBuildEnv)
  }
}
const sourceIdentity = JSON.parse(readFileSync(baseBuildEnv.CODEVALANCHE_DESKTOP_BUILD_INFO_PATH || path.join(srcTauriDir, "build-info", "creator-desktop-build-info.json"), "utf8")).sourceIdentity
assertCodevalancheDesktopSourceIdentity(sourceIdentity, { ...(commit ? { expectedCommit: commit } : {}), requireRelease: releaseBindable && payloadProfile === "full" })
runNode(["scripts/write-codevalanche-desktop-release-notes.mjs", "--version", version], baseBuildEnv)

// The payload map is INJECTED here, never committed into tauri.conf.json:
// tauri-build validates resource sources at cargo build time, so a committed
// map of build artifacts breaks `cargo check` for everyone on the tree. See the
// header of scripts/codevalanche-desktop-tauri-payload.mjs — this exact mistake
// blocked the fleet on 2026-08-30. Staging happens inside this call, BEFORE
// cargo or the bundler is invoked.
const payload = measureDiskStageSync("staging:payload", () => buildObservations.measureSync("staging:payload", () => resolveCodevalancheDesktopTauriPayload(payloadProfile, (line) => console.log(line))))
payload.resources = applyPlaylistBridgeOverride({ resources: payload.resources, repoRoot, sourceCommit: sourceIdentity.git.commit, rehearsal, installIdentity })
const missionCli = playlistMissionCliPackage({ repoRoot, sourceCommit: sourceIdentity.git.commit, rehearsal, installIdentity })
for (const key of Object.keys(baseBuildEnv)) {
  if (key.toUpperCase() === "CODEVALANCHE_PLAYLIST_MISSION_CLI_SHA256") delete baseBuildEnv[key]
}
if (missionCli) {
  if (Object.values(payload.resources).includes(missionCli.destination)) throw new Error("playlist_mission_cli_duplicate_resource")
  payload.resources[missionCli.source] = missionCli.destination
  payload.resources = normalizeQaPackageSources(payload.resources, srcTauriDir)
  baseBuildEnv.CODEVALANCHE_PLAYLIST_MISSION_CLI_SHA256 = missionCli.sha256
}
// Licence notices for every third-party component this payload ships (task
// #169), installed beside the executable. A component without a licence text
// stops the build here, before cargo; a --publish build also refuses the
// reviewed "pending" entries (scripts/release/third-party-notices/).
await buildObservations.measureAsync("staging:licenses", () => writeCodevalancheDesktopTauriThirdPartyNotices(payload, { strict: publish, log: (line) => console.log(line) }))
const overlay = { version, bundle: { resources: payload.resources, windows: { nsis: codevalancheDesktopTestBuildInstaller(version) } } }
if (installIdentity === "rehearsal") {
  const rehearsalTemplate = path.join(distDir, "installer-template.rehearsal.nsi")
  runNode([
    "scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs",
    "--identity", "rehearsal",
    "--output", rehearsalTemplate,
  ], baseBuildEnv)
  overlay.bundle.windows.nsis.template = rehearsalTemplate
  // Its own app identity too, so it never opens the product's data: the
  // identifier names the webview/notification identity and the single-instance
  // lock, and the shell compiled with CODEVALANCHE_DESKTOP_INSTALL_IDENTITY=rehearsal
  // keeps %APPDATA%\creator-desktop-rehearsal, the codevalanche-rehearsal://
  // scheme and no update feed (desktop/src-tauri/src/install_identity.rs).
  overlay.identifier = "com.codevalanche.desktop.shell.rehearsal"
  console.log(`[tauri-build] REHEARSAL IDENTITY: scratch uninstall key, install directory, identifier, data folder, link scheme; no updates`)
}
baseBuildEnv.CODEVALANCHE_DESKTOP_INSTALL_IDENTITY = installIdentity
writeFileSync(configOverlayPath, `${JSON.stringify(overlay, null, 2)}\n`, "utf8")
console.log(
  `[tauri-build] payload: ${Object.keys(payload.resources).length} resource entries`
  + (payload.omitted.length > 0 ? `; omitted: ${payload.omitted.join(", ")}` : ""),
)

// ---------------------------------------------------------------------------
// Phase 1: the application payload, WITHOUT the installer wrapper. Same reason
// as the Electron lane's `--win dir`: every artifact gate runs on the bytes
// BEFORE anything wraps them.
// ---------------------------------------------------------------------------
// PRUNE THE STALE RESOURCE TREE FIRST.
//
// MEASURED 2026-08-30: tauri-build COPIES resources into target/release/resources
// but never REMOVES entries that have vanished from the resource map. A
// `node.exe` dropped from the cli-update pack months earlier (dated 2026-06-23,
// v24.18.0) was still sitting there, so the payload this script stages for
// verification carried a 92 MB file the INSTALLER does not ship — the bundler
// builds from the map, this staging copied the directory.
//
// Two things were wrong with that: the reported unpacked size was inflated, and
// the artifact-shape gate was inspecting files that are not in the artifact —
// which is the worse half, because a gate that looks at the wrong tree can both
// miss real residue and invent phantom findings. Deleting it before the build
// makes the staged tree mean exactly "what the resource map produced".
// The licence notices, the agent process helper and the Claude permission
// bridge are the resources copied to the install ROOT, beside the executable,
// so their stale copies sit next to resources/, not inside it. The list is
// shared with the Linux build (scripts/codevalanche-desktop-tauri-build-steps.mjs).
for (const stale of codevalancheDesktopTauriStaleResourcePaths({ cargoOutputRoot, srcTauriDir, repoRoot })) {
  if (existsSync(stale)) {
    rmSync(stale, { recursive: true, force: true })
    console.log(`[tauri-build] pruned stale resource: ${stale}`)
  }
}

// CV-016 / CV-019: the shell compiles in the SHA-256 of the updater verifier
// and the CLI update host it ships, re-hashed here from the staged bytes.
Object.assign(baseBuildEnv, resolveCodevalancheDesktopSatellitePins(repoRoot, {
  shipped: (directory) => typeof payload.resources[satelliteResourceKey(directory)] === "string",
}))
await buildObservations.measureAsync("build:shell", () => runTauri(["build", "--no-bundle", "--config", configOverlayPath], baseBuildEnv))
const preBundleRoot = measureDiskStageSync("staging:prebundle", () => buildObservations.measureSync("staging:prebundle", () => resolveUnpackedRoot()))
assertCodevalancheDesktopPackagedSourceIdentity(preBundleRoot, sourceIdentity, { version, buildLabel: buildLabel || null, channel: releaseChannel })
console.log(`[tauri-build] pre_bundle payload: ${preBundleRoot}`)

buildObservations.measureSync("verify:path-budget", () => {
  const observedBudget = writePayloadPathBudget(
    preBundleRoot,
    path.join(srcTauriDir, "payload-path-budget.generated.nsh"),
  )
  console.log(
    `[tauri-build] payload path budget: deepest relative ${observedBudget.deepestRelative.length} chars`
    + ` -> install root must be <= ${observedBudget.maxInstallRoot} chars (${observedBudget.deepestRelative})`,
  )
  if (releaseBindable && observedBudget.generatedFileChanged) {
    throw new Error(
      "[tauri-build] payload_path_budget_changed_for_release: commit the regenerated "
      + "desktop/src-tauri/payload-path-budget.generated.nsh and rerun from a clean checkout",
    )
  }
  return observedBudget
})
if (releaseBindable) assertCodevalancheDesktopCleanGitBinding(repoRoot, baseBuildEnv)

// Agent B's round gate, run against the PACKAGED payload rather than the source
// tree. It pins markers that only exist if .next/standalone was rebuilt after the
// round landed - the exact stale-payload failure that would have shipped the old
// chrome to the owner sitting with every other gate green. Optional by path
// (it lives in a fleet scratchpad), mandatory by outcome when present.
runRoundCarriageGate(path.join(preBundleRoot, "resources", "app", ".next", "standalone"))

// Every shipped binary must start on a clean Windows without the Visual C++
// Redistributable (Windows Sandbox showed "VCRUNTIME140.dll was not found",
// 10 Nov 2026). Reads each import table; a first-party gap stops the build.
buildObservations.measureSync("verify:vc-runtime", () => assertCodevalancheDesktopVcRuntime(preBundleRoot, (line) => console.log(`[tauri-build] ${line}`)))

const artifactReport = buildObservations.measureSync("verify:prebundle", () => {
const observedReport = verifyCodevalancheDesktopTauriArtifact({
  root: preBundleRoot,
  expectStaticStudio: shipsStaticPages,
  expectRuntimePacks: true,
  expectThirdPartyNotices: true,
  // Release builds bind the receipt's buildInfo.commit to the exact HEAD the
  // gate later indexes; a rehearsal has no binding (commit is null) and skips it.
  expectedCommit: commit,
})
writeFileSync(artifactReceiptPath, `${JSON.stringify(observedReport, null, 2)}\n`, "utf8")
if (!observedReport.ok) {
  for (const error of observedReport.errors) console.error(`[tauri-build] artifact ERROR ${error}`)
  throw new Error("[tauri-build] tauri_artifact_shape_verification_failed")
}
  return observedReport
}, { describeResult: (report) => ({ bytesProcessed: report.size.payloadBytes, fileCount: report.size.payloadFileCount }) })
console.log(
  `[tauri-build] artifact shape verified: payload=${artifactReport.size.payloadMiB}MiB`
  + ` files=${artifactReport.size.payloadFileCount} residue=0`,
)

// THE SHIPPED CODEX CLI, RE-DERIVED FROM WHAT ACTUALLY LANDED. The staging step
// asserted the closure it wrote; this asserts the closure that came out the
// other side of the bundler, hash by hash. A payload this large is exactly
// where a silent truncation is plausible, and a truncated Codex installs
// cleanly, resolves an executable and only fails at the user's first turn —
// which is the failure this whole change exists to end. `shell` carries no
// runtime payload at all, so it is the one profile with nothing to check.
if (payloadProfile !== "shell") {
  const codexPayload = verifyCodevalancheDesktopCodexCliPayload({
    packageRoot: path.join(
      preBundleRoot,
      "resources",
      CODEVALANCHE_CODEX_CLI_RESOURCE_SUBPATH,
    ),
  })
  if (!codexPayload.ok) {
    for (const failure of codexPayload.failures) {
      console.error(`[tauri-build] codex payload ERROR ${failure}`)
    }
    throw new Error("[tauri-build] bundled_codex_cli_payload_verification_failed")
  }
  console.log(
    `[tauri-build] bundled Codex ${codexPayload.engineVersion} verified: `
    + `${codexPayload.fileCount} files, ${(codexPayload.totalBytes / 1024 / 1024).toFixed(1)}MiB, `
    + `entrypoint sha256=${codexPayload.entrypointSha256}`,
  )
}


if (stopAfterUnpackedVerify) {
  console.log(
    `[tauri-build] unpacked-verification-stop commit=${commit || "unbound"} root=${preBundleRoot} verified=yes`,
  )
  process.exit(0)
}

if (previousApp) {
  await buildObservations.measureAsync("verify:daily-probe", () => runDailyProbe({
    repoRoot, previousApp, commit, env: process.env,
    executable: path.join(preBundleRoot, "Codevalanche.exe"),
    receiptPath: path.join(distDir, dailyProbeReceiptFileName("win32")),
  }))
}

runNode(["scripts/contracts/check-agent-actions.mjs", "--full"], bootstrapBaseBuildEnv)
// ---------------------------------------------------------------------------
// Phase 2: NSIS.
// ---------------------------------------------------------------------------
// The NSIS sources makensis compiles - the template, the hooks and every .nsh
// they !include - hashed for the receipt right before the bundle and again
// right after it: a source that changed while it was compiled is refused.
const installerSourcesInput = {
  repoRoot,
  templatePath: playlistInstallerSourceAlias(repoRoot, overlay.bundle.windows?.nsis?.template ?? path.join(srcTauriDir, "installer-template.nsi"), process.env.CODEVALANCHE_PLAYLIST_BUILD === "1"),
  hooksPath: path.join(srcTauriDir, "installer-hooks.nsh"),
}
const installerSources = buildObservations.measureSync("fingerprint:installer-before", () => collectCodevalancheDesktopNsisInstallerSources(installerSourcesInput), { describeResult: (sources) => ({ fileCount: sources.length }) })
await buildObservations.measureAsync("build:nsis", () => runTauri(["bundle", "--bundles", "nsis", "--config", configOverlayPath], baseBuildEnv))
const installerSourcesAfterBundle = buildObservations.measureSync("fingerprint:installer-after", () => collectCodevalancheDesktopNsisInstallerSources(installerSourcesInput), { describeResult: (sources) => ({ fileCount: sources.length }) })
if (JSON.stringify(installerSourcesAfterBundle) !== JSON.stringify(installerSources)) {
  throw new Error(
    "[tauri-build] installer_sources_changed_during_bundle: an NSIS source changed while makensis "
    + "compiled it, so the installer matches neither hash. Rebuild from a tree nothing is editing.",
  )
}
console.log(`[tauri-build] installer sources hashed: ${installerSources.length} NSIS files`)

// The resource map is no longer read after bundling.
buildObservations.measureSync("cleanup:app-staging", () => cleanupCodevalancheDesktopTauriPayload())
const bundledInstaller = locateBundledNsisInstaller()
console.log(`[tauri-build] bundler produced: ${bundledInstaller}`)
if (path.resolve(bundledInstaller) !== path.resolve(installerPath)) {
  // The installer BASENAME is part of the release contract: the feed's
  // `installer.fileName` is what the installed client matches against the asset
  // it downloads, and verify-codevalanche-desktop-nsis-artifact refuses any name
  // outside /^Codevalanche-Desktop-Setup-.+\.exe$/.
  copyInto(bundledInstaller, installerPath)
  console.log(`[tauri-build] normalized installer name -> ${installerName}`)
}

// `tauri bundle` patches the fixed bundle-type token in the Cargo-output main
// executable before NSIS reads it, then restores the Cargo output before the
// command returns. The Phase-1 snapshot and restored output are both therefore
// `pre_bundle`. Extract the finished installer without executing it; this is the
// only surviving source of the exact `post_bundle` bytes NSIS embedded.
const postBundleExtraction = measureDiskStageSync("extract:installer", () => buildObservations.measureSync("extract:installer", () => openCodevalancheDesktopNsisPayloadExtraction({
  installerPath,
  stageParent: process.env.CODEVALANCHE_DESKTOP_TAURI_STAGE_DIR
    || process.env.CODEVALANCHE_DESKTOP_TAURI_UNPACKED_ROOT,
})))
observedTools.sevenZip = postBundleExtraction.descriptor.tool
const postBundleRoot = postBundleExtraction.payloadRoot
try {
const windowsBinaries = inspectWindowsPayload(postBundleRoot, target.arch)
writeFileSync(path.join(distDir, "windows-binaries.json"), JSON.stringify(windowsBinaries, null, 2) + "\n")
assertCodevalancheDesktopPackagedSourceIdentity(postBundleRoot, sourceIdentity, { version, buildLabel: buildLabel || null, channel: releaseChannel })
console.log(`[tauri-build] post_bundle payload extracted from NSIS: ${postBundleRoot}`)

if (!rehearsal) {
  runNode([
    "scripts/verify-codevalanche-desktop-nsis-artifact.mjs",
    "--output-root", distDir,
    "--expected-name", installerName,
    "--expected-head", commit,
    "--receipt", nsisReceiptPath,
  ], baseBuildEnv)
  runNode([
    "scripts/verify-codevalanche-accounts-artifact.mjs",
    // The unpacked Tauri tree is staged outside the repo (resolveUnpackedRoot);
    // the scanner no longer assumes dist-electron/win-unpacked, so its root is
    // passed explicitly.
    "--root", postBundleRoot,
    "--expected-installer", installerPath,
    "--nsis-receipt", nsisReceiptPath,
    "--receipt", accountsScanReceiptPath,
    "--payload", payloadProfile,
  ], baseBuildEnv)
  // Maintainer, 2 Nov 2026: the installer is unsigned, so a Defender false positive
  // would cost us the user. Every release-bindable build is scanned here and the
  // receipt sits next to the installer; a threat or a scan that could not run is
  // printed loudly but does not stop a test build. The public publish refuses an
  // installer without a clean, fresh receipt for exactly these bytes.
  const defenderReceipt = buildObservations.measureSync("verify:defender", () => scanInstallerWithDefender({
    installer: installerPath,
    updateSignatures: publish || process.env.CODEVALANCHE_DESKTOP_OFFLINE_SCAN !== "1",
  }))
  writeFileSync(path.join(distDir, DEFENDER_SCAN_RECEIPT_FILE_NAME), `${JSON.stringify(defenderReceipt, null, 2)}\n`)
  if (defenderReceipt.result === "clean") {
    console.log(`[tauri-build] Windows Defender: clean (signatures ${defenderReceipt.tool?.signatureVersion ?? "?"}, update ${defenderReceipt.signatureUpdate})`)
  } else {
    console.warn(`[tauri-build] WARNING Windows Defender: ${defenderReceipt.result}${defenderReceipt.reason ? ` (${defenderReceipt.reason})` : ""}. This installer cannot be published until a clean scan: node scripts/release/defender-installer-scan.mjs --installer "${installerPath}"`)
    for (const line of defenderReceipt.outputTail ?? []) console.warn(`[tauri-build]   ${line}`)
  }
} else {
  console.log("[tauri-build] REHEARSAL: NSIS commit-binding, accounts scan and Defender scan skipped (not release-bindable)")
}

const finalArtifactReport = buildObservations.measureSync("verify:postbundle", () => {
const observedReport = verifyCodevalancheDesktopTauriArtifact({
  root: postBundleRoot,
  installer: installerPath,
  expectStaticStudio: shipsStaticPages,
  expectRuntimePacks: true,
  expectThirdPartyNotices: true,
  // Release builds bind the receipt's buildInfo.commit to the exact HEAD the
  // gate later indexes; a rehearsal has no binding (commit is null) and skips it.
  expectedCommit: commit,
})
observedReport.payloadProfile = payloadProfile
observedReport.releaseBindable = releaseBindable
observedReport.omittedPayload = payload.omitted
writeFileSync(artifactReceiptPath, `${JSON.stringify(observedReport, null, 2)}\n`, "utf8")
if (!observedReport.ok) {
  for (const error of observedReport.errors) console.error(`[tauri-build] postbundle ERROR ${error}`)
  throw new Error("[tauri-build] tauri_artifact_final_verification_failed")
}
  return observedReport
}, { describeResult: (report) => ({ bytesProcessed: report.size.payloadBytes, fileCount: report.size.payloadFileCount }) })
const comparison = finalArtifactReport.size.comparison
console.log(
  `[tauri-build] installer=${finalArtifactReport.size.installer.sizeMiB}MiB`
  + ` mandateEstimate=${comparison.mandateEstimateMiB}MiB met=${comparison.mandateEstimateMet}`
  + ` vsShippedElectron=${comparison.reductionVsBaselinePercent}% smaller`,
)

const latestYml = writeCodevalancheDesktopTauriLatestYml({
  installerPath,
  version,
  outputPath: path.join(distDir, "latest.yml"),
})
observedInstaller = { fileName: installerName, sizeBytes: latestYml.sizeBytes, sha512: latestYml.sha512 }
console.log(`[tauri-build] latest.yml sha512=${latestYml.sha512.slice(0, 16)}... size=${latestYml.sizeBytes}`)

runNode(["scripts/write-codevalanche-desktop-update-manifest.mjs"], baseBuildEnv)
const manifest = JSON.parse(readFileSync(updateManifestPath, "utf8"))
if (manifest.installer?.sha512 !== latestYml.sha512) {
  throw new Error("[tauri-build] update_manifest_sha512_disagrees_with_installer")
}
if (manifest.installer?.sizeBytes !== statSync(installerPath).size) {
  throw new Error("[tauri-build] update_manifest_size_disagrees_with_installer")
}
console.log("[tauri-build] update manifest agrees with the artifact on both size and sha512")

if (releaseBindable) assertCodevalancheDesktopSourceUnchanged(repoRoot, sourceIdentity)
writeFileSync(buildReceiptPath, `${JSON.stringify({
  schema: "codevalanche.desktop.tauri-build-receipt@1",
  stageObservations: { qualification: "observation-only", runId: buildObservations.snapshot().runId, fileName: path.basename(buildObservationsPath) },
  generatedAt: new Date().toISOString(),
  shell: "tauri",
  arch: target.arch,
  engineBoot: crossCompile || rehearsal ? "pending" : "passed",
  tauriCli: tauriCli.version,
  tools: {
    tauriCli: tauriCli.identity,
    sevenZip: postBundleExtraction.descriptor.tool,
  },
  nsisExtraction: postBundleExtraction.descriptor,
  payloadProfile,
  omittedPayload: payload.omitted,
  installIdentity,
  productionIdentityInRehearsal,
  rehearsal,
  releaseBindable,
  sourceIdentity,
  commit,
  version,
  buildLabel,
  channel: releaseChannel,
  installer: {
    path: installerPath,
    fileName: installerName,
    sizeBytes: statSync(installerPath).size,
    sha512: latestYml.sha512,
  },
  unpackedRoot: postBundleRoot,
  staticStudio: finalArtifactReport.staticStudio,
  unpackedBytes: finalArtifactReport.size.payloadBytes,
  unpackedFileCount: finalArtifactReport.size.payloadFileCount,
  nsisTemplate: path.join(srcTauriDir, "installer-template.nsi"),
  installerHooks: path.join(srcTauriDir, "installer-hooks.nsh"),
  // [{ path, sha256, sizeBytes }]: what the installer was compiled from.
  installerSources,
}, null, 2)}\n`, "utf8")
console.log(`[tauri-build] build receipt ${buildReceiptPath}`)

if (releaseBindable) {
  await buildObservations.measureAsync("verify:supply-chain", () => writeCodevalancheDesktopSupplyChainEvidence({
    repoRoot,
    distDir,
    preBundleRoot,
    postBundleRoot,
    gitCommit: commit,
    installerPath,
    installerFileName: installerName,
    buildReceiptPath,
    toolIdentities: {
      tauriCli: tauriCli.identity,
      sevenZip: postBundleExtraction.descriptor.tool,
    },
    nsisExtraction: postBundleExtraction.descriptor,
  }))
} else {
  console.log("[tauri-build] supply-chain evidence skipped: build is not release-bindable")
}

const playlistCandidate = finalizePlaylistBuild({ distDir, publish })
console.log(`[tauri-build] playlist acceptance: ${playlistCandidate.acceptance.status}; installed=${playlistCandidate.installed}`)

console.log("")
console.log("[tauri-build] NEXT STEPS (deliberately not automated here):")
console.log("[tauri-build]   npm run desktop:tauri:update-feed")
console.log("[tauri-build]   npm run desktop:tauri:publish:public # requires the explicit publication go")
console.log("[tauri-build] GAPS OWNED ELSEWHERE (not run here, not claimed):")
console.log("[tauri-build]   packaged PTY and shell smokes are owned by their dedicated verification lanes")
console.log("[tauri-build]   installed update+rollback: scripts/codevalanche-tauri-update-rehearsal.mjs")
} finally {
  try {
    buildObservations.measureSync("cleanup:extraction", () => postBundleExtraction.cleanup())
  } finally {
    try {
      buildObservations.measureSync("cleanup:prebundle", () => cleanupCodevalancheDesktopTauriUnpackedPayload(preBundleRoot))
    } finally {
      await diskMonitor.stop()
    }
  }
}

// ---------------------------------------------------------------------------

function assertStagedPayloadsPresent() {
  const required = [
    ...(shipsStaticPages ? [path.join(repoRoot, "desktop", "studio-static", "out", "studio-static-manifest.json")] : []),
    path.join(repoRoot, ".creator", "engine-host-package"),
    path.join(repoRoot, ".creator", "updater-verification-package"),
    path.join(repoRoot, ".creator", "process-supervisor-package"),
    // The shipped Codex CLI. A rehearsal that reuses payloads must not quietly
    // reuse an absent one: shipping it is what puts the GPT models back in the
    // picker, and an artifact without it looks identical from the outside.
    path.join(repoRoot, ".creator", "codex-cli-package", "bin", "codex.exe"),
    path.join(repoRoot, ".creator", "computer-use-package"),
  ]
  const missing = required.filter((entry) => !existsSync(entry))
  if (missing.length > 0) {
    throw new Error(
      `[tauri-build] rehearsal requires already-staged payloads; missing: ${missing.join(", ")}. `
      + "Run the Tauri build without --rehearsal to regenerate them.",
    )
  }
  console.log("[tauri-build] REHEARSAL: reusing already-staged Rust payloads")
}

function assertBundleConfigurationMerged() {
  const configPath = path.join(srcTauriDir, "tauri.conf.json")
  if (!existsSync(configPath)) throw new Error("[tauri-build] desktop/src-tauri/tauri.conf.json is missing")
  let config
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"))
  } catch {
    throw new Error("[tauri-build] desktop/src-tauri/tauri.conf.json is not readable JSON")
  }
  const bundle = config.bundle
  if (!bundle || bundle.active !== true) {
    throw new Error(
      "[tauri-build] tauri.conf.json has no active bundle section — restore the live "
      + `bundle configuration in ${path.join(srcTauriDir, "tauri.conf.json")}`,
    )
  }
  const nsis = bundle.windows?.nsis
  if (!nsis || typeof nsis.installerHooks !== "string" || nsis.installerHooks.trim() === "") {
    throw new Error(
      "[tauri-build] bundle.windows.nsis.installerHooks is not set — the process-stop, "
      + "provider-authority, stale-payload and shortcut-cleanup behaviour of "
      + "installer-hooks.nsh/installer-process-authority.nsh would be silently dropped",
    )
  }
  if (!existsSync(path.resolve(srcTauriDir, nsis.installerHooks))) {
    throw new Error(`[tauri-build] installerHooks file does not exist: ${nsis.installerHooks}`)
  }
  if (typeof nsis.template !== "string" || nsis.template.trim() === "") {
    throw new Error(
      "[tauri-build] bundle.windows.nsis.template is not set — the four Tauri hooks cannot set "
      + "$INSTDIR or the uninstall registry key, so install-directory continuity with the existing "
      + "%LOCALAPPDATA%\\Programs\\Codevalanche install requires a pinned template "
      + "(see docs/decisions/tauri-nsis-installer-compatibility.md)",
    )
  }
  if (!existsSync(path.resolve(srcTauriDir, nsis.template))) {
    throw new Error(`[tauri-build] NSIS template does not exist: ${nsis.template}`)
  }
  // THE FLEET GUARD. On 2026-08-30 the production payload map was committed into
  // tauri.conf.json; tauri-build validates every resource source at CARGO BUILD
  // TIME, every source is a build artifact absent from a fresh checkout, and
  // `cargo check`/`test`/`clippy` therefore failed for the whole crate and
  // blocked every agent on the shared tree. The map now lives in
  // scripts/codevalanche-desktop-tauri-payload.mjs and is injected through the
  // --config overlay. This refuses to build if it ever comes back, so the same
  // outage cannot be re-introduced by a well-meaning "the config should describe
  // the package" edit.
  if (config.bundle?.resources !== undefined) {
    throw new Error(
      "[tauri-build] tauri.conf.json declares bundle.resources — it must not. Every source in the "
      + "payload is a build artifact, and tauri-build validates resource paths at cargo build time, "
      + "so committing them breaks `cargo check` for the whole crate on a fresh checkout. The map "
      + "belongs in scripts/codevalanche-desktop-tauri-payload.mjs and is injected at build time.",
    )
  }
  return config
}

/**
 * Refuses an NSIS command line that stock NSIS would silently truncate.
 *
 * MEASURED 2026-08-30, `makensis /HDRINFO` on both toolchains:
 *   electron-builder's NSIS 3.0.4.1 : NSIS_MAX_STRLEN = 8192 (custom build)
 *   Tauri's NSIS 3.11               : NSIS_MAX_STRLEN = 1024 (stock)
 *
 * desktop/electron/installer.nsh performs its verified process stops by passing
 * one ~7,528-character `powershell.exe -Command "..."` string to nsExec, with a
 * base64 C# P/Invoke helper inside it. That fits electron-builder's NSIS and is
 * TRUNCATED by Tauri's — producing malformed PowerShell, a non-zero exit, and an
 * aborted install that leaves no explanation. It cost a full diagnostic cycle to
 * find, because NSIS neither warns nor errors: it just shortens the string.
 *
 * The Tauri hooks now invoke a `.ps1` FILE instead, so every command line is
 * short. This gate keeps them that way. The budget is deliberately below 1024:
 * `${...}` defines and `$PLUGINSDIR` expand at RUNTIME, after this check sees
 * the source text.
 */
function runRoundCarriageGate(packagedStandalone) {
  const gate = path.join(repoRoot, "scratchpad", "claude-fleet-20260830", "agent-b", "verify-build-carries-round.mjs")
  if (!existsSync(gate)) {
    console.log("[tauri-build] round-carriage gate not present; skipped (fleet scratchpad)")
    return
  }
  if (!existsSync(packagedStandalone)) {
    console.log("[tauri-build] round-carriage gate skipped: this payload profile ships no app")
    return
  }
  runNode([gate, packagedStandalone], baseBuildEnv)
}

function assertNsisCommandLinesFitStringLimit() {
  const budget = 700
  const offenders = []
  for (const name of ["installer-hooks.nsh", "installer-process-authority.nsh", "installer-template.nsi"]) {
    const file = path.join(srcTauriDir, name)
    if (!existsSync(file)) continue
    const lines = readFileSync(file, "utf8").split("\n")
    lines.forEach((line, index) => {
      if (!/nsExec::|ExecWait|ExecShell/u.test(line)) return
      if (line.length > budget) offenders.push(`${name}:${index + 1}:${line.length}`)
    })
  }
  if (offenders.length > 0) {
    throw new Error(
      `[tauri-build] NSIS command line(s) over the ${budget}-character budget: ${offenders.join(", ")}. `
      + "Tauri's bundled NSIS truncates strings at 1024 characters WITHOUT warning, so a long "
      + "-Command line becomes malformed PowerShell and aborts the install. Move the logic into a "
      + "  .ps1 file and invoke it with -File, the way installer-process-authority.ps1 does.",
    )
  }
}

function resolveTauriCli() {
  try {
    const measured = measureCodevalancheTauriCliIdentity({ repoRoot })
    return {
      ok: true,
      entry: measured.entryPath,
      version: measured.identity.version,
      identity: measured.identity,
    }
  } catch (error) {
    return {
      ok: false,
      error: `tauri_cli_identity_invalid:${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

async function runTauri(args, env) {
  const cargoTomlPath = path.join(srcTauriDir, "Cargo.toml")
  await withRestoredFileBytes(cargoTomlPath, () => {
    run(process.execPath, [tauriCli.entry, ...args, ...tauriTargetArgs], env, srcTauriDir)
  })
}

function resolveUnpackedRoot() {
  // MEASURED TRAP, 2026-08-30: `target/release` is NOT the unpacked payload. It
  // is the whole cargo output directory — dependency rlibs, incremental
  // artifacts, PDBs — with `resources/` sitting inside it. Measuring there
  // reported a 1,535 MiB "payload" for a profile whose installer is 29 MiB.
  // The Tauri equivalent of electron-builder's `win-unpacked` is exactly what
  // the installer writes: the main executable plus `resources/`. That is staged
  // here so the size figure means the same thing on both shells.
  const candidates = [cargoOutputRoot]
  const cargoOut = candidates.find((candidate) => existsSync(path.join(candidate, "resources")))
  if (!cargoOut) {
    throw new Error(
      "[tauri-build] could not locate the Tauri build output (no target/release/resources); "
      + "expected resources in the configured Cargo output directory",
    )
  }
  // STAGED OUTSIDE THE REPO, deliberately.
  //
  // MEASURED 2026-08-30: this used to stage into `dist-tauri/unpacked`, which
  // put a ~316 MB copy of the application — including `lib/desktop/**` — inside
  // the repository. `npm run build` then type-checked that copy, where the
  // relative imports cannot resolve, and failed with dozens of
  // `Cannot find module '../../codevalanche/...'` errors pointing at
  // dist-tauri paths. tsconfig.json excludes `dist-electron` and
  // `dist-electron-*` but not `dist-tauri`.
  //
  // Excluding it in tsconfig would fix tsc alone. The real problem is broader: a
  // full second copy of the app inside the tree is a hazard for every tool that
  // walks it — Next's tracer, linters, the gate censuses, ripgrep. So the
  // verification payload now lives outside the repo entirely, and the repo keeps
  // only the installer and the JSON receipts.
  //
  // NOTE FOR THE INTEGRATOR: adding `dist-tauri` to tsconfig.json's exclude list
  // is still worth doing as defence-in-depth, since the installer and receipts
  // remain there. That is a shared-config change, so it is flagged rather than made.
  // A configured root is a staging PARENT, never pre-existing payload bytes.
  // Every invocation receives a fresh child and cleans only that owned child at
  // process exit, so concurrent builds cannot erase or verify one another.
  return stageCodevalancheDesktopTauriUnpackedPayload({
    cargoOutputRoot: cargoOut,
    mainExecutableName: "Codevalanche.exe",
    stageParent: process.env.CODEVALANCHE_DESKTOP_TAURI_STAGE_DIR
      || process.env.CODEVALANCHE_DESKTOP_TAURI_UNPACKED_ROOT,
  })
}

function locateBundledNsisInstaller() {
  const roots = [
    path.join(cargoOutputRoot, "bundle", "nsis"),
  ]
  for (const root of roots) {
    if (!existsSync(root)) continue
    const entries = readDirectorySafe(root)
      .filter((name) => name.toLowerCase().endsWith(".exe"))
      .map((name) => ({ name, mtimeMs: statSync(path.join(root, name)).mtimeMs }))
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
    if (entries.length >= 1) return path.join(root, entries[0].name)
  }
  throw new Error("[tauri-build] no NSIS installer was produced by the Tauri bundler")
}

function readDirectorySafe(directory) {
  try {
    return readdirSync(directory)
  } catch {
    return []
  }
}

function copyInto(source, destination) {
  mkdirSync(path.dirname(destination), { recursive: true })
  writeFileSync(destination, readFileSync(source))
}

function runNpm(args, env) {
  run(process.execPath, [resolveNpmCliPath(), ...args], env)
}

function runNode(args, env) {
  run(process.execPath, args, env)
}

function run(command, args, env, cwd = repoRoot) {
  let childExit = null
  return buildObservations.measureSync(describeCodevalancheBuildCommand(command, args), () => {
    if (typeof diskMonitor !== "undefined" && diskMonitor) diskMonitor.beginStage(describeCodevalancheBuildCommand(command, args))
    let result
    try {
      result = spawnSync(command, args, { cwd, env, stdio: "inherit", windowsHide: true })
    } finally {
      if (typeof diskMonitor !== "undefined" && diskMonitor) writeDiskStage()
    }
    childExit = result.status
    if (result.status !== 0) {
      process.exitCode = result.status || 1
      const detail = result.error?.message ? ` (${result.error.message})` : ""
      throw new Error(`[tauri-build] command failed: ${command} ${args.join(" ")}${detail}`)
    }
  }, { kind: "process", describeResult: () => ({ exitCode: childExit }), describeFailure: () => ({ exitCode: childExit }) })
}

function resolveNpmCliPath() {
  const candidates = [
    process.env.npm_execpath,
    path.join(repoRoot, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  ].filter(Boolean)
  const match = candidates.find((candidate) => existsSync(candidate))
  if (!match) throw new Error("[tauri-build] could not resolve npm-cli.js")
  return match
}

function readPreviousBuildReceipt(receiptPath) {
  try {
    return JSON.parse(readFileSync(receiptPath, "utf8"))
  } catch {
    return null
  }
}

function normalizeBuildLabel(value) {
  const normalized = String(value || "")
    .trim()
    .replace(/^v/iu, "")
    .replace(/[^0-9A-Za-z._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
  return normalized || "dev.local"
}

function createBuildLabel(suffix) {
  const now = new Date()
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    "-",
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
    String(now.getUTCSeconds()).padStart(2, "0"),
  ].join("")
  return `dev.${stamp}-${suffix}`
}
