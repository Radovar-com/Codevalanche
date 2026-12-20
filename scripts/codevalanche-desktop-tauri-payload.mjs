// The Windows Tauri bundle PAYLOAD MAP, and the staging it needs.
//
// WHY THIS LIVES IN A SCRIPT AND NOT IN tauri.conf.json
// -----------------------------------------------------
// FLEET INCIDENT, 2026-08-30: this map was briefly committed into
// `desktop/src-tauri/tauri.conf.json`. `tauri-build` validates every
// `bundle.resources` source at CARGO BUILD TIME, so a path that does not exist
// yet panics the build script — and every one of these sources is a BUILD
// ARTIFACT (`.creator/*-package` and the static Studio export),
// none of which exist in a fresh checkout. The effect was not limited to
// packaging: plain `cargo check`, `cargo test` and `cargo clippy` failed for the
// whole crate, which blocked every agent working on the shared tree. Agent 0
// unblocked it with an empty placeholder directory.
//
// The committed `tauri.conf.json` therefore declares NO `bundle.resources` at
// all. `cargo check` on a fresh clone sees nothing to validate and always
// succeeds. The complete map is injected at build time through the Tauri CLI's
// `--config` overlay by scripts/build-codevalanche-desktop-tauri-windows.mjs,
// which creates and populates everything it points at first.
//
// The rule this encodes, for whoever is tempted to move the map back:
//   a resource path in the committed config is a compile-time dependency for
//   every agent on the tree, not a packaging detail.
//
// RESOURCE MAP SEMANTICS, measured 2026-08-30 against @tauri-apps/cli 2.11.4
// and confirmed against a real staged output:
//   * a source ending in `/` is a directory and is copied RECURSIVELY with its
//     structure preserved under the destination (dot-directories included —
//     nested runtime data keeps its relative paths);
//   * a glob source FLATTENS: every match lands directly in the destination
//     directory, structure discarded (this is what the runtime-pack and icon
//     entries want);
//   * `--config` DEEP-MERGES rather than replacing `bundle.resources`, and an
//     explicit `null` value removes an entry.

import { windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { linkCodevalancheBuildTree } from "./codevalanche-desktop-build-copy.mjs"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME,
  writeCodevalancheDesktopThirdPartyNotices,
} from "./release/third-party-notices/codevalanche-desktop-third-party-notices.mjs"
import {
  CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME,
  CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_SOURCE,
} from "./codevalanche-desktop-agent-process-host.mjs"
import {
  CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME,
  CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_SOURCE,
} from "./codevalanche-desktop-claude-permission-bridge.mjs"
import { codevalancheVcRuntimeResources } from "./codevalanche-desktop-vc-runtime.mjs"
import { STATIC_STUDIO_MANIFEST_FILE, verifyStaticStudioExport } from "./astra129/verify-static-studio-export.mjs"

const target = windowsTarget()
const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const srcTauriDir = path.join(repoRoot, "desktop", "src-tauri")
const appStageKey = createHash("sha256").update(repoRoot.toLowerCase()).digest("hex").slice(0, 12)
const configuredAppStageDir = process.env.CODEVALANCHE_DESKTOP_TAURI_APP_STAGE_DIR
const appStageDir = configuredAppStageDir
  ? path.resolve(configuredAppStageDir)
  : path.join(tmpdir(), `codevalanche-tauri-app-stage-${appStageKey}-${randomUUID()}`)
const ownedAppStages = new Set()

export function cleanupCodevalancheDesktopTauriPayload() {
  for (const directory of ownedAppStages) rmSync(directory, { recursive: true, force: true })
  if (ownedAppStages.size > 0 && !configuredAppStageDir) rmSync(appStageDir, { recursive: true, force: true })
  ownedAppStages.clear()
}

