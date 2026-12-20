// TypeScript seam for the Rust kernel host: the door through which the product
// reaches codevalanche-text-core, codevalanche-fs-journal, codevalanche-workspace-kernel and
// codevalanche-index-core.
//
// WHY THIS IS A SEPARATE MODULE FROM codevalancheNativeHostClient.ts
// That module is the graded contract for the Level 1 beachhead handshake: the
// Rust satellite harness resolves its readers by name and grades a real host's
// bytes with them. Growing it a second vocabulary would mean every change to
// the kernel request set edits a file whose job is to be stable. So the NDJSON
// plumbing is written twice — about eighty lines — and the beachhead contract
// stays untouched.
//
// POSTURE. Identical to the beachhead: a version mismatch, an oversized frame,
// an unknown reply shape and a reply that does not conform to its reader are
// all typed refusals. Nothing here coerces a malformed frame into a usable
// value, because a client that repairs a host's output cannot tell a working
// host from a broken one.
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { createHash } from "node:crypto"
import { readCodevalancheKernelBulkAck } from "./codevalancheNativeKernelBulkAck.ts"
export { readCodevalancheKernelBulkAck, type CodevalancheKernelBulkAck } from "./codevalancheNativeKernelBulkAck.ts"

import {
  readHostApiTextSearchRequest,
  type HostApiTextSearchRequest,
  type HostApiWireNeedle,
} from "../generated/contracts/host-api/text-search.ts"
import {
  HOST_API_KERNEL_CAPABILITIES,
  HOST_API_MUTATING_KERNEL_CAPABILITIES,
  HOST_API_REQUIRED_CAPABILITY,
  HOST_API_VERSION,
} from "../generated/contracts/host-api-capabilities/capabilities.ts"
import {
  NATIVE_BULK_DEFAULT_MAX_TRANSFER_BYTES,
  NATIVE_BULK_MAX_CHUNK_PAYLOAD_BYTES,
  NATIVE_BULK_PROTOCOL_VERSION,
  NATIVE_MAX_FRAME_BYTES,
  NATIVE_PROTOCOL_VERSION,
} from "../generated/contracts/wire-constants/wire-constants.ts"
import { readCodevalancheKernelOwnedRequest, type CodevalancheKernelOwnedRequest } from "./codevalancheNativeKernelOwnedContracts.ts"
import { buildCodevalancheDesktopNativeChildEnv } from "./codevalancheDesktopNativeChildEnv.ts"
import {
  createCodevalancheNativeStdioExitOrdering,
  createCodevalancheNativeStdioLineFramer,
  createCodevalancheNativeStdioStderrSink,
} from "./codevalancheNativeStdioTransport.ts"

/** The request/response vocabulary version this client speaks: `codevalanche_host_api::HOST_API_VERSION` (generated). */
export const CODEVALANCHE_KERNEL_API_VERSION = HOST_API_VERSION

/** Frame ceiling: `codevalanche_native_protocol::MAX_FRAME_BYTES` (generated). */
export const CODEVALANCHE_KERNEL_MAX_FRAME_BYTES = NATIVE_MAX_FRAME_BYTES

/** The separately-versioned bulk plane: `codevalanche_native_protocol::BULK_PROTOCOL_VERSION` (generated). */
export const CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION = NATIVE_BULK_PROTOCOL_VERSION

/** Raw bytes per chunk (`MAX_CHUNK_PAYLOAD_BYTES`, generated); base64 expansion keeps the JSON line below 1 MiB. */
export const CODEVALANCHE_KERNEL_BULK_CHUNK_BYTES = NATIVE_BULK_MAX_CHUNK_PAYLOAD_BYTES

/** `codevalanche_native_protocol::DEFAULT_MAX_TRANSFER_BYTES` (generated). */
export const CODEVALANCHE_KERNEL_MAX_TRANSFER_BYTES = NATIVE_BULK_DEFAULT_MAX_TRANSFER_BYTES

const MAX_RESPONSE_FRAME_BYTES = 64 * 1024 * 1024

/** A larger reply ceiling is an explicit session opt-in, bounded at 64 MiB. */
export function normalizeCodevalancheKernelMaxResponseFrameBytes(value?: number): number {
  const limit = value === undefined ? CODEVALANCHE_KERNEL_MAX_FRAME_BYTES : value
  if (!Number.isSafeInteger(limit)
    || limit < CODEVALANCHE_KERNEL_MAX_FRAME_BYTES
    || limit > MAX_RESPONSE_FRAME_BYTES) {
    throw new CodevalancheKernelProtocolError(
      "invalid_response_frame_limit",
      `expected an integer from ${CODEVALANCHE_KERNEL_MAX_FRAME_BYTES} to ${MAX_RESPONSE_FRAME_BYTES}`,
    )
  }
  return limit
}

/** Models retain all upstream ids; release history retains bounded audit
 * generations. UTF-8 replacement, derived display evidence and outer JSON
 * escaping can exceed the ordinary reply ceiling. Only these explicit
 * profiles use the existing 512 MiB bulk bound. */
export type CodevalancheKernelResponseFrameProfile = "modelsCatalog" | "releaseHistory"
export function resolveCodevalancheKernelResponseFrameBytes(value?: number, profile?: CodevalancheKernelResponseFrameProfile): number {
  if (profile === undefined) return normalizeCodevalancheKernelMaxResponseFrameBytes(value)
  if (profile !== "modelsCatalog" && profile !== "releaseHistory") throw new CodevalancheKernelProtocolError("invalid_response_frame_profile")
  const limit = value ?? CODEVALANCHE_KERNEL_MAX_TRANSFER_BYTES
  if (!Number.isSafeInteger(limit) || limit < CODEVALANCHE_KERNEL_MAX_FRAME_BYTES || limit > CODEVALANCHE_KERNEL_MAX_TRANSFER_BYTES) {
    throw new CodevalancheKernelProtocolError("invalid_response_frame_limit", `expected an integer from ${CODEVALANCHE_KERNEL_MAX_FRAME_BYTES} to ${CODEVALANCHE_KERNEL_MAX_TRANSFER_BYTES}`)
  }
  return limit
}

