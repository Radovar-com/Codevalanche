/**
 * RuntimePackDescriptor — the "driver" half of the runtime bus (F3,
 * WO-LOCAL-RUNTIME-BUS).
 *
 * A MODEL is data about weights (ModelPackageV2). A RUNTIME PACK is data about
 * an ENGINE build: which formats and operations it serves, which protocol
 * versions it speaks, which OS/arch/accelerator it runs on, and — decisively —
 * the exact digests of every payload file it consists of. The pack is what
 * updates independently of the application: a new architecture family lands as
 * a new pack, not as a Codevalanche release (the program's founding promise).
 *
 * Pack #1 describes the ALREADY-VENDORED llama.cpp b10453 Vulkan build. Its
 * descriptor is GENERATED (scripts/generate-codevalanche-runtime-pack-descriptor.mts)
 * by hashing the real payload on disk and committed, with a drift pin that
 * regenerates and fails on any divergence — the same codegen discipline the
 * engine-control catalog projection uses, for the same reason: a hand-copied
 * digest is how two spellings of one binary drift apart while both stay green.
 *
 * Verification here is DESCRIPTOR-shape and PAYLOAD-digest only. Publisher
 * signatures, anti-rollback and A/B activation are F6's layer ON TOP of this
 * type — a pack that arrives out-of-band must additionally be signed, while
 * pack #1 arrives inside Codevalanche's own signed installer.
 */

import crypto from "node:crypto"
import { createReadStream } from "node:fs"
import path from "node:path"

export const CODEVALANCHE_RUNTIME_PACK_FORMAT = "codevalanche-runtime-pack/v1"
const CODEVALANCHE_RUNTIME_PACK_LEGACY_SIGNED_FORMAT = "creator-runtime-pack/v1"

const CODEVALANCHE_RUNTIME_PACK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const WINDOWS_RESERVED_PATH_STEM_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/

export type CodevalancheRuntimePackOperation = "chat" | "transcribe" | "codex"
type CodevalancheRuntimePackArtifactFormat = "gguf" | "ggml-whisper" | "native-cli"

type CodevalancheRuntimePackPayloadFile = {
  readonly file: string
  readonly sizeBytes: number
  readonly sha256: string
}

export type CodevalancheRuntimePackDescriptor = {
  readonly format: typeof CODEVALANCHE_RUNTIME_PACK_FORMAT | typeof CODEVALANCHE_RUNTIME_PACK_LEGACY_SIGNED_FORMAT
  readonly packId: string
  /** Human-readable engine identity, e.g. "llama.cpp". */
  readonly engine: string
  /** The engine's own build/version string, read from the binary, never invented. */
  readonly engineVersion: string
  /** Monotonic pack revision for anti-rollback (F6). Starts at 1. */
  readonly packRevision: number
  readonly os: readonly ("windows" | "macos")[]
  readonly arch: readonly ("x64" | "arm64")[]
  readonly accelerators: readonly ("cpu" | "vulkan" | "metal")[]
  readonly artifactFormats: readonly CodevalancheRuntimePackArtifactFormat[]
  readonly operations: readonly CodevalancheRuntimePackOperation[]
  /** EngineHost protocol versions this pack's server can be driven through. */
  readonly protocolVersions: readonly number[]
  /** The server executable, relative to the payload root. */
  readonly entrypoint: string
  /**
   * Every payload file that participates in serving, with its exact digest.
   * The entrypoint MUST be among them. Files are named relative to the payload
   * root; a name that could traverse is refused by the reader.
   */
  readonly payload: readonly CodevalancheRuntimePackPayloadFile[]
}

/**
 * Strict reader: null rather than a partial descriptor. Same posture as every
 * other admission record in this repository — a descriptor that cannot vouch
 * for its payload cannot authorize anything.
 */