const stagedNativeLibDesktopSource = directoryResourceSource(path.join(appStageDir, "native-lib-desktop"))
/** The ONNX Runtime the package.json pins (onnxruntime-node 1.30.0), Windows CPU library. */
export const CODEVALANCHE_DESKTOP_ONNXRUNTIME_SOURCE = `../../node_modules/onnxruntime-node/bin/napi-v6/win32/${target.arch}/onnxruntime.dll`
/** Where the voice host looks first: `runtime/onnxruntime/<target>/lib/onnxruntime.dll`. */
export const CODEVALANCHE_DESKTOP_ONNXRUNTIME_DESTINATION = `resources/runtime/onnxruntime/${target.triple}/lib/onnxruntime.dll`
/** The natural voice staged for the installer (scripts/prepare-codevalanche-natural-voice-package.mjs). */
export const CODEVALANCHE_DESKTOP_NATURAL_VOICE_SOURCE = "../../.creator/natural-voice-package/"
export const CODEVALANCHE_DESKTOP_NATURAL_VOICE_DESTINATION = "resources/voice/natural/"
/** The verified static export of every page (scripts/astra129/build-static-studio.mjs). */
export const CODEVALANCHE_DESKTOP_STATIC_STUDIO_SOURCE = "../studio-static/out/"
export const CODEVALANCHE_DESKTOP_STATIC_STUDIO_DESTINATION = "resources/app/studio-static/"
// `native` (FN-8): `shell` plus the static export of every page and the
// lib/desktop data files native handlers read. No node.exe, no Next standalone,
// no Node-only runtimes (bridge, CLI-update npm). Node for third-party
// JavaScript agents use the person's own installations.
export const CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES = Object.freeze(["shell", "runtime", "full", "native"])

// Third-party licence notices (task #169), generated per build into the ignored
// build-info/ by writeCodevalancheDesktopTauriThirdPartyNotices - from the
// lockfiles and the payload this map resolves to - and installed BESIDE the
// executable ($INSTDIR\THIRD-PARTY-NOTICES.txt), where a user looks for them.
export const CODEVALANCHE_DESKTOP_TAURI_THIRD_PARTY_NOTICES_SOURCE = `build-info/${CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME}`
const GENERATED_AFTER_RESOLVE_SOURCES = new Set([CODEVALANCHE_DESKTOP_TAURI_THIRD_PARTY_NOTICES_SOURCE])

/**
 * The native production payload. Sources are relative to `desktop/src-tauri`, which
 * is where the Tauri CLI resolves them from.
 */
