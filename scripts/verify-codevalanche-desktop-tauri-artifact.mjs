// Tauri packaged-artifact authority. The Electron verifier was retired with
// the shell; compatibility with installed Electron releases is covered only by
// the explicit update and rollback rehearsal readers.
//
// What it proves about ONE Tauri payload root (the bundled app directory, or an
// installed directory):
//
//   1. NO Electron/Chromium/electron-updater residue. A Tauri cutover that still
//      ships `app.asar`, `resources.pak`, `icudtl.dat`, `libGLESv2.dll`,
//      `locales/`, or `node_modules/electron-updater` has not replaced the
//      shell, it has added one. The residue list is measured against the shipped
//      Electron install, so it is a list of files that ACTUALLY exist in the
//      incumbent, not a guess.
//   2. NO Node runtime. The application ships no node.exe in any payload
//      profile: every route is native, and third-party JavaScript that needs
//      Node uses the person's own installation. A node.exe anywhere in the
//      payload is an error, never an allowed exception.
//   3. Runtime-pack metadata present and metadata-only: the signed
//      `*.codevalanche-runtime-pack.json` descriptors, their `.sig` siblings and
//      the signing public key must ship; the multi-hundred-megabyte payloads
//      they describe must NOT (they are on-demand downloads).
//   4. Forbidden paths absent: `.env`/`.env.*`, `update-token.generated.cjs`,
//      `archive/`, `wiki/`, `dist-electron*/`, `scratchpad/`,
//      `.creator-workspaces/`, `Dockerfile`, `HANDOFF*`, `codex-sdk`.
//   5. SIZE, measured rather than claimed: total payload bytes and file count,
//      plus the installer bytes when one is named. The mandate carries a
//      "~141.7 MiB installer" SOURCE ESTIMATE; this step is what turns that into
//      a number, and it reports the delta against both that estimate and the
//      last shipped Electron installer.
//
// Fail-closed: an unreadable entry, a symlink/reparse point, or a scan bound
// exceeded is an error, never a skipped check.
//
// Usage:
//   node scripts/verify-codevalanche-desktop-tauri-artifact.mjs \
//     --root dist-tauri/app \
//     [--installer dist-tauri/Codevalanche-Desktop-Setup-0.2.0-label.exe] \
//     [--receipt dist-tauri/codevalanche-desktop-tauri-artifact-receipt.json] \
//     [--baseline-installer-bytes 334268217] \
//     [--expect-residue]      # negative control: PASSES only if residue IS found

import crypto from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { assertNoVitrinaPath, verifyStaticStudioExport } from "./astra129/verify-static-studio-export.mjs"
import {
  CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME,
  CODEVALANCHE_THIRD_PARTY_NOTICES_TITLE,
} from "./release/third-party-notices/codevalanche-desktop-third-party-notices.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const DEFAULT_MAX_ENTRIES = 200_000
const BYTES_PER_MIB = 1024 * 1024
// The mandate's source estimate, stated in MiB. Recorded as the number it is so
// the comparison is arithmetic rather than adjectival.
const MANDATE_INSTALLER_ESTIMATE_MIB = 141.7
// The last SHIPPED Electron installer, measured from the artifact staged in the
// installed client's own update directory on 2026-08-29 (0.1.39).
const SHIPPED_ELECTRON_INSTALLER_BYTES = 334_268_217

// Basenames that only an Electron/Chromium payload produces. Every entry here
// was observed in the installed Electron build at
// %LOCALAPPDATA%\Programs\Codevalanche, so none of them is speculative.
const ELECTRON_RESIDUE_BASENAMES = new Set([
  "app.asar",
  "app.asar.unpacked",
  "chrome_100_percent.pak",
  "chrome_200_percent.pak",
  "d3dcompiler_47.dll",
  "ffmpeg.dll",
  "icudtl.dat",
  "libegl.dll",
  "libglesv2.dll",
  "licenses.chromium.html",
  "license.electron.txt",
  "resources.pak",
  "snapshot_blob.bin",
  "v8_context_snapshot.bin",
  "vk_swiftshader.dll",
  "vulkan-1.dll",
  "electron.exe",
  "app-update.yml",
])
const ELECTRON_RESIDUE_EXTENSIONS = new Set([".asar"])
// Directory names that only exist because Chromium is being shipped.
const ELECTRON_RESIDUE_DIRECTORIES = new Set(["locales"])
// Path segment runs that must not appear anywhere under the payload.
const ELECTRON_RESIDUE_SEGMENTS = [
  ["node_modules", "electron-updater"],
  ["node_modules", "electron"],
  ["node_modules", "builder-util-runtime"],
  ["node_modules", "app-builder-lib"],
  // The Electron shell source was DELETED in the 2026-08-30 atomic cutover
  // (the sidecar's shared modules live in lib/desktop/runtime-shared). Any
  // desktop/electron path inside a payload is therefore resurrection — a stale
  // stage, a stale trace, or a wrong map — and is refused OUTRIGHT, at any
  // depth (resources/app/desktop/electron and a standalone-swept copy alike).
  ["desktop", "electron"],
]

