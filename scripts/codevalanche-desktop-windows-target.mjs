import { closeSync, openSync, readSync, readdirSync } from "node:fs"
import path from "node:path"
import { getEnvironment } from "../lib/config/environment.ts"
import { CODEVALANCHE_WHISPER_SERVER_VENDOR } from "./fetch-whisper-server-binary.mjs"
// The packaging host can be x64 while every native Windows payload is ARM64.
const triples = Object.freeze({ x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc" })

export function windowsTarget(env = getEnvironment(), host = process.platform === "win32" ? process.arch : "x64") {
  const cargo = env.CARGO_BUILD_TARGET
  const inferred = Object.keys(triples).find((arch) => triples[arch] === cargo)
  const arch = env.CODEVALANCHE_DESKTOP_WINDOWS_ARCH ?? inferred ?? host
  if (!Object.hasOwn(triples, arch) || (inferred && inferred !== arch)) {
    throw new Error("unsupported_or_conflicting_windows_target")
  }
  return { arch, platform: `win32-${arch}`, triple: triples[arch] }
}


// Only these separate processes (and Whisper's own private DLLs) use x64
// emulation on Windows 11 ARM. Never exempt a directory or an in-process DLL.
const emulated = new Set([
  "resources/runtime/codex-job-launcher/codevalanche-codex-job-launcher.exe",
  ...[
    ...Object.keys(CODEVALANCHE_WHISPER_SERVER_VENDOR.files),
    "vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll", "msvcp140_1.dll",
    "msvcp140_2.dll", "msvcp140_atomic_wait.dll", "vcomp140.dll",
  ].map((file) => "resources/runtime/whisper-server/" + file),
])

export function classifyWindowsBinary(file, bytes, arch) {
  const offset = bytes.length >= 64 ? bytes.readUInt32LE(60) : 0
  if (offset < 64 || offset + 6 > bytes.length || bytes.readUInt16LE(0) !== 0x5a4d
      || bytes.readUInt32LE(offset) !== 0x4550) throw new Error("invalid_pe:" + file)
  const machine = bytes.readUInt16LE(offset + 4)
  const x64Process = arch === "arm64" && emulated.has(file)
  const expected = x64Process || arch === "x64" ? 0x8664 : 0xaa64
  if (machine !== expected) throw new Error(`windows_binary_architecture_mismatch:${file}:${machine.toString(16)}`)
  return x64Process ? "emulated-x64" : arch
}

export function inspectWindowsPayload(root, arch) {
  const inventory = []
  const header = Buffer.alloc(65536)
  for (const file of readdirSync(root, { recursive: true }).sort()) {
    if (!/\.(?:dll|exe|node)$/iu.test(file)) continue
    const fd = openSync(path.join(root, file), "r")
    try {
      const bytes = header.subarray(0, readSync(fd, header, 0, header.length, 0))
      const name = file.replaceAll("\\", "/")
      inventory.push({ file: name, architecture: classifyWindowsBinary(name, bytes, arch) })
    } finally {
      closeSync(fd)
    }
  }
  if (!inventory.length) throw new Error("windows_payload_empty")
  return inventory
}
