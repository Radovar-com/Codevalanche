// The Linux (x86_64, .deb) payload map, DERIVED from the Windows one.
//
// One map stays the authority: scripts/codevalanche-desktop-tauri-payload.mjs.
// Linux does not get a second hand-written list that would drift from it. This
// module takes the `native` profile's resolved plan and applies a short,
// declared table of platform differences:
//
//   * DROPPED — payloads that only exist for Windows (the job launcher compiled
//     with csc.exe, the Windows power host, the ConPTY host, the vendored
//     whisper.cpp and Visual C++ runtime DLLs, the Windows runtime-pack
//     descriptors for Codex and llama.cpp, the .ico shell identity) and the
//     updater verifier (no automatic updates on Linux in this release).
//   * REPLACED — the ONNX Runtime library (the Linux CPU build from the same
//     pinned onnxruntime-node 1.30.0) at the exact path the voice host reads
//     on Linux (native_fn4_standalone.rs: runtime/onnxruntime/
//     x86_64-unknown-linux-gnu/lib/libonnxruntime.so.1.30.0).
//
// Everything else ships unchanged, at the same destination: the Rust hosts
// under resources/runtime/*, resources/native/*, the agent process helper and
// the Claude permission bridge beside the executable (their file names follow
// the host: scripts/codevalanche-desktop-agent-process-host.mjs), the static
// Studio export, lib/desktop data, build info and licence notices.
//
// A Windows-only entry that is NOT named below therefore ships on Linux too,
// and the Linux resolver refuses the build when its source is missing. That is
// deliberate: a new payload has to be classified for Linux, not silently lost.

import { existsSync } from "node:fs"
import path from "node:path"
import {
  assertCodevalancheStaticStudioExport,
  CODEVALANCHE_DESKTOP_ONNXRUNTIME_DESTINATION,
  CODEVALANCHE_DESKTOP_ONNXRUNTIME_SOURCE,
  CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PATHS,
  CODEVALANCHE_DESKTOP_TAURI_THIRD_PARTY_NOTICES_SOURCE,
  planCodevalancheDesktopTauriPayload,
  stageCodevalancheNativeLibDesktop,
} from "./codevalanche-desktop-tauri-payload.mjs"
import { codevalancheVcRuntimeResources } from "./codevalanche-desktop-vc-runtime.mjs"

export const CODEVALANCHE_DESKTOP_LINUX_TARGET = Object.freeze({
  arch: "x64",
  platform: "linux-x64",
  triple: "x86_64-unknown-linux-gnu",
})

/** The Linux CPU build of the ONNX Runtime the package.json pins (onnxruntime-node 1.30.0). */
export const CODEVALANCHE_DESKTOP_LINUX_ONNXRUNTIME_SOURCE =
  "../../node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so.1"
/** The name and folder native_fn4_standalone.rs reads on Linux. */
export const CODEVALANCHE_DESKTOP_LINUX_ONNXRUNTIME_DESTINATION =
  `resources/runtime/onnxruntime/${CODEVALANCHE_DESKTOP_LINUX_TARGET.triple}/lib/libonnxruntime.so.1.30.0`

/** Sources that exist only for Windows, each with the reason it is not shipped on Linux. */
export const CODEVALANCHE_DESKTOP_LINUX_DROPPED_SOURCES = Object.freeze({
  "../../.creator/windows-power-package/": "Windows power host (SetThreadExecutionState); not built on Linux",
  "../../.creator/whisper-server-package/": "vendored whisper.cpp Windows binaries; dictation is Windows-only (sidecar.rs windows_only)",
  "../../.creator/codex-job-launcher/codevalanche-codex-job-launcher.exe": "compiled with the .NET Framework csc.exe; Windows Job Object launcher",
  "../../.creator/pty-host-package/": "the ConPTY host; prepare-codevalanche-engine-host-package.mjs builds it on Windows only",
  "../../.creator/updater-verification-package/": "Authenticode update verifier; no automatic updates on Linux in this release",
  [CODEVALANCHE_DESKTOP_ONNXRUNTIME_SOURCE]: "replaced by the Linux CPU library (CODEVALANCHE_DESKTOP_LINUX_ONNXRUNTIME_SOURCE)",
  "app-icons/icon.ico": "Windows shell identity (.ico); the .deb carries PNG icons",
  "app-icons/codevalanche-app-icon-*.ico": "Windows shell identity (.ico); the .deb carries PNG icons",
  "../runtime-packs/codex-cli-0.156.1-win32-x64.codevalanche-runtime-pack.json": "Windows Codex runtime-pack descriptor",
  "../runtime-packs/llama-cpp-b12977.codevalanche-runtime-pack.json": "Windows llama.cpp runtime-pack descriptor",
  "../runtime-packs/llama-cpp-b12977.codevalanche-runtime-pack.json.sig": "signature of the Windows llama.cpp descriptor",
  "../runtime-packs/whisper-cpp-v192.codevalanche-runtime-pack.json": "Windows whisper.cpp runtime-pack descriptor",
  "../runtime-packs/whisper-cpp-v192.codevalanche-runtime-pack.json.sig": "signature of the Windows whisper.cpp descriptor",
  ...Object.fromEntries(Object.keys(codevalancheVcRuntimeResources()).map((source) => [
    source, "Visual C++ runtime DLL for a clean Windows",
  ])),
})

