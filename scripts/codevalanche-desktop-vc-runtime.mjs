#!/usr/bin/env node
// Every executable and DLL the installer ships must start on a clean Windows,
// one without the Visual C++ Redistributable (Windows Sandbox is one). A
// binary that imports VCRUNTIME140.dll, MSVCP140.dll or another Visual C++
// runtime DLL needs that DLL beside it, or Windows stops it with "The code
// execution cannot proceed because VCRUNTIME140.dll was not found". The Rust
// helpers link the runtime in (.cargo/config.toml, +crt-static); this gate
// reads the import table of every shipped binary and names any that still
// depends on a runtime DLL the payload does not carry.
//
// The Universal CRT (api-ms-win-crt-*, ucrtbase.dll) is part of Windows 10
// and later, so it is not a gap.

import { windowsTarget } from "./codevalanche-desktop-windows-target.mjs"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import { pathToFileURL } from "node:url"

const target = windowsTarget()
export const CODEVALANCHE_VC_RUNTIME_DLL = /^(?:vcruntime140(?:_1|_threads)?|msvcp140(?:_1|_2|_atomic_wait|_codecvt_ids)?|vcomp140|concrt140|vccorlib140)\.dll$/iu

/**
 * Third-party binaries shipped without their runtime beside them. Each is
 * reported, never hidden. Empty: whisper-server and ONNX Runtime now carry
 * the runtime (CODEVALANCHE_VC_RUNTIME_PAYLOAD).
 */
export const CODEVALANCHE_VC_RUNTIME_KNOWN_THIRD_PARTY = Object.freeze([])

/**
 * The Visual C++ runtime DLLs the payload ships beside the vendor-built
 * binaries that import them (Microsoft's app-local deployment), by payload
 * folder. whisper-server.exe finds them beside itself; the shell loads
 * onnxruntime.dll with its own folder first (codevalanche-voice runtime.rs).
 */
export const CODEVALANCHE_VC_RUNTIME_PAYLOAD = Object.freeze({
  "resources/runtime/whisper-server/": Object.freeze([
    "vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll", "msvcp140_1.dll",
    "msvcp140_2.dll", "msvcp140_atomic_wait.dll", "vcomp140.dll",
  ]),
  [`resources/runtime/onnxruntime/${target.triple}/lib/`]: Object.freeze([
    "vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll", "msvcp140_1.dll",
    "msvcp140_2.dll", "msvcp140_atomic_wait.dll",
  ].filter((name) => target.arch !== "arm64" || name !== "vcruntime140_1.dll")),
})

/** Where each payload folder's copies are staged (one source per destination). */
export const CODEVALANCHE_VC_RUNTIME_STAGE = ".creator/vc-runtime-package"
export function codevalancheVcRuntimeStageFolder(destination) {
  return destination.replace(/^resources\/runtime\//u, "").replace(/\/$/u, "").replace(/\//gu, "-")
}

/** The resource map entries (sources relative to desktop/src-tauri). */
export function codevalancheVcRuntimeResources() {
  const resources = {}
  for (const [destination, names] of Object.entries(CODEVALANCHE_VC_RUNTIME_PAYLOAD)) {
    for (const name of names) {
      resources[`../../${CODEVALANCHE_VC_RUNTIME_STAGE}/${codevalancheVcRuntimeStageFolder(destination)}/${name}`] = `${destination}${name}`
    }
  }
  return resources
}

/** Every payload destination that is a shipped Visual C++ runtime DLL. */
export function codevalancheVcRuntimeDestinations() {
  return Object.values(codevalancheVcRuntimeResources())
}

/** The DLL names a PE file imports (empty for anything that is not a PE). */
export function readPeImports(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) return []
  const pe = buffer.readUInt32LE(0x3c)
  if (pe + 24 > buffer.length || buffer.readUInt32LE(pe) !== 0x00004550) return []
  const sectionCount = buffer.readUInt16LE(pe + 6)
  const optionalSize = buffer.readUInt16LE(pe + 20)
  const optional = pe + 24
  const magic = buffer.readUInt16LE(optional)
  const directories = optional + (magic === 0x20b ? 112 : 96)
  if (directories + 16 > buffer.length) return []
  const importRva = buffer.readUInt32LE(directories + 8)
  if (importRva === 0) return []
  const sections = []
  for (let index = 0, at = optional + optionalSize; index < sectionCount; index += 1, at += 40) {
    if (at + 40 > buffer.length) return []
    const virtualSize = buffer.readUInt32LE(at + 8)
    const virtualAddress = buffer.readUInt32LE(at + 12)
    const rawSize = buffer.readUInt32LE(at + 16)
    const rawPointer = buffer.readUInt32LE(at + 20)
    sections.push({ virtualAddress, size: Math.max(virtualSize, rawSize), rawPointer })
  }
  const offset = (rva) => {
    const section = sections.find((s) => rva >= s.virtualAddress && rva < s.virtualAddress + s.size)
    return section ? rva - section.virtualAddress + section.rawPointer : null
  }
  const names = []
  for (let at = offset(importRva); at !== null && at + 20 <= buffer.length; at += 20) {
    const nameRva = buffer.readUInt32LE(at + 12)
    if (nameRva === 0) break
    const start = offset(nameRva)
    if (start === null) break
    const end = buffer.indexOf(0, start)
    if (end < 0) break
    names.push(buffer.toString("latin1", start, end))
  }
  return names
}