const FORBIDDEN_TOP_LEVEL_SEGMENTS = new Set([
  "archive",
  "wiki",
  "dist-electron",
  "dist-electron-release",
  "scratchpad",
  ".creator-workspaces",
])
// Names that are never legitimate at ANY depth. `archive`/`wiki` stay in the
// top-level set above because they are plausible directory names inside a
// dependency tree; these three are not, and they DO appear where they must not:
// `.next/standalone/.creator-workspaces` exists in this checkout, and
// electron-builder excludes it by an explicit negation that Tauri's resource map
// cannot express. Measured 2026-08-30 — this check is why the `full` payload
// profile cannot map `.next/standalone` blindly.
const FORBIDDEN_SEGMENTS_ANY_DEPTH = new Set([
  ".creator-workspaces",
  "scratchpad",
  "dist-electron",
  // The standalone bundle must never include Git metadata or local history.
  ".git",
  ".creator",
  "dist-tauri",
  "campaigns",
  "qa-live-screenshots",
])
const FORBIDDEN_SEGMENTS = [
  ["node_modules", "@openai", "codex-sdk"],
  // Cargo build output. MEASURED 2026-08-30: Next's file tracer followed the
  // broad `path.join(process.cwd(), "desktop")` pattern in
  // lib/ai/runtimePackRegistry.ts and swept `desktop/native/rust/target/**` into
  // `.next/standalone` — 14,592 files, 4.8 GB, including cargo INCREMENTAL
  // artifacts for x86_64-unknown-linux-gnu. Its deepest path was 221 characters,
  // which by itself pushed the installable root budget below the default install
  // directory. Build output is never payload; the packaging lane prunes it at
  // stage time and this refuses it if it ever arrives another way.
  ["rust", "target"],
  ["native", "rust", "target"],
]
// CASE-SENSITIVE on purpose. Lower-casing first looked harmless and was not:
// the shipped product legitimately contains
// `lib/codevalanche/workspace/schemas/handoff.ts`, so a case-folded
// `startsWith("handoff")` flags a real product file as forbidden. Measured
// against the installed 0.1.36 build on 2026-08-30 — it fired there.
const FORBIDDEN_BASENAME_TESTS = [
  (basename) => basename === "Dockerfile",
  (basename) => basename.startsWith("HANDOFF"),
  (basename) => basename === "update-token.generated.cjs",
  (basename) => basename === "external-agent-runner.cjs",
  (basename) => basename === ".env" || basename.startsWith(".env."),
  (basename) => basename.toLowerCase().includes("codex-sdk"),
]

// UI markers that must survive into the COMPILED Next chunks.
//
// `.next/standalone` is a build artifact reused by `--rehearsal` builds, so a
// stale cache can silently ship last week's chrome while every other gate stays
// green. MEASURED 2026-08-30: the tree's standalone build predated the
// variant-B titlebar by six hours, and nothing in the packaging chain would have
// noticed — the payload was complete, the sizes were right, the app booted.
// Checking a marker string from the compiled output is the cheapest thing that
// actually distinguishes "built from this source" from "built from some source".
const REQUIRED_APP_UI_MARKERS = Object.freeze([
  {
    marker: "codevalanche-window-controls",
    component: "app/studio/_components/CodevalancheWindowControls.tsx",
    why: "the variant-B window controls (drag region, min/max/close) must be in the shipped chunks",
  },
])
const APP_PAYLOAD_NEXT_RELATIVE = path.join("resources", "app", ".next", "standalone", ".next")
const APP_PAYLOAD_ROOT_RELATIVE = path.join("resources", "app")
const APP_PAYLOAD_PUBLIC_RELATIVE = path.join("resources", "app", ".next", "standalone", "public")
const LEGACY_APP_PUBLIC_RELATIVE = path.join("resources", "app", "public")
// A payload without Node ships the static export instead of Next standalone:
// the same compiled chunks and public assets, under one root.
const APP_PAYLOAD_STATIC_RELATIVE = path.join("resources", "app", "studio-static")
const BUILD_INFO_RELATIVE = path.join("resources", "build-info", "creator-desktop-build-info.json")
// Every entry is consumed by a visible or interactive renderer surface. These
// are deliberately spread across the titlebar/About dialog, global sidebar,
// Appearance icon picker, metadata favicons and voice capture so a misplaced
// `public/` directory cannot look healthy because one unrelated route renders.
const REQUIRED_RENDERER_PUBLIC_ASSETS = Object.freeze([
  "codevalanche-favicon.svg",
  "codevalanche-logo-light.svg",
  "codevalanche-logo.svg",
  "codevalanche-mark.svg",
  "codevalanche-studio-icon-32.png",
  "codevalanche-studio-icon-180.png",
  "codevalanche-studio-icon-192.png",
  "codevalanche-studio-icon-512.png",
  "codevalanche-voice-capture-worklet.js",
  "app-icons/codevalanche-app-icon-default.svg",
  "app-icons/codevalanche-app-icon-light.svg",
  "app-icons/codevalanche-app-icon-midnight.svg",
])
// Every language ships its own chunks (74 MiB of scripts with 66 languages). A scan
// that stops here reports itself as incomplete, never as a missing marker.
const UI_MARKER_MAX_SCAN_BYTES = 256 * 1024 * 1024