export const CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP = Object.freeze({
  // Rust authorities, each staged with its sha256 manifest so the packaged
  // smoke can hash-verify the shipped bytes.
  "../../.creator/engine-host-package/": "resources/runtime/engine-host/",
  "../../.creator/engine-control-package/": "resources/runtime/engine-control/",
  "../../.creator/kernel-host-package/": "resources/runtime/kernel-host/",
  "../../.creator/bridge-tls-package/": "resources/runtime/bridge-tls/",
  "../../.creator/safe-reset-package/": "resources/runtime/safe-reset/",
  "../../.creator/windows-power-package/": "resources/runtime/windows-power/",
  "../../.creator/computer-use-package/": "resources/runtime/computer-use/",
  "../../.creator/process-supervisor-package/": "resources/runtime/process-supervisor/",
  "../../.creator/whisper-server-package/": "resources/runtime/whisper-server/",
  // ONNX Runtime for the natural voice and the speech detector, at the exact
  // path the shell's voice host reads (native_fn4_standalone.rs). It used to
  // ride inside the Next standalone's onnxruntime-node; retiring that payload
  // (FN-8) dropped it, and 1.1.43 shipped with the natural voice unable to
  // load: replies went silent (owner, 9 Nov 2026). Only the CPU library: the
  // host runs the CPU execution provider, no DirectML.
  [CODEVALANCHE_DESKTOP_ONNXRUNTIME_SOURCE]: CODEVALANCHE_DESKTOP_ONNXRUNTIME_DESTINATION,
  // The Visual C++ runtime both of them import, beside each, so they start on a
  // clean Windows without the Redistributable (Windows Sandbox, 10 Nov 2026).
  ...codevalancheVcRuntimeResources(),
  // The natural voice itself (owner, 11 Nov 2026: "I want this voice to come in
  // the package"). It is the only voice the app has, so it ships here instead
  // of being a download: resources/voice/natural/<bundle id>/, where the voice
  // host reads it in place (voice/catalog.rs, `bundled_root`). 203 MB, staged
  // and hash-checked by scripts/prepare-codevalanche-natural-voice-package.mjs.
  [CODEVALANCHE_DESKTOP_NATURAL_VOICE_SOURCE]: CODEVALANCHE_DESKTOP_NATURAL_VOICE_DESTINATION,
  "../../.creator/account-credential-authority-package/": "resources/runtime/account-credentials/",
  "../../.creator/codex-job-launcher/codevalanche-codex-job-launcher.exe":
    "resources/runtime/codex-job-launcher/codevalanche-codex-job-launcher.exe",
  // FN-3/FN-8: the agent process helper ships at the install ROOT, beside the
  // executable, where the shell resolves it; without it every native agent
  // plan refuses (native_process_helper_unavailable). Every profile ships it.
  [CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_SOURCE]: CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME,
  // FN-3: the Claude permission bridge (the run's MCP server for the app's
  // browser/preview tools) ships beside it, where the shell resolves it;
  // without it a Claude run gets an empty --mcp-config. Every profile ships it.
  [CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_SOURCE]: CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME,

  // The Codex CLI itself. Owner decision 2026-08-30: SHIP IT rather than leave
  // it behind an on-demand runtime pack that nothing in the product ever
  // installed — see the header of
  // scripts/prepare-codevalanche-codex-cli-package.mjs for what that cost the
  // model picker, the OpenAI card and the usage bar. ~408 MB unpacked; the
  // build receipt records it rather than letting it be a surprise.
  "../../.creator/codex-cli-package/": "resources/runtime/codex-cli/",

  "../../.creator/rust-downloader-package/": "resources/native/",
  "../../.creator/automation-delivery-package/": "resources/native/",
  "../../.creator/updater-verification-package/": "resources/native/",
  "../../.creator/pty-host-package/": "resources/native/",
  // FN-7: the Rust terminal launcher the terminal-command setting installs.
  "../../.creator/terminal-launcher-package/": "resources/native/",

  // Vendored llama.cpp chat templates and their MIT licence (R16 / H-L10B-08):
  // a few KiB, pinned by SHA-256 in the local AI catalog and re-verified by the
  // engine host before every launch. Resolved by
  // lib/desktop/codevalancheDesktopLlamaChatTemplateLaunch.ts.
  "../chat-templates/": "resources/runtime/chat-templates/",

  // Signed/pinned pack METADATA only. The multi-hundred-megabyte payloads these
  // describe are acquired on demand through the Rust downloader.
  ...runtimePackResources(),
  "../runtime-packs/codevalanche-pack-signing-public.pem":
    "resources/runtime-packs/codevalanche-pack-signing-public.pem",
  // The harness recommendation trust list (owner + robot keys); the native
  // host compiles the same file in. See the rotation rule beside
  // parseCodevalancheHarnessManifestTrustedKeys before removing any key.
  "../runtime-packs/codevalanche-harness-manifest-trusted-keys.json":
    "resources/runtime-packs/codevalanche-harness-manifest-trusted-keys.json",

  // Windows shell identity must point at physical ICO files. They live beside
  // the shell in desktop/src-tauri/app-icons since the 2026-08-30 cutover.
  "app-icons/icon.ico": "resources/app-icons/codevalanche-app-icon-default.ico",
  "app-icons/codevalanche-app-icon-*.ico": "resources/app-icons/",

  [stagedNativeLibDesktopSource]: "resources/app/lib/desktop/",
  [CODEVALANCHE_DESKTOP_STATIC_STUDIO_SOURCE]: CODEVALANCHE_DESKTOP_STATIC_STUDIO_DESTINATION,

  // The build's own identity: version, commit, channel, label, timestamp.
  // Written by scripts/write-codevalanche-desktop-build-info.mjs on every
  // build (rehearsal included) and read by the `platform` authority to answer
  // `getBuildInfo`. Without it the installed About dialog has no evidence at
  // all and correctly refuses to invent one — which is what shipped as
  // "Version unavailable".
  "build-info/creator-desktop-build-info.json":
    "resources/build-info/creator-desktop-build-info.json",
  // Capability sentinel (update rollback, phase 2): this build shows the
  // "the update did not install, restored to ..." notice in the Studio itself.
  // The installer's rollback looks for it in the RESTORED payload and shows its
  // own MessageBox only when it is missing - an older build that cannot say so
  // (desktop/src-tauri/installer-rollback.nsh, ..._UPDATE_NOTICE_SENTINEL). A
  // committed file, not one written under the ignored build-info/.
  "payload-capabilities/update-rollback-notice":
    "resources/build-info/capabilities/update-rollback-notice",

  // The native CLI update host, with no JavaScript runtime beside it.
  "../../.creator/cli-update-package/": "resources/runtime/cli-update/",

  // Licence notices for every third-party component above, at the install
  // root. The NSIS update move-aside/rollback lists name it too.
  [CODEVALANCHE_DESKTOP_TAURI_THIRD_PARTY_NOTICES_SOURCE]: CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME,
})