export type CodevalancheKernelBulkFrame =
  | {
      readonly type: "bulk_begin"
      readonly transfer: string
      readonly kind: string
      readonly totalBytes: number
      readonly sha256: string
      readonly chunkBytes: number
    }
  | { readonly type: "bulk_chunk"; readonly transfer: string; readonly seq: number; readonly data: string }
  | { readonly type: "bulk_end"; readonly transfer: string }
  | { readonly type: "bulk_abort"; readonly transfer: string; readonly reason: string }

const BULK_TRANSFER_ID = /^[A-Za-z0-9._-]{1,64}$/
const SHA256_HEX = /^[a-f0-9]{64}$/

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

/** Plans exactly the `codevalanche-native-protocol` bulk-v2 wire shape. */
export function planCodevalancheKernelBulkTransfer(
  transfer: string,
  kind: string,
  payload: Uint8Array,
): ReadonlyArray<CodevalancheKernelBulkFrame> {
  if (!BULK_TRANSFER_ID.test(transfer)) {
    throw new CodevalancheKernelProtocolError("invalid_transfer_id", transfer)
  }
  if (!kind || kind.length > 100) {
    throw new CodevalancheKernelProtocolError("invalid_transfer_kind")
  }
  if (payload.byteLength > CODEVALANCHE_KERNEL_MAX_TRANSFER_BYTES) {
    throw new CodevalancheKernelProtocolError(
      "transfer_too_large",
      `${payload.byteLength} bytes exceeds ${CODEVALANCHE_KERNEL_MAX_TRANSFER_BYTES}`,
    )
  }
  const bytes = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
  const frames: CodevalancheKernelBulkFrame[] = [{
    type: "bulk_begin",
    transfer,
    kind,
    totalBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    chunkBytes: CODEVALANCHE_KERNEL_BULK_CHUNK_BYTES,
  }]
  let seq = 0
  for (let offset = 0; offset < bytes.byteLength; offset += CODEVALANCHE_KERNEL_BULK_CHUNK_BYTES) {
    frames.push({
      type: "bulk_chunk",
      transfer,
      seq,
      data: bytes.subarray(offset, offset + CODEVALANCHE_KERNEL_BULK_CHUNK_BYTES).toString("base64"),
    })
    seq += 1
  }
  frames.push({ type: "bulk_end", transfer })
  return frames
}

/**
 * The capabilities a kernel host may be granted, spelled exactly as the Rust
 * `KernelCapability` serializes them: generated from `KernelCapability::ALL`
 * (scripts/contracts/generate-host-api-contracts.mjs --profile capabilities).
 */
export const CODEVALANCHE_KERNEL_CAPABILITIES = HOST_API_KERNEL_CAPABILITIES

export type CodevalancheKernelCapability = (typeof CODEVALANCHE_KERNEL_CAPABILITIES)[number]

/** A capability that permits an effect outside the host process (`KernelCapability::is_mutating`, generated). */
export const CODEVALANCHE_KERNEL_MUTATING_CAPABILITIES: ReadonlySet<CodevalancheKernelCapability> = new Set(
  HOST_API_MUTATING_KERNEL_CAPABILITIES,
)

export type CodevalancheKernelHello = {
  readonly protocolVersion: number
  readonly host: string
  readonly hostVersion: string
  readonly apiVersion: number
  readonly bulkProtocolVersion: number
  readonly concurrentWorkers: number
  readonly capabilities: ReadonlyArray<CodevalancheKernelCapability>
  /** True when any granted capability permits an effect outside the host process. */
  readonly mutating: boolean
  readonly pid: number
}

/**
 * A refusal from the host, carrying the kernel's own code verbatim.
 *
 * `code` is never remapped on either side. Two vocabularies for one failure is
 * how a caller ends up handling `anchor_ambiguous` and missing
 * `ambiguous_match`.
 */
export type CodevalancheKernelWireError = {
  readonly kernel: string
  readonly code: string
  readonly detail: string
  readonly path?: string
  readonly callerFixable: boolean
}

export class CodevalancheKernelProtocolError extends Error {
  readonly code: string
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = "CodevalancheKernelProtocolError"
    this.code = code
  }
}

export class CodevalancheKernelRequestError extends Error {
  readonly wire: CodevalancheKernelWireError
  constructor(wire: CodevalancheKernelWireError) {
    super(`${wire.kernel}/${wire.code}: ${wire.detail}`)
    this.name = "CodevalancheKernelRequestError"
    this.wire = wire
  }
  /** True when changing the request could plausibly make it succeed. */
  get callerFixable(): boolean {
    return this.wire.callerFixable
  }
}

/**
 * Fail-closed reader for the kernel handshake.
 *
 * Null means "does not conform" and the caller refuses the session. A host that
 * cannot name itself, announces an api version this client does not speak, or
 * claims a capability outside the known set is not a host this client will talk
 * to — an unknown capability string is refused rather than passed through,
 * because a grant list the client cannot interpret is a grant list it must not
 * report to the product as if it understood it.
 */
export function readCodevalancheKernelHelloAck(value: unknown): CodevalancheKernelHello | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const frame = value as Record<string, unknown>
  if (frame.type !== "hello_ack") return null
  if (frame.protocolVersion !== NATIVE_PROTOCOL_VERSION) return null
  if (frame.apiVersion !== CODEVALANCHE_KERNEL_API_VERSION) return null
  if (frame.bulkProtocolVersion !== CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION) return null
  if (
    typeof frame.concurrentWorkers !== "number" ||
    !Number.isSafeInteger(frame.concurrentWorkers) ||
    frame.concurrentWorkers < 2
  ) return null
  const host = typeof frame.host === "string" ? frame.host.trim() : ""
  const hostVersion = typeof frame.hostVersion === "string" ? frame.hostVersion.trim() : ""
  if (!host || !hostVersion) return null
  if (!Array.isArray(frame.capabilities)) return null
  const known = new Set<string>(CODEVALANCHE_KERNEL_CAPABILITIES)
  const capabilities: CodevalancheKernelCapability[] = []
  for (const entry of frame.capabilities) {
    if (typeof entry !== "string" || !known.has(entry)) return null
    capabilities.push(entry as CodevalancheKernelCapability)
  }
  const pid = frame.pid
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1) return null
  // The host states this rather than the client deriving it: if the two ever
  // disagree about which capabilities mutate, the host is the one that will act.
  if (typeof frame.mutating !== "boolean") return null
  return {
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    host,
    hostVersion,
    apiVersion: CODEVALANCHE_KERNEL_API_VERSION,
    bulkProtocolVersion: CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION,
    concurrentWorkers: frame.concurrentWorkers,
    capabilities,
    mutating: frame.mutating,
    pid,
  }
}

