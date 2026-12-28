import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import vm from "node:vm"

import { codevalancheTauriInternalsStub } from "../desktop/src-tauri/tests/tauri_internals_stub.mjs"

import { CODEVALANCHE_DESKTOP_HOST_CAPABILITIES } from "../lib/desktop/codevalancheDesktopHostContract.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
// The snapshot moved to desktop/src-tauri with the 2026-08-30 Electron
// deletion: it is the DesktopHost contract authority, owned by the shell crate.
const snapshotPath = path.join(
  repoRoot,
  "desktop",
  "src-tauri",
  "desktop-host-contract.snapshot.json",
)

// These root methods are separate native surfaces: Computer Use and the person's connected browser. They
// share the injected object for renderer ergonomics, but are intentionally not
// DesktopHost descriptors; treating them as contract leaves would require a
// second, unrelated contract expansion whenever this census runs.
const TAURI_ONLY_BRIDGE_METHODS = new Set([
  "computerUseOpenPermissionSettings",
  "computerUseRevokeRule",
  "computerUseStatus",
  "computerUseStop",
  "computerUseUpsertRule",
  "realBrowserControl",
])

export function enumerateCodevalancheDesktopHostMethods(api) {
  const methods = []
  const visited = new WeakSet()

  function visit(value, segments) {
    if (!value || typeof value !== "object" || visited.has(value)) return
    visited.add(value)
    for (const key of Object.keys(value)) {
      const entry = value[key]
      const nextSegments = [...segments, key]
      if (typeof entry === "function") {
        methods.push(nextSegments.join("."))
      } else {
        visit(entry, nextSegments)
      }
    }
  }

  visit(api, [])
  return methods.sort()
}

const CONCRETE_SCHEMA_ID_PATTERN = /^CodevalancheDesktop[A-Za-z0-9]+$/

export function createCodevalancheDesktopHostCapabilityDescriptorSignature(descriptors) {
  const entries = Array.isArray(descriptors) ? descriptors : []
  const projected = entries.map((descriptor) => ({
    path: descriptor?.path,
    kind: descriptor?.kind,
    mutability: descriptor?.mutability,
    sender: descriptor?.sender,
    origin: descriptor?.origin,
    failure: descriptor?.failure,
    requestSchema: descriptor?.requestSchema,
    responseSchema: descriptor?.responseSchema,
  }))
  return createHash("sha256").update(JSON.stringify(projected)).digest("hex")
}

export function checkCodevalancheDesktopHostCapabilityDescriptors(
  api,
  descriptors,
  expectedDescriptorSignature,
) {
  const methods = enumerateCodevalancheDesktopHostMethods(api)
  const entries = Array.isArray(descriptors) ? descriptors : []
  const paths = entries.map((descriptor) => descriptor?.path).filter((path) => typeof path === "string")
  const methodSet = new Set(methods)
  const pathSet = new Set(paths)
  const added = methods.filter((method) => !pathSet.has(method))
  const removed = paths.filter((descriptorPath) => !methodSet.has(descriptorPath))
  const duplicates = [...new Set(paths.filter((descriptorPath, index) => paths.indexOf(descriptorPath) !== index))]
  const ordered = methods.length === paths.length
    && methods.every((method, index) => method === paths[index])
  const invalidSchemas = entries.flatMap((descriptor) => {
    const descriptorPath = descriptor?.path
    if (typeof descriptorPath !== "string" || !methodSet.has(descriptorPath)) return []
    const requestSchema = descriptor?.requestSchema
    const responseSchema = descriptor?.responseSchema
    const expectedSymbolicRequest = `symbolic:${descriptorPath}.request@1`
    const expectedSymbolicResponse = `symbolic:${descriptorPath}.response@1`
    const symbolicPair = requestSchema === expectedSymbolicRequest
      && responseSchema === expectedSymbolicResponse
    const concretePair = typeof requestSchema === "string"
      && typeof responseSchema === "string"
      && CONCRETE_SCHEMA_ID_PATTERN.test(requestSchema)
      && CONCRETE_SCHEMA_ID_PATTERN.test(responseSchema)
    return symbolicPair || concretePair ? [] : [descriptorPath]
  })
  const descriptorSignatureMismatch = expectedDescriptorSignature !== undefined
    && createCodevalancheDesktopHostCapabilityDescriptorSignature(entries) !== expectedDescriptorSignature

  if (!ordered || duplicates.length > 0 || invalidSchemas.length > 0 || descriptorSignatureMismatch) {
    return {
      ok: false,
      error: "desktop_host_descriptor_drift",
      added,
      removed,
      ...(duplicates.length > 0 ? { duplicates } : {}),
      ...(duplicates.length === 0 && added.length === 0 && removed.length === 0 && !ordered
        ? { reordered: true }
        : {}),
      ...(invalidSchemas.length > 0 ? { invalidSchemas: [...new Set(invalidSchemas)] } : {}),
      ...(descriptorSignatureMismatch ? { descriptorSignatureMismatch: true } : {}),
    }
  }

  const concreteMethods = entries
    .filter((descriptor) => !descriptor.requestSchema.startsWith("symbolic:"))
    .map((descriptor) => descriptor.path)
  return {
    ok: true,
    methods,
    concreteMethods,
    symbolicMethods: methods.filter((method) => !concreteMethods.includes(method)),
  }
}