const RUNTIME_PACK_DIR_RELATIVE = path.join("resources", "runtime-packs")
const RUNTIME_PACK_DESCRIPTOR_SUFFIX = ".codevalanche-runtime-pack.json"
const RUNTIME_PACK_PUBLIC_KEY = "codevalanche-pack-signing-public.pem"
// A runtime-pack directory is metadata-only. Anything materially larger than a
// signed JSON descriptor means a payload rode the installer.
const RUNTIME_PACK_MAX_ENTRY_BYTES = 512 * 1024

export function verifyCodevalancheDesktopTauriArtifact(input = {}) {
  const errors = []
  const warnings = []
  const rootArgument = String(input.root || "")
  const root = path.resolve(rootArgument)
  const maxEntries = Number.isSafeInteger(input.maxEntries) && input.maxEntries > 0
    ? input.maxEntries
    : DEFAULT_MAX_ENTRIES

  if (!rootArgument) {
    return { ok: false, errors: ["tauri_artifact_root_missing"], warnings, root: null }
  }
  let rootReal = null
  try {
    const rootStat = lstatSync(root)
    if (rootStat.isSymbolicLink()) errors.push("tauri_artifact_root_is_link")
    if (!rootStat.isDirectory()) errors.push("tauri_artifact_root_not_directory")
    rootReal = realpathSync(root)
  } catch {
    return { ok: false, errors: ["tauri_artifact_root_unreadable"], warnings, root }
  }

  const scan = scanTree(root, rootReal, maxEntries, errors)
  let staticStudio = null
  const staticStudioRoot = path.join(root, APP_PAYLOAD_STATIC_RELATIVE)
  try {
    for (const entry of scan.entries) assertNoVitrinaPath(entry.relative)
    if (input.expectStaticStudio === true || existsSync(staticStudioRoot)) {
      staticStudio = verifyStaticStudioExport(staticStudioRoot).evidence
    }
  } catch (error) {
    errors.push(`tauri_artifact_static_studio_verification_failed:${error.message}`)
  }
  // This check is independent of the staging filter: an old or differently
  // assembled payload must not ship foreign ONNX binaries or duplicate roots.
  const onnxPackages = new Set()
  let foreignNativeBinding = false
  for (const entry of scan.entries) {
    const packageIndex = entry.segments.findIndex((segment) => /^onnxruntime-node(?:-[0-9a-f]+)?$/u.test(segment))
    if (packageIndex < 0) continue
    onnxPackages.add(entry.segments.slice(0, packageIndex + 1).join("/"))
    const napi = packageIndex + 2
    if (entry.segments[packageIndex + 1] === "bin" && entry.segments[napi] === "napi-v6"
      && entry.segments.length > napi + 1
      && (entry.segments[napi + 1] !== process.platform
        || (entry.segments.length > napi + 2 && entry.segments[napi + 2] !== process.arch))) {
      foreignNativeBinding = true
    }
  }
  if (foreignNativeBinding) errors.push("tauri_artifact_foreign_native_binding")
  if (onnxPackages.size > 1) errors.push("tauri_artifact_duplicate_native_package")

  // 1. Electron / Chromium / electron-updater residue.
  const residue = []
  for (const entry of scan.entries) {
    const basename = entry.segments[entry.segments.length - 1]
    const lower = basename.toLowerCase()
    if (ELECTRON_RESIDUE_BASENAMES.has(lower)) residue.push(entry.relative)
    else if (ELECTRON_RESIDUE_EXTENSIONS.has(path.extname(lower))) residue.push(entry.relative)
    // `locales` is Chromium's, and only at the PAYLOAD ROOT. Matching it at any
    // depth is a false positive: the deepseek harness legitimately ships
    // `packages/client/locale/src/locales`. Measured 2026-08-30.
    else if (entry.isDirectory && entry.segments.length === 1 && ELECTRON_RESIDUE_DIRECTORIES.has(lower)) {
      residue.push(entry.relative)
    }
    else if (containsSegmentRun(entry.segments, ELECTRON_RESIDUE_SEGMENTS)) residue.push(entry.relative)
  }
  const residueFound = residue.length > 0

  // 2. No Node runtime anywhere in the payload.
  const nodeRuntimes = scan.entries
    .filter((entry) => !entry.isDirectory && entry.segments[entry.segments.length - 1].toLowerCase() === "node.exe")
    .map((entry) => entry.relative)

  // 3. Runtime-pack metadata.
  const runtimePackRoot = path.join(root, RUNTIME_PACK_DIR_RELATIVE)
  const runtimePacks = describeRuntimePacks(runtimePackRoot)

  // 4. Forbidden paths.
  const forbidden = []
  for (const entry of scan.entries) {
    const basename = entry.segments[entry.segments.length - 1]
    if (entry.segments.length > 0 && FORBIDDEN_TOP_LEVEL_SEGMENTS.has(entry.segments[0].toLowerCase())) {
      forbidden.push(entry.relative)
      continue
    }
    if (entry.segments.some((segment) => FORBIDDEN_SEGMENTS_ANY_DEPTH.has(segment.toLowerCase()))) {
      forbidden.push(entry.relative)
      continue
    }
    if (containsSegmentRun(entry.segments, FORBIDDEN_SEGMENTS)) {
      forbidden.push(entry.relative)
      continue
    }
    if (!entry.isDirectory && FORBIDDEN_BASENAME_TESTS.some((test) => test(basename))) {
      forbidden.push(entry.relative)
    }
  }

  // 4b. UI markers in the compiled Next chunks (only when the app ships).
  // Decided by what was packaged: a fixture or a Node payload carries Next
  // standalone; a native payload carries only the static export.
  const nodelessApp = !existsSync(path.join(root, APP_PAYLOAD_NEXT_RELATIVE))
    && existsSync(path.join(root, APP_PAYLOAD_STATIC_RELATIVE))
  const appNextRoot = path.join(root, nodelessApp ? APP_PAYLOAD_STATIC_RELATIVE : APP_PAYLOAD_NEXT_RELATIVE)
  const normalizedAppPayloadRoot = normalizeRelative(APP_PAYLOAD_ROOT_RELATIVE)
  const appPayloadPresent = scan.entries.some((entry) => {
    const relative = normalizeRelative(entry.relative)
    return relative === normalizedAppPayloadRoot || relative.startsWith(`${normalizedAppPayloadRoot}/`)
  })
  const appNextPresent = existsSync(appNextRoot)
  const uiMarkers = appPayloadPresent
    ? REQUIRED_APP_UI_MARKERS.map((entry) => ({
      ...entry,
      ...findMarkerInCompiledChunks(appNextRoot, entry.marker),
    }))
    : []
  const rendererAssets = describeRendererAssets(
    scan.entries, appPayloadPresent, nodelessApp ? APP_PAYLOAD_STATIC_RELATIVE : APP_PAYLOAD_PUBLIC_RELATIVE,
  )
  const buildInfo = describeBuildInfo(root, scan.entries, appPayloadPresent)
  // 4c. Third-party licence notices beside the executable (task #169).
  const thirdPartyNotices = describeThirdPartyNotices(root)

  // 5. Size, measured.
  const payloadBytes = scan.entries.reduce((total, entry) => total + (entry.isDirectory ? 0 : entry.sizeBytes), 0)
  const payloadFileCount = scan.entries.filter((entry) => !entry.isDirectory).length
  const installer = describeInstaller(input.installer, errors)

  const baselineInstallerBytes = Number.isSafeInteger(input.baselineInstallerBytes)
    && input.baselineInstallerBytes > 0
    ? input.baselineInstallerBytes
    : SHIPPED_ELECTRON_INSTALLER_BYTES
  const estimateBytes = Math.round(MANDATE_INSTALLER_ESTIMATE_MIB * BYTES_PER_MIB)

  // Assemble the verdict.
  if (input.expectResidue === true) {
    // Negative control: this mode PASSES only when residue is present. It exists
    // so the residue detector can be proven to fire against a payload that is
    // known to contain Electron, instead of being trusted because it returned
    // green against an empty tree.
    if (!residueFound) errors.push("tauri_artifact_expected_residue_absent")
  } else {
    if (residueFound) {
      errors.push(`tauri_artifact_electron_residue:${residue.length}:${residue.slice(0, 5).join("|")}`)
    }
    if (nodeRuntimes.length > 0) {
      errors.push(`tauri_artifact_node_runtime_present:${nodeRuntimes.join("|")}`)
    }
    if (input.expectRuntimePacks === false) {
      // nothing to assert
    } else if (!runtimePacks.present) errors.push("tauri_artifact_runtime_pack_metadata_missing")
    else {
      if (runtimePacks.descriptors.length === 0) errors.push("tauri_artifact_runtime_pack_descriptors_missing")
      if (!runtimePacks.publicKeyPresent) errors.push("tauri_artifact_runtime_pack_public_key_missing")
      // A MISSING `.sig` IS NOT EVIDENCE OF AN UNSIGNED PACK, and warning as if
      // it were produced a false alarm I have to retract: the Codex descriptor
      // legitimately has no ed25519 sidecar because it is an on-demand pack
      // source, bound by a `descriptorSha256` pinned in
      // lib/ai/runtimePackRegistry.ts plus `authenticode+npm` publisher
      // verification. The registry short-circuits those packs BEFORE it reads a
      // `.sig` at all. Deciding that question needs the registry source, which a
      // packaged-payload scan does not have — so it is answered by
      // scripts/verify-codevalanche-runtime-pack-signatures.mjs, and reported
      // here only as an observation.
      if (runtimePacks.unsignedDescriptors.length > 0) {
        warnings.push(
          "tauri_artifact_runtime_pack_without_sidecar_signature:"
          + `${runtimePacks.unsignedDescriptors.join("|")}`
          + " (expected for on-demand pack sources; run "
          + "scripts/verify-codevalanche-runtime-pack-signatures.mjs to decide)",
        )
      }
      if (runtimePacks.oversizedEntries.length > 0) {
        errors.push(`tauri_artifact_runtime_pack_payload_shipped:${runtimePacks.oversizedEntries.join("|")}`)
      }
    }
    if (forbidden.length > 0) {
      errors.push(`tauri_artifact_forbidden_path:${forbidden.length}:${forbidden.slice(0, 5).join("|")}`)
    }
    for (const entry of uiMarkers) {
      if (!entry.found && !entry.complete) {
        errors.push(`tauri_artifact_ui_marker_scan_incomplete:${entry.marker}:${entry.bytesScanned}`)
      } else if (!entry.found) {
        errors.push(
          `tauri_artifact_ui_marker_missing:${entry.marker}`
          + " (the packaged Next chunks were built before this component;"
          + " rebuild the app payload rather than reusing a stale .next)",
        )
      }
    }
    if (appPayloadPresent && !appNextPresent) {
      errors.push("tauri_artifact_app_next_root_missing")
    }
    if (rendererAssets.missing.length > 0) {
      errors.push(`tauri_artifact_renderer_asset_missing:${rendererAssets.missing.join("|")}`)
    }
    if (rendererAssets.legacyRootPresent) {
      errors.push("tauri_artifact_renderer_public_root_misplaced")
    }
    if (buildInfo.required && !buildInfo.present) {
      errors.push("tauri_artifact_build_info_missing")
    }
    // The release gate binds this receipt to the indexed source commit through
    // buildInfo.commit, so the receipt carries the commit the packaged metadata
    // names. A caller that knows the commit it built (the release build) passes
    // it, and a payload carrying another commit's metadata fails here instead
    // of producing a receipt the gate would later call unbound.
    if (input.expectedCommit !== undefined && input.expectedCommit !== null) {
      if (!buildInfo.present) {
        // already reported above when required; an expected commit makes it required
        if (!buildInfo.required) errors.push("tauri_artifact_build_info_missing")
      } else if (buildInfo.commit !== String(input.expectedCommit).toLowerCase()) {
        errors.push(`tauri_artifact_build_info_commit_mismatch:${buildInfo.commit ?? "none"}`)
      }
    }
    // Opt-in so fixture payloads that predate the notices keep their meaning;
    // the build passes it for both the pre- and the post-bundle payload.
    if (input.expectThirdPartyNotices === true) {
      if (!thirdPartyNotices.present) errors.push("tauri_artifact_third_party_notices_missing")
      else if (!thirdPartyNotices.valid) errors.push("tauri_artifact_third_party_notices_invalid")
    }
  }

  return {
    ok: errors.length === 0,
    schema: "codevalanche.desktop.tauri-artifact-receipt@1",
    generatedAt: new Date().toISOString(),
    mode: input.expectResidue === true ? "negative-control" : "verify",
    root,
    errors,
    warnings,
    scan: {
      entriesScanned: scan.entriesScanned,
      maxEntries,
      truncated: scan.truncated,
    },
    residue: {
      count: residue.length,
      paths: residue.slice(0, 50),
    },
    nodeRuntime: {
      count: nodeRuntimes.length,
      paths: nodeRuntimes,
    },
    runtimePacks,
    forbidden: {
      count: forbidden.length,
      paths: forbidden.slice(0, 50),
    },
    uiMarkers: {
      appPayloadPresent,
      appNextPresent,
      checked: uiMarkers.length,
      allFound: uiMarkers.every((entry) => entry.found),
      markers: uiMarkers,
    },
    rendererAssets,
    staticStudio,
    buildInfo,
    thirdPartyNotices,
    size: {
      payloadBytes,
      payloadMiB: round2(payloadBytes / BYTES_PER_MIB),
      payloadFileCount,
      installer,
      comparison: installer
        ? {
          mandateEstimateMiB: MANDATE_INSTALLER_ESTIMATE_MIB,
          mandateEstimateBytes: estimateBytes,
          deltaVsMandateEstimateBytes: installer.sizeBytes - estimateBytes,
          mandateEstimateMet: installer.sizeBytes <= estimateBytes,
          baselineInstallerBytes,
          baselineInstallerMiB: round2(baselineInstallerBytes / BYTES_PER_MIB),
          deltaVsBaselineBytes: installer.sizeBytes - baselineInstallerBytes,
          reductionVsBaselinePercent: round2(
            ((baselineInstallerBytes - installer.sizeBytes) / baselineInstallerBytes) * 100,
          ),
        }
        : {
          mandateEstimateMiB: MANDATE_INSTALLER_ESTIMATE_MIB,
          mandateEstimateBytes: estimateBytes,
          baselineInstallerBytes,
          baselineInstallerMiB: round2(baselineInstallerBytes / BYTES_PER_MIB),
          note: "no installer named; installer comparison not measured",
        },
    },
  }
}