/**
 * Fail-closed reader for a response envelope.
 *
 * Returns the raw frame only when it is a well-formed envelope: an integer id
 * and a status that is exactly `"ok"` or `"err"`, with a conforming `error`
 * object when it is `"err"`. Anything else is null and the session refuses it.
 */
export function readCodevalancheKernelResponseEnvelope(
  value: unknown,
): { readonly id: number; readonly ok: true; readonly frame: Record<string, unknown> } | {
  readonly id: number
  readonly ok: false
  readonly error: CodevalancheKernelWireError
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const frame = value as Record<string, unknown>
  const id = frame.id
  if (typeof id !== "number" || !Number.isInteger(id) || id < 0) return null
  if (frame.status === "ok") {
    if (typeof frame.result !== "string" || frame.result.length === 0) return null
    return { id, ok: true, frame }
  }
  if (frame.status !== "err") return null
  const error = readCodevalancheKernelWireError(frame.error)
  if (!error) return null
  return { id, ok: false, error }
}

// This is an opt-in encoding of the existing trusted native HTTP body. Read
// only its small fixed header: parsing the body would recreate the large JSON
// allocation this transport avoids. Framing still enforces the session cap.
const STUDIO_RAW_RESPONSE_PREFIX = /^\{"id":(0|[1-9]\d*),"status":"ok","result":"studioAppUiStateRaw","bodyBytes":(0|[1-9]\d*),"body":/u

function readStudioRawResponseLine(line: string): Record<string, unknown> | null {
  const header = STUDIO_RAW_RESPONSE_PREFIX.exec(line)
  if (!header) return null
  const id = Number(header[1]), bodyBytes = Number(header[2])
  const bodyJson = line.slice(header[0].length, -1)
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(bodyBytes)
    || !line.endsWith("}") || !bodyJson.startsWith('{"ok":true,') || !bodyJson.endsWith("}")
    || Buffer.byteLength(bodyJson, "utf8") !== bodyBytes) {
    throw new CodevalancheKernelProtocolError("malformed_raw_response")
  }
  return { id, status: "ok", result: "studioAppUiState", response: { status: 200, noStore: true, bodyJson } }
}

/** Fail-closed reader for the refusal payload. */
export function readCodevalancheKernelWireError(value: unknown): CodevalancheKernelWireError | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const kernel = typeof raw.kernel === "string" ? raw.kernel.trim() : ""
  const code = typeof raw.code === "string" ? raw.code.trim() : ""
  const detail = typeof raw.detail === "string" ? raw.detail : ""
  if (!kernel || !code) return null
  if (typeof raw.callerFixable !== "boolean") return null
  const path = typeof raw.path === "string" ? raw.path : undefined
  return { kernel, code, detail, path, callerFixable: raw.callerFixable }
}

export type CodevalancheLocalPrefixCacheCommittedResponse = {
  readonly result: "localPrefixCacheCommitted"
  readonly resource: "local-prefix-cache"
  readonly operationId: string
  readonly requestSha256: string
  readonly requestLeaseId: string
  readonly requestLeaseDigest: string
  readonly cacheRootIdentitySha256: string
  readonly cacheNamespaceSha256: string
  readonly slotId: 0
  readonly slotIdentityBeforeSha256: string | null
  readonly slotIdentityAfterSha256: string
  readonly save: {
    readonly filename: string
    readonly bytes: number
    readonly sha256: string
  }
  readonly index: {
    readonly filename: "index.json"
    readonly beforeSha256: string | null
    readonly afterSha256: string
    readonly entryCountAfter: number
    readonly totalBytesAfter: number
    readonly identityAfterSha256: string
  }
  readonly deletedTargets: ReadonlyArray<{
    readonly filename: string
    readonly identitySha256: string
  }>
  readonly transactionReceiptSha256: string
  readonly handlesRetainedThroughCommit: true
  readonly durable: true
  readonly committed: true
}

function isExactRecord(value: unknown, keys: ReadonlyArray<string>): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const actual = Object.keys(value as Record<string, unknown>).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value)
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isOptionalSha256(value: unknown): value is string | null {
  return value === null || isSha256(value)
}

/**
 * Fail-closed reader for the correlated response nested in `borrowCommitted`.
 *
 * The three `true` observations are necessary but not sufficient; the caller
 * must still correlate every digest/identity field with its admitted request.
 */
export function readCodevalancheLocalPrefixCacheCommittedResponse(
  value: unknown,
): CodevalancheLocalPrefixCacheCommittedResponse | null {
  const keys = [
    "result", "resource", "operationId", "requestSha256", "requestLeaseId",
    "requestLeaseDigest", "cacheRootIdentitySha256", "cacheNamespaceSha256",
    "slotId", "slotIdentityBeforeSha256", "slotIdentityAfterSha256", "save",
    "index", "deletedTargets", "transactionReceiptSha256",
    "handlesRetainedThroughCommit", "durable", "committed",
  ]
  if (!isExactRecord(value, keys)) return null
  const raw = value
  if (raw.result !== "localPrefixCacheCommitted" || raw.resource !== "local-prefix-cache") return null
  if (!isNonBlankString(raw.operationId) || raw.operationId.length > 160) return null
  if (!isSha256(raw.requestSha256) || !isNonBlankString(raw.requestLeaseId)) return null
  if (!isSha256(raw.requestLeaseDigest) || !isSha256(raw.cacheRootIdentitySha256)) return null
  if (!isSha256(raw.cacheNamespaceSha256) || raw.slotId !== 0) return null
  if (!isOptionalSha256(raw.slotIdentityBeforeSha256) || !isSha256(raw.slotIdentityAfterSha256)) return null
  if (raw.handlesRetainedThroughCommit !== true || raw.durable !== true || raw.committed !== true) return null
  if (!isSha256(raw.transactionReceiptSha256)) return null

  if (!isExactRecord(raw.save, ["filename", "bytes", "sha256"])) return null
  if (!isNonBlankString(raw.save.filename) || !isSafeNonNegativeInteger(raw.save.bytes)) return null
  if (!isSha256(raw.save.sha256)) return null

  if (!isExactRecord(raw.index, [
    "filename", "beforeSha256", "afterSha256", "entryCountAfter",
    "totalBytesAfter", "identityAfterSha256",
  ])) return null
  if (raw.index.filename !== "index.json" || !isOptionalSha256(raw.index.beforeSha256)) return null
  if (!isSha256(raw.index.afterSha256) || !isSha256(raw.index.identityAfterSha256)) return null
  if (!isSafeNonNegativeInteger(raw.index.entryCountAfter)) return null
  if (!isSafeNonNegativeInteger(raw.index.totalBytesAfter)) return null

  if (!Array.isArray(raw.deletedTargets)) return null
  for (const target of raw.deletedTargets) {
    if (!isExactRecord(target, ["filename", "identitySha256"])) return null
    if (!isNonBlankString(target.filename) || !isSha256(target.identitySha256)) return null
  }
  return raw as CodevalancheLocalPrefixCacheCommittedResponse
}