export function readCodevalancheRuntimePackDescriptor(value: unknown): CodevalancheRuntimePackDescriptor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.format !== CODEVALANCHE_RUNTIME_PACK_FORMAT
      && record.format !== CODEVALANCHE_RUNTIME_PACK_LEGACY_SIGNED_FORMAT) return null
  const packId = readNonEmpty(record.packId)
  const engine = readNonEmpty(record.engine)
  const engineVersion = readNonEmpty(record.engineVersion)
  const entrypoint = readSafeRelativeFile(record.entrypoint)
  if (!packId || !isCodevalancheRuntimePackId(packId) || !engine || !engineVersion || !entrypoint) return null
  if (!Number.isSafeInteger(record.packRevision) || (record.packRevision as number) < 1) return null

  const operations = readStringArray(record.operations, new Set(["chat", "transcribe", "codex"]))
  const artifactFormats = readStringArray(record.artifactFormats, new Set(["gguf", "ggml-whisper", "native-cli"]))
  const os = readStringArray(record.os, new Set(["windows", "macos"]))
  const arch = readStringArray(record.arch, new Set(["x64", "arm64"]))
  const accelerators = readStringArray(record.accelerators, new Set(["cpu", "vulkan", "metal"]))
  if (!operations?.length || !artifactFormats?.length || !os?.length || !arch?.length || !accelerators?.length) {
    return null
  }
  const protocolVersions = Array.isArray(record.protocolVersions) &&
    record.protocolVersions.length > 0 &&
    record.protocolVersions.every((entry) => Number.isSafeInteger(entry) && (entry as number) >= 1) &&
    new Set(record.protocolVersions).size === record.protocolVersions.length
    ? record.protocolVersions as number[]
    : null
  if (!protocolVersions) return null

  if (!Array.isArray(record.payload) || record.payload.length === 0) return null
  const payload: CodevalancheRuntimePackPayloadFile[] = []
  const payloadFiles = new Set<string>()
  for (const entry of record.payload) {
    if (!entry || typeof entry !== "object") return null
    const row = entry as Record<string, unknown>
    const file = readSafeRelativeFile(row.file)
    const sha256 = readNonEmpty(row.sha256)
    if (!file || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)) return null
    if (!Number.isSafeInteger(row.sizeBytes) || (row.sizeBytes as number) <= 0) return null
    if (payloadFiles.has(file)) return null
    payloadFiles.add(file)
    payload.push({ file, sizeBytes: row.sizeBytes as number, sha256 })
  }
  if (!payload.some((entry) => entry.file === entrypoint)) return null

  return {
    format: record.format,
    packId,
    engine,
    engineVersion,
    packRevision: record.packRevision as number,
    os: os as ("windows" | "macos")[],
    arch: arch as ("x64" | "arm64")[],
    accelerators: accelerators as ("cpu" | "vulkan" | "metal")[],
    artifactFormats: artifactFormats as CodevalancheRuntimePackArtifactFormat[],
    operations: operations as CodevalancheRuntimePackOperation[],
    protocolVersions,
    entrypoint,
    payload,
  }
}

/**
 * A runtime pack id is persisted in Windows path names and pointer files. Keep
 * it canonical before any caller interpolates it into a path: one lowercase
 * spelling, one ordinary segment, and no DOS device aliases.
 */
export function isCodevalancheRuntimePackId(value: string): boolean {
  if (!CODEVALANCHE_RUNTIME_PACK_ID_PATTERN.test(value) || value.endsWith(".")) return false
  const stem = value.split(".", 1)[0]!
  return !WINDOWS_RESERVED_PATH_STEM_PATTERN.test(stem)
}

export type CodevalancheRuntimePackPayloadVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly file: string; readonly reason: "missing" | "size_mismatch" | "digest_mismatch" }

/**
 * Verifies a pack's payload against the bytes at `payloadRoot`. Streams every
 * hash — pack payloads are tens of megabytes and this runs at activation, not
 * per request. First failure wins: an activation report needs the FIRST lie,
 * not an inventory of them.
 */
export async function verifyCodevalancheRuntimePackPayload(
  descriptor: CodevalancheRuntimePackDescriptor,
  payloadRoot: string,
): Promise<CodevalancheRuntimePackPayloadVerdict> {
  const { lstat, realpath } = await import("node:fs/promises")
  const root = path.resolve(payloadRoot)
  if (await realpath(/*turbopackIgnore: true*/ root).catch(() => null) !== root) return { ok: false, file: descriptor.entrypoint, reason: "missing" }
  for (const entry of descriptor.payload) {
    const filePath = path.resolve(root, entry.file)
    const relative = path.relative(root, filePath)
    if (relative.startsWith("..") || path.isAbsolute(relative)) return { ok: false, file: entry.file, reason: "missing" }
    const stats = await lstat(/*turbopackIgnore: true*/ filePath, { bigint: true }).catch(() => null)
    if (!stats?.isFile() || stats.isSymbolicLink() || await realpath(/*turbopackIgnore: true*/ filePath).catch(() => null) !== filePath) return { ok: false, file: entry.file, reason: "missing" }
    if (stats.size !== BigInt(entry.sizeBytes)) return { ok: false, file: entry.file, reason: "size_mismatch" }
    const digest = await hashFile(filePath)
    const after = await lstat(/*turbopackIgnore: true*/ filePath, { bigint: true }).catch(() => null)
    if (!after || ["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(key => stats[key as keyof typeof stats] !== after[key as keyof typeof after])) return { ok: false, file: entry.file, reason: "digest_mismatch" }
    if (digest !== entry.sha256) return { ok: false, file: entry.file, reason: "digest_mismatch" }
  }
  return { ok: true }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256")
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(/*turbopackIgnore: true*/ filePath)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("end", () => resolve())
    stream.on("error", reject)
  })
  return hash.digest("hex")
}

function readNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function readSafeRelativeFile(value: unknown): string | null {
  const text = readNonEmpty(value)
  if (!text) return null
  if (text.includes("\\") || text.includes(":") || path.posix.isAbsolute(text)) return null
  const segments = text.split("/")
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.startsWith("."))) return null
  if (path.posix.normalize(text) !== text) return null
  return text
}

function readStringArray(value: unknown, allowed: ReadonlySet<string>): string[] | null {
  if (!Array.isArray(value)) return null
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== "string" || !allowed.has(entry) || seen.has(entry)) return null
    seen.add(entry)
    out.push(entry)
  }
  return out
}