function walk(directory, found = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) walk(full, found)
    else if (/\.(?:exe|dll)$/iu.test(entry.name)) found.push(full)
  }
  return found
}

function namesIn(directory, cache) {
  if (!cache.has(directory)) cache.set(directory, new Set(readdirSync(directory).map((name) => name.toLowerCase())))
  return cache.get(directory)
}

/**
 * Every shipped binary under `root` (the unpacked payload, the install folder)
 * whose Visual C++ runtime import is not satisfied. A DLL is found beside the
 * importing file; a DLL may also be found at the root, where the shell that
 * loads it lives.
 */
export function findCodevalancheDesktopVcRuntimeGaps(root, { knownThirdParty = CODEVALANCHE_VC_RUNTIME_KNOWN_THIRD_PARTY } = {}) {
  if (!statSync(root).isDirectory()) throw new Error(`codevalanche-vc-runtime: not a folder: ${root}`)
  const cache = new Map()
  const gaps = []
  const known = []
  for (const file of walk(root)) {
    const relative = path.relative(root, file).split(path.sep).join("/")
    const directory = path.dirname(file)
    const isDll = /\.dll$/iu.test(file)
    for (const dll of readPeImports(readFileSync(file))) {
      if (!CODEVALANCHE_VC_RUNTIME_DLL.test(dll)) continue
      const wanted = dll.toLowerCase()
      if (namesIn(directory, cache).has(wanted)) continue
      if (isDll && namesIn(root, cache).has(wanted)) continue
      const row = { file: relative, dll }
      if (knownThirdParty.some((prefix) => relative.startsWith(prefix))) known.push(row)
      else gaps.push(row)
    }
  }
  return { gaps, known }
}

/** Throws with every gap named; logs the known third-party ones. */
export function assertCodevalancheDesktopVcRuntime(root, log = () => {}) {
  const { gaps, known } = findCodevalancheDesktopVcRuntimeGaps(root)
  const byFile = (rows) => [...new Set(rows.map((row) => row.file))]
  for (const file of byFile(known)) {
    log(`[vc-runtime] KNOWN third-party binary needs the Visual C++ runtime beside it: ${file}`)
  }
  if (gaps.length > 0) {
    throw new Error(
      "codevalanche-vc-runtime: these shipped binaries need a Visual C++ runtime DLL that a clean Windows lacks"
      + ` (link the runtime in, or ship the DLL beside them): ${gaps.map((row) => `${row.file} -> ${row.dll}`).join("; ")}`,
    )
  }
  log(`[vc-runtime] every first-party binary starts without the Visual C++ Redistributable`)
  return { gaps, known }
}

const isMain = typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    const root = process.argv[2]
    if (!root || process.argv.length > 3) throw new Error("usage: node scripts/codevalanche-desktop-vc-runtime.mjs <install-or-unpacked-folder>")
    assertCodevalancheDesktopVcRuntime(path.resolve(root), (line) => console.log(line))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