// ---------------------------------------------------------------------------
// Request shapes
// ---------------------------------------------------------------------------

type CodevalancheKernelDiffOptions = {
  readonly contextLines?: number
  readonly ignoreTrailingWhitespace?: boolean
  readonly ignoreWhitespaceRuns?: boolean
  readonly ignoreAsciiCase?: boolean
  readonly patience?: boolean
}

/** Rust `WireNeedle`, generated from its Serde type (lib/generated/contracts/host-api). */
type CodevalancheKernelNeedle = HostApiWireNeedle

/** How many occurrences a replacement is allowed to touch. */
type CodevalancheKernelOccurrence = "first" | "last" | "all" | "onlyOne" | `nth:${number}`

export type CodevalancheKernelRequest =
  | { readonly type: "usageProfileRead"; readonly input: Readonly<Record<string, unknown>> }
  | { readonly type: "aiUsageRead"; readonly input: Readonly<Record<string, unknown>> }
  | { readonly type: "desktopReleaseHistoryRead"; readonly input: Readonly<Record<string, unknown>> }
  | { readonly type: "modelsCatalog"; readonly input: Readonly<Record<string, unknown>> }
  | { readonly type: "desktopHealthRead"; readonly now: string; readonly agentJournal: string }
  | { readonly type: "desktopVisualFrameRead" }
  | { readonly type: "desktopArchiveConversations"; readonly input: Readonly<Record<string, unknown>> }
  | { readonly type: "desktopTerminalShellsRead"; readonly platform: string; readonly cwd: string; readonly environment: readonly (readonly [string, readonly number[]])[] }
  | { readonly type: "desktopDiagnosticPack"; readonly request: Readonly<Record<string, unknown>> }
  | { readonly type: "desktopBootTimeline"; readonly request: Readonly<Record<string, unknown>> }
  | { readonly type: "desktopDiskCleanup"; readonly request: Readonly<Record<string, unknown>> }
  | { readonly type: "desktopFeatureFlagsRead"; readonly flagsPath: string | null; readonly environmentOverride: string | null; readonly remotelyDisabled: boolean }
  | { readonly type: "desktopFeatureFlagsWrite"; readonly flagsPath: string | null; readonly environmentOverride: string | null; readonly remotelyDisabled: boolean; readonly body: string }
  | { readonly type: "desktopThirdPartyNoticesRead"; readonly cwd: string; readonly packagedResourcesPath?: string | null }
  | { readonly type: "studioAppUiStateRead"; readonly tenantRoot: string; readonly tenantIdUnits: readonly number[]; readonly userIdUnits: readonly number[]; readonly now: string; readonly rawResponse?: boolean }
  | { readonly type: "studioAppUiStateWrite"; readonly tenantRoot: string; readonly tenantIdUnits: readonly number[]; readonly userIdUnits: readonly number[]; readonly now: string; readonly body: string; readonly rawResponse?: boolean }
  | { readonly type: "textDiff"; readonly old: string; readonly new: string; readonly options?: CodevalancheKernelDiffOptions }
  | {
      readonly type: "textFormatPatch"
      readonly oldPath: string
      readonly newPath: string
      readonly old: string
      readonly new: string
      readonly options?: CodevalancheKernelDiffOptions
    }
  | {
      readonly type: "textApplyPatch"
      readonly target: string
      readonly diff: string
      readonly maxFuzzLines?: number
      readonly maxOffsetLines?: number
    }
  | HostApiTextSearchRequest
  | CodevalancheKernelOwnedRequest

  | {
      /**
       * Resolve which region of a document an agent's `oldString` addresses.
       *
       * Separate from `textReplace` because the patch engine's ladder is not the
       * replace kernel's: it recovers from a CRLF mismatch, it refuses a match
       * that begins inside a line's indentation, and it has no similarity rung.
       */
      readonly type: "textResolvePatchTarget"
      readonly subject: string
      readonly oldString: string
      readonly newString: string
      /** Rung one only, for the re-resolution that must be byte-exact. */
      readonly exactOnly?: boolean
    }
  | {
      /**
       * The same resolution against a file the HOST reads.
       *
       * `textResolvePatchTarget` carries the whole document, and a frame is
       * capped at `CODEVALANCHE_KERNEL_MAX_FRAME_BYTES`, so a document over that cap
       * could not be resolved on the Rust kernel at all. Naming the file keeps
       * the frame small whatever the document weighs.
       *
       * It reads a file, so it costs `workspace_read` and not `text_compute` —
       * see `codevalancheKernelRequiredCapability`.
       */
      readonly type: "textResolvePatchTargetInFile"
      readonly root: string
      readonly path: string
      /**
       * SHA-256 (lowercase hex) of the UTF-8 bytes of the document ON DISK,
       * before any of `priorSplices` is applied. The host refuses on any
       * difference: offsets resolved against a document the caller has never
       * seen still splice cleanly, into the wrong region.
       */
      readonly expectedSha256: string
      /**
       * Edits the caller has already applied in memory, in the order applied.
       *
       * Offsets are UTF-16 CODE UNITS into the document as it stood when each
       * was applied — the same unit `String.prototype.slice` indexes, and the
       * same unit the host answers `utf16Start`/`utf16End` in. The host reads
       * the file, checks `expectedSha256` against it, applies these, and runs
       * the ladder on the result, so a document that has been edited in memory
       * can still be resolved against without travelling in the frame.
       *
       * Omitted entirely when there are none: an old host ignores this field
       * in silence, and the reply's `appliedPriorSplices`/`subjectSha256` echo
       * is what turns that silence into a refusal rather than a wrong answer.
       */
      readonly priorSplices?: ReadonlyArray<{
        readonly utf16Start: number
        readonly utf16End: number
        readonly replacement: string
      }>
      readonly oldString: string
      readonly newString: string
      /** Rung one only, for the re-resolution that must be byte-exact. */
      readonly exactOnly?: boolean
    }
  | {
      readonly type: "textReplace"
      readonly subject: string
      readonly needle: CodevalancheKernelNeedle
      readonly replacement: string
      readonly occurrence: CodevalancheKernelOccurrence
      readonly previewOnly?: boolean
    }
  | { readonly type: "workspaceRead"; readonly root: string; readonly path: string }
  | { readonly type: "workspaceStat"; readonly root: string; readonly path: string }
  | {
      readonly type: "workspacePlan"
      readonly root: string
      readonly batch: unknown
      readonly policy?: unknown
    }
  | {
      readonly type: "workspaceEvaluatePolicy"
      readonly policy: unknown
      readonly paths: ReadonlyArray<string>
      readonly access: "read" | "write"
    }
  | {
      readonly type: "workspaceApply"
      readonly root: string
      readonly batch: unknown
      readonly nowMs: number
    }

  | { readonly type: "fsBorrowOffer"; readonly offer: unknown }

  | {
      readonly type: "fsLocalPrefixCacheCommit"
      readonly resource: "local-prefix-cache"
      readonly operationId: string
      readonly requestLeaseId: string
      readonly requestLeaseDigest: string
      readonly cacheRoot: string
      readonly cacheRootIdentitySha256: string
      readonly cacheNamespaceSha256: string
      readonly slotId: 0
      readonly affinitySha256: string
      readonly slotIdentityBeforeSha256: string | null
      readonly pendingFilename: string
      readonly finalFilename: string
      readonly publicationId: string
      readonly saveBytes: number
      readonly saveSha256: string
      readonly indexFilename: "index.json"
      readonly indexPendingFilename: "index.pending"
      readonly indexBeforeSha256: string | null
      readonly indexAfterSha256: string
      readonly indexDocumentBase64: string
      readonly entryCountAfter: number
      readonly totalBytesAfter: number
      readonly deleteTargets: ReadonlyArray<{
        readonly filename: string
        readonly identitySha256: string
        readonly sizeBytes: number
        readonly sha256: string
      }>
      readonly maxEntries: number
      readonly fileUpperBoundBytes: number
      readonly totalUpperBoundBytes: number
    }

  | { readonly type: "cliQualify"; readonly input: unknown }
  | {
      readonly type: "indexWalk"
      readonly root: string
      readonly ignore?: ReadonlyArray<string>
      readonly maxEntries?: number
      /**
       * Compute a content digest for every file. Defaults to true on the wire.
       *
       * Turn it off for a caller that wants the SHAPE of the tree. Hashing reads
       * every byte, so on a large corpus the digesting walk loses to the plain
       * TypeScript stat pass it is meant to replace.
       */
      readonly hashContent?: boolean
    }
  | { readonly type: "indexRefresh"; readonly root: string; readonly catalog: unknown }

  | {
      readonly type: "indexCandidates"
      readonly root: string
      readonly needle: CodevalancheKernelNeedle
      readonly include?: ReadonlyArray<string>
      readonly exclude?: ReadonlyArray<string>
      readonly wholeWord?: boolean
      readonly useWorkspaceIgnoreFiles?: boolean
    }
  | {
      readonly type: "indexConversationSearch"
      readonly messages: ReadonlyArray<{
        readonly id: string
        readonly conversationId: string
        readonly role: "user" | "assistant"
        readonly createdAt: string
        readonly title: string
        readonly body: string
      }>
      readonly query: string
      readonly offset: number
      readonly limit: number
    }
  | { readonly type: "indexSymbols"; readonly root: string; readonly path?: string }