function runtimePackResources() {
  const names = [
    "whisper-cpp-v192", // x64 out-of-process server, emulated on ARM64
    `codex-cli-0.156.1-${target.platform}`,
    target.arch === "arm64" ? "llama-cpp-b12977-arm64" : "llama-cpp-b12977",
  ]
  const resources = {}
  for (const name of names) {
    const file = `${name}.codevalanche-runtime-pack.json`
    const source = `../runtime-packs/${file}`
    resources[source] = `resources/runtime-packs/${file}`
    if (existsSync(path.resolve(srcTauriDir, source + ".sig"))) {
      resources[source + ".sig"] = resources[source] + ".sig"
    }
  }
  return resources
}

// The legacy profile names remain build-script aliases; every product is native.
const CLI_UPDATE_SOURCE = "../../.creator/cli-update-package/"
const NATIVE_APP_SOURCES = new Set([stagedNativeLibDesktopSource, CODEVALANCHE_DESKTOP_STATIC_STUDIO_SOURCE])

/**
 * Which sources a profile ships. Pure: no staging, no existence check, so a
 * test can read every profile's manifest from a fresh checkout.
 */
export function planCodevalancheDesktopTauriPayload(profile) {
  if (!CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES.includes(profile)) {
    throw new Error(`[tauri-payload] invalid_profile:${profile}`)
  }
  const resources = {}
  const omitted = []
  for (const [source, destination] of Object.entries(CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP)) {
    const shipped = profile === "full" || profile === "native" || !NATIVE_APP_SOURCES.has(source)
    if (!shipped) {
      omitted.push(source)
      resources[source] = null
      continue
    }
    resources[source] = destination
  }
  return { profile, resources, omitted }
}

/**
 * The lib/desktop files native handlers read in a payload without Node: the
 * JSON data (auth config, release history, terminal messages, flag defaults).
 * No .cjs/.mjs: nothing in a native payload can run them.
 */
export function stageCodevalancheNativeLibDesktop(log = () => {}) {
  const source = path.join(repoRoot, "lib", "desktop")
  const destination = path.join(appStageDir, "native-lib-desktop")
  if (!existsSync(source)) throw new Error(`[tauri-payload] missing source: ${source}`)
  rmSync(destination, { recursive: true, force: true })
  mkdirSync(path.dirname(destination), { recursive: true })
  ownedAppStages.add(destination)
  let jsonFiles = 0
  linkCodevalancheBuildTree(source, destination, {
    recursive: true,
    filter: (entry) => {
      if (entry === source) return true
      try {
        if (statSync(entry).isDirectory()) return true
      } catch {
        return false
      }
      if (path.extname(entry) !== ".json") return false
      jsonFiles += 1
      return true
    },
  })
  const required = [
    path.join("runtime-shared", "creator-desktop-auth-config.json"),
    "release-history.generated.json",
  ]
  const missing = required.filter((file) => !existsSync(path.join(destination, file)))
  if (missing.length > 0) {
    throw new Error(`[tauri-payload] native lib/desktop data missing: ${missing.join(", ")}`)
  }
  log(`[tauri-payload] staged lib/desktop data files (${jsonFiles} .json) -> ${destination}`)
  return destination
}