/** The notices file at the payload root: present, a regular file, and the generator's output. */
function describeThirdPartyNotices(root) {
  const file = path.join(root, CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME)
  const absent = { path: CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME, present: false, valid: false, sizeBytes: 0, sha256: null }
  let info
  try {
    info = lstatSync(file)
  } catch {
    return absent
  }
  if (!info.isFile()) return absent
  const bytes = readFileSync(file)
  const text = bytes.toString("utf8")
  return {
    path: CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME,
    present: true,
    valid: text.startsWith(`${CODEVALANCHE_THIRD_PARTY_NOTICES_TITLE}\n`) && /\nRust crates: \d+\n/u.test(text),
    sizeBytes: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  }
}

const BUILD_INFO_MAX_BYTES = 1024 * 1024

function describeBuildInfo(root, entries, appPayloadPresent) {
  const expected = normalizeRelative(BUILD_INFO_RELATIVE)
  const present = entries.some(
    (entry) => !entry.isDirectory && normalizeRelative(entry.relative) === expected,
  )
  const identity = present ? readBuildInfoIdentity(path.join(root, BUILD_INFO_RELATIVE)) : null
  return {
    required: appPayloadPresent,
    expectedPath: BUILD_INFO_RELATIVE,
    present,
    // The exact source commit recorded in the packaged metadata (SHA-1, 40
    // lowercase hex) or null when the file is absent, unreadable or names no
    // well-formed commit. production-readiness compares it to the index.
    commit: identity?.commit ?? null,
    version: identity?.version ?? null,
    buildLabel: identity?.buildLabel ?? null,
    channel: identity?.channel ?? null,
    sha256: identity?.sha256 ?? null,
  }
}