/**
 * What `codevalanche_host_api::capability::required_capability` answers for
 * each request type, generated by asking that match
 * (scripts/contracts/generate-host-api-contracts.mjs --profile capabilities).
 *
 * Typed against this client's own request union: a request type the client
 * can send but the host does not declare fails to compile, so the local
 * refusal below can never disagree with the host's.
 */
const KERNEL_REQUIRED_CAPABILITY: Readonly<Record<CodevalancheKernelRequest["type"], CodevalancheKernelCapability>> =
  HOST_API_REQUIRED_CAPABILITY

/** The capability a request type requires, so a caller can refuse locally instead of paying a round trip. */
export function codevalancheKernelRequiredCapability(
  type: CodevalancheKernelRequest["type"],
): CodevalancheKernelCapability {
  // A type outside the union (only reachable by an unchecked cast) answers no
  // capability, which no session grants.
  return Object.hasOwn(KERNEL_REQUIRED_CAPABILITY, type) ? KERNEL_REQUIRED_CAPABILITY[type] : (undefined as never)
}

export type CodevalancheKernelSession = {
  readonly hello: CodevalancheKernelHello
  readonly grants: (capability: CodevalancheKernelCapability) => boolean
  readonly request: (
    request: CodevalancheKernelRequest,
    timeoutMs?: number,
    /** A pool can stop its caller's wait while retaining bulk wire accounting. */
    onBulkWaitTimeout?: (error: CodevalancheKernelProtocolError) => void,
  ) => Promise<Record<string, unknown>>
  readonly shutdown: (timeoutMs?: number) => Promise<number>
  readonly kill: () => void
  readonly exited: Promise<number | null>
}

const DEFAULT_TIMEOUT_MS = 15_000

/**
 * How long after `'exit'` this client waits for `'close'` before publishing the
 * terminal refusal anyway. See the comment at the `'exit'` listener.
 */
const HOST_CLOSE_GRACE_MS = 2_000