export function checkCodevalancheDesktopHostContract(api, snapshot) {
  const methods = enumerateCodevalancheDesktopHostMethods(api)
  const expected = Array.isArray(snapshot?.methods) ? [...snapshot.methods] : []
  const expectedSet = new Set(expected)
  const methodSet = new Set(methods)
  const added = methods.filter((method) => !expectedSet.has(method))
  const removed = expected.filter((method) => !methodSet.has(method))
  const duplicates = expected.filter((method, index) => expected.indexOf(method) !== index)
  const uniqueDuplicates = [...new Set(duplicates)]
  const ordered = methods.length === expected.length
    && methods.every((method, index) => method === expected[index])
  if (snapshot?.version !== 1 || !ordered || uniqueDuplicates.length > 0) {
    return {
      ok: false,
      error: "desktop_host_contract_drift",
      added,
      removed,
      ...(uniqueDuplicates.length > 0 ? { duplicates: uniqueDuplicates } : {}),
      ...(uniqueDuplicates.length === 0 && added.length === 0 && removed.length === 0 && !ordered
        ? { reordered: true }
        : {}),
    }
  }
  return { ok: true, methods }
}

/**
 * The LIVING DesktopHost surface since the 2026-08-30 Electron deletion: the
 * Tauri bridge script, evaluated the way the shell evaluates it (lib.rs
 * `desktop_host_bridge_script()` substitutions, recording Tauri webview internals).
 * `windowControls` is removed before enumeration on purpose — it is the
 * Tauri-only window surface, and `tests/command_wiring.rs` pins that it never
 * enters the DesktopHost snapshot.
 */
export function loadCodevalancheDesktopHostBridge() {
  let bridgeSource = fs.readFileSync(
    path.join(repoRoot, "desktop", "src-tauri", "src", "desktop-host-bridge.js"),
    "utf8",
  )
  bridgeSource = bridgeSource
    .replaceAll("__MENU_ACTION_EVENT__", "codevalanche-desktop:menu-action")
    .replaceAll("__PLATFORM__", "windows")
    .replaceAll("__RENDERER_DRAWS_CONTROLS__", "true")
    .replaceAll("__MOBILE_BRIDGE_AVAILABLE__", "false")
    .replaceAll("__STRIP_HEIGHT__", "36")
    .replaceAll("__DRAG_REGION_ATTRIBUTE__", "data-tauri-drag-region")
  const sandboxWindow = {
    ...codevalancheTauriInternalsStub({
      invoke: () => Promise.resolve(undefined),
      listen: () => Promise.resolve(() => {}),
    }),
  }
  const sandbox = { window: sandboxWindow, console, Object, Promise, URL }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(bridgeSource, sandbox)
  const api = sandboxWindow.codevalancheDesktop
  if (!api || typeof api !== "object") throw new Error("desktop_host_bridge_missing")
  // The bridge object is frozen; project it without the Tauri-only key.
  const projected = {}
  for (const key of Object.keys(api)) {
    if (key === "windowControls" || TAURI_ONLY_BRIDGE_METHODS.has(key)) continue
    projected[key] = api[key]
  }
  return projected
}

function readSnapshot() {
  return JSON.parse(fs.readFileSync(snapshotPath, "utf8"))
}

function writeSnapshot() {
  const snapshot = {
    version: 1,
    methods: enumerateCodevalancheDesktopHostMethods(loadCodevalancheDesktopHostBridge()),
    descriptorSignature: createCodevalancheDesktopHostCapabilityDescriptorSignature(
      CODEVALANCHE_DESKTOP_HOST_CAPABILITIES,
    ),
  }
  fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8")
  return snapshot
}

function runCli(argv) {
  if (argv.includes("--write")) {
    const snapshot = writeSnapshot()
    process.stdout.write(`desktop host snapshot written (${snapshot.methods.length} methods)\n`)
    return 0
  }
  if (argv.includes("--check")) {
    const api = loadCodevalancheDesktopHostBridge()
    const snapshot = readSnapshot()
    const result = checkCodevalancheDesktopHostContract(api, snapshot)
    if (!result.ok) {
      process.stderr.write(`${JSON.stringify(result)}\n`)
      return 1
    }
    const descriptorResult = checkCodevalancheDesktopHostCapabilityDescriptors(
      api,
      CODEVALANCHE_DESKTOP_HOST_CAPABILITIES,
      snapshot.descriptorSignature,
    )
    if (!descriptorResult.ok) {
      process.stderr.write(`${JSON.stringify(descriptorResult)}\n`)
      return 1
    }
    process.stdout.write(`desktop host contract matches (${result.methods.length} methods)\n`)
    return 0
  }
  process.stderr.write("usage: node scripts/codevalanche-desktop-host-contract-census.mjs --check|--write\n")
  return 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2))
}