function readBuildInfoIdentity(file) {
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > BUILD_INFO_MAX_BYTES) return null
    const bytes = readFileSync(file)
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex")
    let value = null
    try {
      value = JSON.parse(bytes.toString("utf8"))
    } catch {
      return { commit: null, version: null, buildLabel: null, channel: null, sha256 }
    }
    const text = (field) => (typeof value?.[field] === "string" && value[field] ? value[field] : null)
    const commit = text("commit")
    return {
      commit: commit && /^[0-9a-f]{40}$/u.test(commit) ? commit : null,
      version: text("version"),
      buildLabel: text("buildLabel"),
      channel: text("channel"),
      sha256,
    }
  } catch {
    return null
  }
}

function describeRendererAssets(entries, appPayloadPresent, publicRelative = APP_PAYLOAD_PUBLIC_RELATIVE) {
  const expectedRoot = normalizeRelative(publicRelative)
  const legacyRoot = normalizeRelative(LEGACY_APP_PUBLIC_RELATIVE)
  const files = new Set(
    entries
      .filter((entry) => !entry.isDirectory)
      .map((entry) => normalizeRelative(entry.relative)),
  )
  const paths = new Set(entries.map((entry) => normalizeRelative(entry.relative)))
  const present = appPayloadPresent
    ? REQUIRED_RENDERER_PUBLIC_ASSETS.filter((relative) => files.has(`${expectedRoot}/${normalizeRelative(relative)}`))
    : []
  const missing = appPayloadPresent
    ? REQUIRED_RENDERER_PUBLIC_ASSETS.filter((relative) => !present.includes(relative))
    : []
  return {
    appPayloadPresent,
    expectedRoot: publicRelative,
    required: REQUIRED_RENDERER_PUBLIC_ASSETS,
    present,
    missing,
    legacyRoot: LEGACY_APP_PUBLIC_RELATIVE,
    legacyRootPresent: paths.has(legacyRoot),
  }
}