type PendingReply = {
  readonly resolve: (value: Record<string, unknown>) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout> | undefined
}

type PendingBulkRequest = {
  readonly requestId: number
  readonly totalBytes: number
  readonly sha256: string
  accepted: boolean
  nextSeq: number
  receivedBytes: number
  completed: boolean
  abandoned: boolean
}

/**
 * Spawns a kernel host, completes the handshake, and returns a session.
 *
 * The handshake is not optional and not lazy: if the host cannot conform, the
 * process is killed here rather than being kept around in the hope that a later
 * request works. A half-usable host is the state that produces the hardest
 * bugs, because it fails at whichever call happens to need the part that is
 * broken.
 */
export async function connectCodevalancheKernelHost(input: {
  readonly executablePath: string
  readonly clientName: string
  readonly capabilities: ReadonlyArray<CodevalancheKernelCapability>
  readonly args?: ReadonlyArray<string>
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly handshakeTimeoutMs?: number
  /** Reply ceiling only; request/control frames retain the protocol's 1 MiB bound. */
  readonly maxResponseFrameBytes?: number
  readonly responseFrameProfile?: CodevalancheKernelResponseFrameProfile
  readonly detached?: boolean
  /** Strictly test-only native publication boundary controls. */
  readonly testChildEnvironment?: Readonly<Record<string, string>>
}): Promise<CodevalancheKernelSession> {
  const maxResponseFrameBytes = resolveCodevalancheKernelResponseFrameBytes(input.maxResponseFrameBytes, input.responseFrameProfile)
  for (const capability of input.capabilities) {
    if (!CODEVALANCHE_KERNEL_CAPABILITIES.includes(capability)) {
      throw new CodevalancheKernelProtocolError(
        "unknown_capability",
        `refusing to request ${JSON.stringify(capability)}`,
      )
    }
  }

  const argv = [
    ...(input.args ?? []),
    ...input.capabilities.flatMap((capability) => ["--capability", capability]),
  ]
  if (input.testChildEnvironment && process.env.NODE_ENV !== "test") {
    throw new CodevalancheKernelProtocolError("test_child_environment_refused")
  }
  const testChildEnvironment = input.testChildEnvironment
    ? validateKernelTestChildEnvironment(input.testChildEnvironment)
    : {}
  const child: ChildProcessWithoutNullStreams = spawnCodevalancheBackgroundProcess(input.executablePath, argv, {
    detached: input.detached === true,
    stdio: ["pipe", "pipe", "pipe"],
    cwd: input.cwd,
    env: {
      ...buildCodevalancheDesktopNativeChildEnv(input.env ?? process.env),
      ...testChildEnvironment,
    } as NodeJS.ProcessEnv,
  })
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => resolve(code))
  })

  let nextId = 1
  const pending = new Map<number, PendingReply>()
  const bulkRequests = new Map<string, PendingBulkRequest>()
  const bulkTransferByRequestId = new Map<number, string>()
  let fatal: CodevalancheKernelProtocolError | null = null
  let helloResolve: ((hello: CodevalancheKernelHello) => void) | null = null
  let helloReject: ((error: Error) => void) | null = null

  const failEverything = (error: CodevalancheKernelProtocolError) => {
    fatal = error
    helloReject?.(error)
    helloReject = null
    helloResolve = null
    for (const [, reply] of pending) {
      if (reply.timer) clearTimeout(reply.timer)
      reply.reject(error)
    }
    pending.clear()
    bulkRequests.clear()
    bulkTransferByRequestId.clear()
  }

  // LOT 7B. The framing, the stderr sink and the terminal ordering are the
  // shared mechanisms (`codevalancheNativeStdioTransport.ts`). The bound, the
  // codes and the frame vocabulary are unchanged: `frame_too_large` is still
  // this client's own error, the default cap is still the protocol's 1 MiB, and the
  // distinction between a complete frame over the cap and an unfinished tail
  // over the cap — which this loop got right and five sibling clients did not
  // have at all — is now the framer's invariant rather than a comment here.
  const stderrSink = createCodevalancheNativeStdioStderrSink()
  const describe = (code: string, detail?: string): CodevalancheKernelProtocolError =>
    new CodevalancheKernelProtocolError(code, stderrSink.describeDetail(detail))

  const framer = createCodevalancheNativeStdioLineFramer({
    maxFrameBytes: maxResponseFrameBytes,
    onLine: (line) => {
      handleLine(line)
      // Every session-fatal path inside `handleLine` kills the child. Reading
      // on is how a frame BEHIND the bad one reached a caller whose host was
      // already gone; the old loop got this by `return`ing out of the data
      // handler, which the framer expresses as halting.
      if (fatal) framer.halt()
    },
    onOverflow: (overflow) => {
      framer.halt()
      failEverything(describe(
        "frame_too_large",
        `discarded ${overflow.discardedBytes} bytes, frame bound is ${overflow.maxFrameBytes} bytes`,
      ))
      child.kill()
    },
  })
  child.stdout.on("data", (chunk: Buffer) => framer.push(chunk))

  // The pipe is DRAINED, not merely opened. `stdio` has always been
  // `["pipe","pipe","pipe"]` and nothing ever read stderr, so a host that
  // printed past the OS pipe buffer blocked on write forever: the request in
  // flight then died to its own 15 s timeout, which blames the host for being
  // slow, and `'close'` never arrived at all — which is why this and the
  // terminal-ordering fix below had to land together.
  stderrSink.attach(child.stderr)

  // The write end is a socket, and a socket reports its failures by EMITTING
  // them. With no listener here, an EPIPE or EOF -- the normal way a host dying
  // mid-write of a large payload reaches this side -- was not returned to
  // anybody: Node threw it out of band, from inside whatever tick the pipe
  // failed on, while the request that caused it sat pending until its own
  // timeout and then blamed the host for being slow. Route it into the same
  // failure path every other exit takes, under the code the sibling clients in
  // this directory already use for exactly this seam.
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    failEverything(describe("host_write_failed", error.message))
  })
  child.on("error", (error) => {
    failEverything(describe("spawn_failed", error.message))
  })

  // `'exit'` says the PROCESS is gone. `'close'` says its stdio is drained, and
  // it always follows. Refusing at `'exit'` refused requests the host had
  // ANSWERED, because the answer was still in the pipe — and the answer was
  // then dropped with nothing recording it. The terminal point is `'close'`,
  // with the framer flushed first; the grace is the backstop for a stream that
  // never closes, so a pathological host cannot leave a caller pending forever.
  // (The hardware client next door already settles on `'close'` for exactly
  // this reason.)
  const terminal = createCodevalancheNativeStdioExitOrdering<null>({
    flushOutput: () => framer.end(),
    refusePending: (error) => {
      if (pending.size > 0 || helloReject) failEverything(error as CodevalancheKernelProtocolError)
    },
    publishExit: () => {},
    exitError: () => describe("host_exited"),
    onFlushFailure: () => {},
  })
  let closeGrace: ReturnType<typeof setTimeout> | undefined
  child.on("exit", () => {
    if (pending.size === 0 && !helloReject) return
    closeGrace = setTimeout(() => terminal.publish(null), HOST_CLOSE_GRACE_MS)
    closeGrace.unref?.()
  })
  child.on("close", () => {
    if (closeGrace) clearTimeout(closeGrace)
    terminal.publish(null)
  })

  function handleLine(line: string) {
    let parsed: unknown
    try {
      const raw = readStudioRawResponseLine(line)
      parsed = raw ?? JSON.parse(line)
      // A reserved raw result with a different prefix/shape must never pass the
      // generic envelope reader, which intentionally accepts other result tags.
      if (!raw && parsed && typeof parsed === "object"
        && (parsed as Record<string, unknown>).result === "studioAppUiStateRaw") {
        throw new CodevalancheKernelProtocolError("malformed_raw_response")
      }
    } catch (error) {
      failEverything(error instanceof CodevalancheKernelProtocolError ? error : new CodevalancheKernelProtocolError("malformed_frame"))
      child.kill()
      return
    }
    if (helloResolve) {
      const hello = readCodevalancheKernelHelloAck(parsed)
      if (!hello) {
        failEverything(new CodevalancheKernelProtocolError("handshake_refused"))
        child.kill()
        return
      }
      const resolve = helloResolve
      helloResolve = null
      helloReject = null
      resolve(hello)
      return
    }
    const bulkAck = readCodevalancheKernelBulkAck(parsed)
    if (bulkAck) {
      const transfer = bulkRequests.get(bulkAck.transfer)
      if (!transfer) {
        failEverything(new CodevalancheKernelProtocolError("unexpected_bulk_ack", bulkAck.transfer))
        child.kill()
        return
      }
      if (bulkAck.type === "bulk_refused") {
        const reply = pending.get(transfer.requestId)
        if (reply) {
          pending.delete(transfer.requestId)
          if (reply.timer) clearTimeout(reply.timer)
          reply.reject(new CodevalancheKernelProtocolError(`bulk_${bulkAck.code}`, bulkAck.detail))
        }
        bulkRequests.delete(bulkAck.transfer)
        bulkTransferByRequestId.delete(transfer.requestId)
        return
      }
      if (bulkAck.type === "bulk_accepted") {
        if (transfer.accepted || transfer.completed || bulkAck.chunkBytes !== CODEVALANCHE_KERNEL_BULK_CHUNK_BYTES) {
          failEverything(new CodevalancheKernelProtocolError("invalid_bulk_ack_order"))
          child.kill()
          return
        }
        transfer.accepted = true
        return
      }
      if (bulkAck.type === "bulk_progress") {
        if (!transfer.accepted || transfer.completed || bulkAck.seq !== transfer.nextSeq
          || bulkAck.receivedBytes !== Math.min((transfer.nextSeq + 1) * CODEVALANCHE_KERNEL_BULK_CHUNK_BYTES, transfer.totalBytes)
          || transfer.receivedBytes >= transfer.totalBytes) {
          failEverything(new CodevalancheKernelProtocolError("invalid_bulk_progress"))
          child.kill()
          return
        }
        transfer.nextSeq += 1
        transfer.receivedBytes = bulkAck.receivedBytes
        return
      }
      if (
        !transfer.accepted || transfer.completed ||
        bulkAck.totalBytes !== transfer.totalBytes ||
        bulkAck.sha256 !== transfer.sha256 ||
        transfer.receivedBytes !== transfer.totalBytes
      ) {
        failEverything(new CodevalancheKernelProtocolError("invalid_bulk_completion"))
        child.kill()
        return
      }
      transfer.completed = true
      return
    }
    const envelope = readCodevalancheKernelResponseEnvelope(parsed)
    if (!envelope) {
      failEverything(new CodevalancheKernelProtocolError("unreadable_response"))
      child.kill()
      return
    }
    const bulkTransfer = bulkTransferByRequestId.get(envelope.id)
    const bulkState = bulkTransfer ? bulkRequests.get(bulkTransfer) : undefined
    const reply = pending.get(envelope.id)
    if (!reply && !bulkState?.abandoned) {
      // An id nobody is waiting for means the host and this client disagree
      // about what is in flight. Continuing would mean matching later replies
      // to the wrong requests.
      failEverything(new CodevalancheKernelProtocolError("unexpected_reply"))
      child.kill()
      return
    }
    if (bulkTransfer) {
      if (!bulkState?.completed) {
        failEverything(new CodevalancheKernelProtocolError("response_before_bulk_completed"))
        child.kill()
        return
      }
      bulkRequests.delete(bulkTransfer)
      bulkTransferByRequestId.delete(envelope.id)
    }
    // A deadline ends the caller's wait, not the already-submitted native
    // operation. Drain its verified terminal reply without replaying it.
    if (!reply) return
    pending.delete(envelope.id)
    if (reply.timer) clearTimeout(reply.timer)
    if (envelope.ok) {
      reply.resolve(envelope.frame)
    } else {
      reply.reject(new CodevalancheKernelRequestError(envelope.error))
    }
  }

  const write = (frame: object) => {
    if (fatal) throw fatal
    const line = `${JSON.stringify(frame)}\n`
    const bytes = Buffer.byteLength(line, "utf8")
    if (bytes > CODEVALANCHE_KERNEL_MAX_FRAME_BYTES) {
      throw new CodevalancheKernelProtocolError(
        "frame_too_large",
        `outgoing frame is ${bytes} bytes`,
      )
    }
    child.stdin.write(line)
  }

  const hello = await new Promise<CodevalancheKernelHello>((resolve, reject) => {
    const timer = setTimeout(() => {
      failEverything(new CodevalancheKernelProtocolError("handshake_timeout"))
      child.kill()
    }, input.handshakeTimeoutMs ?? DEFAULT_TIMEOUT_MS)

    // Cleared on SUCCESS, which it was not before.
    //
    // The timer was cleared on child exit and on a write failure, and on no
    // other path — so a session that completed its handshake normally still
    // carried a live timer that, `handshakeTimeoutMs` later, called
    // `failEverything("handshake_timeout")` and killed the child. A healthy,
    // busy host died mid-work and every request in flight at that instant was
    // refused for a handshake that had succeeded long before.
    //
    // Measured before the fix: connect with `handshakeTimeoutMs: 2000`,
    // requests answered normally at 523 ms and 1540 ms, host exited at 2011 ms,
    // everything after refused. With the pool's 30-second default this capped
    // every host at thirty seconds regardless of load, which also made the
    // pool's own 60-second idle shutdown unreachable — it was measuring a
    // lifetime that something else always ended first.
    helloResolve = (value) => {
      clearTimeout(timer)
      resolve(value)
    }
    helloReject = (error) => {
      clearTimeout(timer)
      reject(error)
    }
    void exited.then(() => clearTimeout(timer))
    try {
      write({
        type: "hello",
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        apiVersion: CODEVALANCHE_KERNEL_API_VERSION,
        bulkProtocolVersion: CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION,
        client: input.clientName,
      })
    } catch (error) {
      clearTimeout(timer)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })

  const granted = new Set(hello.capabilities)

  const request = (
    payload: CodevalancheKernelRequest,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onBulkWaitTimeout?: (error: CodevalancheKernelProtocolError) => void,
  ): Promise<Record<string, unknown>> => {
    if (fatal) return Promise.reject(fatal)
    const needed = codevalancheKernelRequiredCapability(payload.type)
    if (!granted.has(needed)) {
      // Refused locally. The host would refuse too; not paying the round trip
      // keeps the failure attributable to the launcher's grant list rather than
      // looking like a host fault.
      return Promise.reject(
        new CodevalancheKernelRequestError({
          kernel: "host",
          code: "capability_not_granted",
          detail: `${payload.type} requires ${needed}, which this session was not granted`,
          callerFixable: false,
        }),
      )
    }
    // Generated contract (P1): checked after the grant and before an id exists, so a refused
    // payload never consumes one, and `Infinity` cannot reach JSON as `null` (= no cap). The
    // refusal is the one the host's Serde would send. Structure only; it authorizes nothing.
    const conformance = payload.type === "textSearch" ? readHostApiTextSearchRequest(payload) : readCodevalancheKernelOwnedRequest(payload.type, payload)
    if (conformance && !conformance.ok) {
      return Promise.reject(new CodevalancheKernelRequestError({
        kernel: "host",
        code: "malformed_payload",
        detail: `${payload.type}: ${conformance.error}`,
        callerFixable: true,
      }))
    }
    const id = nextId
    nextId += 1
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = timeoutMs === 0 ? undefined : setTimeout(() => {
        const transfer = bulkTransferByRequestId.get(id)
        const state = transfer ? bulkRequests.get(transfer) : undefined
        const error = new CodevalancheKernelProtocolError("request_timeout", payload.type)
        if (state && onBulkWaitTimeout) {
          // The pool continues counting this exact native request until its
          // terminal reply, just as it does for an aborted caller.
          onBulkWaitTimeout(error)
          return
        }
        pending.delete(id)
        // Bulk acknowledgements can still be in stdout after this deadline.
        // Retain only their small correlator until refusal or the terminal
        // response; deleting it would poison unrelated requests in this session.
        if (state) state.abandoned = true
        reject(error)
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        const envelope = { id, ...payload }
        const encoded = Buffer.from(JSON.stringify(envelope), "utf8")
        if (encoded.byteLength + 1 <= CODEVALANCHE_KERNEL_MAX_FRAME_BYTES) {
          write(envelope)
        } else {
          const transferId = `request-${id}`
          const frames = planCodevalancheKernelBulkTransfer(transferId, "kernel-request", encoded)
          const begin = frames[0]
          if (!begin || begin.type !== "bulk_begin") {
            throw new CodevalancheKernelProtocolError("bulk_plan_missing_begin")
          }
          bulkRequests.set(transferId, {
            requestId: id,
            totalBytes: begin.totalBytes,
            sha256: begin.sha256,
            accepted: false,
            nextSeq: 0,
            receivedBytes: 0,
            completed: false,
            abandoned: false,
          })
          bulkTransferByRequestId.set(id, transferId)
          for (const frame of frames) write(frame)
        }
      } catch (error) {
        pending.delete(id)
        const transfer = bulkTransferByRequestId.get(id)
        if (transfer) bulkRequests.delete(transfer)
        bulkTransferByRequestId.delete(id)
        if (timer) clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  const shutdown = async (timeoutMs = DEFAULT_TIMEOUT_MS): Promise<number> => {
    try {
      write({ id: nextId++, type: "shutdown" })
    } catch {
      // The host is already gone; fall through to waiting on the exit code.
    }
    const timer = setTimeout(() => child.kill(), timeoutMs)
    const code = await exited
    clearTimeout(timer)
    return code ?? -1
  }

  return {
    hello,
    grants: (capability) => granted.has(capability),
    request,
    shutdown,
    kill: () => child.kill(),
    exited,
  }
}

function validateKernelTestChildEnvironment(input: Readonly<Record<string, string>>) {
  const allowed = new Set([
    "NODE_ENV",
    "CODEVALANCHE_SHARE_LEASE_TEST_PAUSE_ROOT",
    "CODEVALANCHE_SHARE_LEASE_TEST_PAUSE_PHASE",
  ])
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(input)) {
    if (!allowed.has(name) || typeof value !== "string" || value.length === 0) {
      throw new CodevalancheKernelProtocolError("test_child_environment_invalid", name)
    }
    result[name] = value
  }
  if (result.NODE_ENV !== "test") {
    throw new CodevalancheKernelProtocolError("test_child_environment_invalid", "NODE_ENV")
  }
  return result
}