// The two helpers that ship beside the executable are named by the host that
// imports the naming modules (`.exe` on Windows). The plan is computed for
// Linux whatever host reads it, so a Windows-named helper is renamed here.
const ROOT_HELPERS = Object.freeze(["codevalanche-agent-process-host", "codevalanche-claude-permission-bridge"])

function linuxExecutableName(source, destination) {
  for (const helper of ROOT_HELPERS) {
    if (source.endsWith(`/${helper}.exe`) && destination === `${helper}.exe`) {
      return [source.slice(0, -".exe".length), helper]
    }
  }
  return [source, destination]
}

/**
 * The Linux plan. Pure: no staging and no existence checks, so a test on any
 * host can read it. Dropped entries are emitted as `null`, the same convention
 * the Windows plan uses, so a `--config` deep-merge removes them from anything
 * a platform config might add.
 */
export function planCodevalancheDesktopTauriLinuxPayload() {
  const windows = planCodevalancheDesktopTauriPayload("native")
  const resources = {}
  const dropped = []
  for (const [windowsSource, windowsDestination] of Object.entries(windows.resources)) {
    if (Object.hasOwn(CODEVALANCHE_DESKTOP_LINUX_DROPPED_SOURCES, windowsSource)) {
      resources[windowsSource] = null
      dropped.push(windowsSource)
      continue
    }
    const [source, destination] = linuxExecutableName(windowsSource, windowsDestination)
    resources[source] = destination
  }
  if (Object.values(resources).includes(CODEVALANCHE_DESKTOP_ONNXRUNTIME_DESTINATION)) {
    throw new Error("[tauri-payload-linux] the Windows ONNX Runtime destination survived the Linux plan")
  }
  resources[CODEVALANCHE_DESKTOP_LINUX_ONNXRUNTIME_SOURCE] = CODEVALANCHE_DESKTOP_LINUX_ONNXRUNTIME_DESTINATION
  for (const [source, destination] of Object.entries(resources)) {
    if (destination === null || source.includes("*")) continue
    if (/\.(?:exe|dll|ico)$/iu.test(source) || /\.(?:exe|dll|ico)$/iu.test(destination)) {
      throw new Error(`[tauri-payload-linux] Windows file left in the Linux plan: ${source} -> ${destination}`)
    }
  }
  return { profile: "native", platform: CODEVALANCHE_DESKTOP_LINUX_TARGET.platform, resources, dropped }
}

/**
 * Stages what the plan needs (lib/desktop data, the static Studio export check)
 * and refuses any shipped source that does not exist yet.
 */
export function resolveCodevalancheDesktopTauriLinuxPayload(log = () => {}) {
  if (process.platform !== "linux") throw new Error("[tauri-payload-linux] linux_host_required")
  stageCodevalancheNativeLibDesktop(log)
  assertCodevalancheStaticStudioExport()
  const plan = planCodevalancheDesktopTauriLinuxPayload()
  const { srcTauriDir } = CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PATHS
  const missing = []
  for (const [source, destination] of Object.entries(plan.resources)) {
    if (destination === null || source.includes("*") || source === CODEVALANCHE_DESKTOP_TAURI_THIRD_PARTY_NOTICES_SOURCE) continue
    if (!existsSync(path.resolve(srcTauriDir, source))) missing.push(source)
  }
  if (missing.length > 0) {
    throw new Error(`[tauri-payload-linux] payload sources missing: ${missing.join(", ")}. Run the Linux payload preparers first.`)
  }
  return plan
}