function describeInstaller(installerPath, errors) {
  if (!installerPath) return null
  const resolved = path.resolve(String(installerPath))
  let stat
  try {
    stat = lstatSync(resolved)
  } catch {
    errors.push("tauri_artifact_installer_unreadable")
    return null
  }
  if (stat.isSymbolicLink()) {
    errors.push("tauri_artifact_installer_is_link")
    return null
  }
  if (!stat.isFile()) {
    errors.push("tauri_artifact_installer_not_regular_file")
    return null
  }
  let sha256 = null
  let sha512Base64 = null
  try {
    const bytes = readFileSync(resolved)
    sha256 = crypto.createHash("sha256").update(bytes).digest("hex")
    // The SAME digest form the update feed carries and the Rust gate verifies.
    sha512Base64 = crypto.createHash("sha512").update(bytes).digest("base64")
  } catch {
    errors.push("tauri_artifact_installer_hash_failed")
  }
  return {
    path: resolved,
    fileName: path.basename(resolved),
    sizeBytes: stat.size,
    sizeMiB: round2(stat.size / BYTES_PER_MIB),
    sha256,
    sha512: sha512Base64,
  }
}

/**
 * Looks for one marker string inside the compiled `.js` chunks of a packaged
 * Next build. Bounded: only `.js` files, only up to a byte budget, and it stops
 * at the first two hits — this answers "was this built from the current source",
 * not "where is every occurrence".
 */