/** The static export must carry its manifest and every page the shell serves. */
export function assertCodevalancheStaticStudioExport(root = path.resolve(srcTauriDir, CODEVALANCHE_DESKTOP_STATIC_STUDIO_SOURCE)) {
  const manifestPath = path.join(root, STATIC_STUDIO_MANIFEST_FILE)
  if (!existsSync(manifestPath)) {
    throw new Error(
      `[tauri-payload] static page export missing: ${manifestPath}. `
      + "Run `node scripts/astra129/build-static-studio.mjs --no-stage` first.",
    )
  }
  return verifyStaticStudioExport(root).manifest
}

/**
 * Resolves the resource map for one payload profile, staging whatever that
 * profile needs FIRST, and validating that every retained source exists.
 * Omitted entries are emitted as `null` so a `--config` deep-merge removes them
 * rather than silently keeping them.
 */
export function resolveCodevalancheDesktopTauriPayload(profile, log = () => {}) {
  if (!CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES.includes(profile)) {
    throw new Error(`[tauri-payload] invalid_profile:${profile}`)
  }
  if (profile === "full" || profile === "native") stageCodevalancheNativeLibDesktop(log)
  if (profile === "full" || profile === "native") assertCodevalancheStaticStudioExport()
  if (existsSync(path.resolve(srcTauriDir, CLI_UPDATE_SOURCE, "npm-runtime"))) {
    throw new Error("[tauri-payload] the staged CLI update package still carries an npm runtime from an older preparer; re-run prepare-codevalanche-cli-update-package.mjs")
  }

  const { resources, omitted } = planCodevalancheDesktopTauriPayload(profile)
  const missing = []
  for (const [source, destination] of Object.entries(resources)) {
    if (destination === null || source.includes("*") || GENERATED_AFTER_RESOLVE_SOURCES.has(source)) continue
    if (!existsSync(path.resolve(srcTauriDir, source))) missing.push(source)
  }
  if (missing.length > 0) {
    throw new Error(
      `[tauri-payload] payload sources missing for profile ${profile}: ${missing.join(", ")}. `
      + "Run the Tauri payload preparers first, or pick a smaller --payload profile.",
    )
  }
  return { profile, resources, omitted }
}

/**
 * Writes THIRD-PARTY-NOTICES.txt for a resolved payload, before cargo copies
 * the resources. A shipped component without a licence text (and without a
 * reviewed exception) stops the build; `strict` (a --publish build) also
 * refuses the reviewed "pending" entries.
 */
export async function writeCodevalancheDesktopTauriThirdPartyNotices(payload, { strict = false, log = () => {} } = {}) {
  const outputPath = path.join(srcTauriDir, ...CODEVALANCHE_DESKTOP_TAURI_THIRD_PARTY_NOTICES_SOURCE.split("/"))
  // Never let a previous build's notices ride along if this one fails.
  rmSync(outputPath, { force: true })
  const summary = await writeCodevalancheDesktopThirdPartyNotices({
    outputPath,
    repoRoot,
    resources: payload.resources,
    resourceBase: srcTauriDir,
    strict,
  })
  log(
    `[tauri-payload] third-party notices: ${summary.componentCount} components (bundled ${summary.counts.bundled}, downloaded on request ${summary.counts.download},`
    + ` adapted source ${summary.counts.source}, cargo ${summary.counts.cargo}, npm ${summary.counts.npm}),`
    + ` ${summary.textCount} texts, ${summary.bytes} bytes -> ${CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME}`,
  )
  for (const pending of summary.pending) log(`[tauri-payload] third-party notices PENDING (release-blocking): ${pending}`)
  for (const warning of summary.warnings) log(`[tauri-payload] third-party notices warning: ${warning}`)
  return summary
}

export const CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PATHS = Object.freeze({
  repoRoot,
  srcTauriDir,
  appStageDir,
})

function directoryResourceSource(directory) {
  return `${path.resolve(directory).replaceAll("\\", "/")}/`
}