function findMarkerInCompiledChunks(nextRoot, marker) {
  const needle = Buffer.from(marker, "utf8")
  const hits = []
  let bytesScanned = 0
  const stack = [nextRoot]
  while (stack.length > 0 && hits.length < 2 && bytesScanned < UI_MARKER_MAX_SCAN_BYTES) {
    const current = stack.pop()
    let entries = []
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.name.endsWith(".js")) continue
      let bytes
      try {
        bytes = readFileSync(full)
      } catch {
        continue
      }
      bytesScanned += bytes.length
      if (bytes.includes(needle)) {
        hits.push(path.relative(nextRoot, full).replace(/\\/gu, "/"))
        if (hits.length >= 2) break
      }
      if (bytesScanned >= UI_MARKER_MAX_SCAN_BYTES) break
    }
  }
  return { found: hits.length > 0, chunks: hits, bytesScanned, complete: bytesScanned < UI_MARKER_MAX_SCAN_BYTES }
}

function describeRuntimePacks(runtimePackRoot) {
  let entries
  try {
    entries = readdirSync(runtimePackRoot)
  } catch {
    return {
      present: false,
      root: runtimePackRoot,
      descriptors: [],
      signatures: [],
      publicKeyPresent: false,
      unsignedDescriptors: [],
      oversizedEntries: [],
    }
  }
  const descriptors = entries.filter((name) => name.endsWith(RUNTIME_PACK_DESCRIPTOR_SUFFIX))
  const signatures = entries.filter((name) => name.endsWith(`${RUNTIME_PACK_DESCRIPTOR_SUFFIX}.sig`))
  const oversizedEntries = []
  for (const name of entries) {
    try {
      const stat = statSync(path.join(runtimePackRoot, name))
      if (stat.isFile() && stat.size > RUNTIME_PACK_MAX_ENTRY_BYTES) {
        oversizedEntries.push(`${name}:${stat.size}`)
      }
    } catch {
      oversizedEntries.push(`${name}:unreadable`)
    }
  }
  return {
    present: true,
    root: runtimePackRoot,
    descriptors,
    signatures,
    publicKeyPresent: entries.includes(RUNTIME_PACK_PUBLIC_KEY),
    unsignedDescriptors: descriptors.filter((name) => !signatures.includes(`${name}.sig`)),
    oversizedEntries,
  }
}

function scanTree(root, rootReal, maxEntries, errors) {
  const collected = []
  const stack = [root]
  const visited = new Set()
  let entriesScanned = 0
  let truncated = false
  while (stack.length > 0) {
    const current = stack.pop()
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      errors.push("tauri_artifact_scan_stat_failed")
      continue
    }
    if (stat.isSymbolicLink()) {
      errors.push(`tauri_artifact_scan_link_forbidden:${path.relative(root, current)}`)
      continue
    }
    let realPath
    try {
      realPath = realpathSync(current)
    } catch {
      errors.push("tauri_artifact_scan_realpath_failed")
      continue
    }
    if (!isContained(rootReal, realPath)) {
      errors.push("tauri_artifact_scan_path_escape")
      continue
    }
    if (current !== root) {
      entriesScanned += 1
      if (entriesScanned > maxEntries) {
        errors.push("tauri_artifact_scan_entry_limit_exceeded")
        truncated = true
        break
      }
      const relative = path.relative(root, current)
      collected.push({
        relative,
        segments: relative.split(path.sep).filter(Boolean),
        isDirectory: stat.isDirectory(),
        sizeBytes: stat.isDirectory() ? 0 : stat.size,
      })
    }
    if (stat.isDirectory()) {
      const key = normalizeRelative(realPath)
      if (visited.has(key)) {
        errors.push("tauri_artifact_scan_cycle_detected")
        continue
      }
      visited.add(key)
      let children
      try {
        children = readdirSync(current)
      } catch {
        errors.push("tauri_artifact_scan_readdir_failed")
        continue
      }
      for (const child of children) stack.push(path.join(current, child))
    }
  }
  return { entries: collected, entriesScanned, truncated }
}

function containsSegmentRun(segments, runs) {
  const lower = segments.map((segment) => segment.toLowerCase())
  return runs.some((run) => {
    if (run.length > lower.length) return false
    for (let index = 0; index + run.length <= lower.length; index += 1) {
      if (run.every((value, offset) => lower[index + offset] === value)) return true
    }
    return false
  })
}

function isContained(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

function normalizeRelative(value) {
  return String(value).replace(/\\/gu, "/").toLowerCase()
}

function round2(value) {
  return Math.round(value * 100) / 100
}

function parseArgs(argv) {
  const parsed = { flags: new Set() }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith("--")) throw new Error(`tauri_artifact_argument_invalid:${token}`)
    const name = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith("--")) {
      parsed.flags.add(name)
      continue
    }
    parsed[name] = next
    index += 1
  }
  return parsed
}

function runCli() {
  const args = parseArgs(process.argv.slice(2))
  const report = verifyCodevalancheDesktopTauriArtifact({
    root: args.root,
    installer: args.installer,
    expectResidue: args.flags.has("expect-residue"),
    baselineInstallerBytes: args["baseline-installer-bytes"]
      ? Number(args["baseline-installer-bytes"])
      : undefined,
    maxEntries: args["max-entries"] ? Number(args["max-entries"]) : undefined,
  })
  if (args.receipt) {
    const receiptPath = path.resolve(args.receipt)
    mkdirSync(path.dirname(receiptPath), { recursive: true })
    writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[tauri-artifact] receipt ${receiptPath}`)
  }
  console.log(
    `[tauri-artifact] root=${report.root} ok=${report.ok} residue=${report.residue.count}`
    + ` node=${report.nodeRuntime.count} forbidden=${report.forbidden.count}`
    + ` payload=${report.size.payloadMiB}MiB files=${report.size.payloadFileCount}`
    + (report.size.installer ? ` installer=${report.size.installer.sizeMiB}MiB` : ""),
  )
  if (!report.ok) {
    for (const error of report.errors) console.error(`[tauri-artifact] ERROR ${error}`)
    process.exitCode = 1
  }
  for (const warning of report.warnings) console.warn(`[tauri-artifact] WARN ${warning}`)
  return report
}

export const CODEVALANCHE_DESKTOP_TAURI_ARTIFACT_CONSTANTS = Object.freeze({
  ELECTRON_RESIDUE_BASENAMES,
  ELECTRON_RESIDUE_DIRECTORIES,
  ELECTRON_RESIDUE_SEGMENTS,
  RUNTIME_PACK_DIR_RELATIVE,
  MANDATE_INSTALLER_ESTIMATE_MIB,
  SHIPPED_ELECTRON_INSTALLER_BYTES,
  repoRoot,
})

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
