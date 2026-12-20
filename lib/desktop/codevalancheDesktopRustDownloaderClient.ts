import { getEnvironment } from '../config/environment.ts'
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"
/**
 * The product's client for the Rust downloader satellite.
 *
 * WHY THIS EXISTS, and why the downloader is the first Rust vertical wired into
 * the product rather than the engine host: the engine host's only interlocutor
 * today is `fake-engine`, and `llama-server` has no binary, no downloader and no
 * catalog model on any machine here. Wiring a vertical whose backing engine is a
 * fake would move code, not reality. The downloader has a real origin, real
 * bytes and a real digest, and it is exercised end to end by
 * `tests/codevalanche-rust-downloader-integrity.test.mts` (13/13) against a
 * `node:http` server and `node:crypto` digests — three independent second
 * opinions on the same transfer.
 *
 * WHAT THE RUST PATH BUYS, concretely. The shipped TypeScript path USED TO
 * make integrity OPTIONAL AT RUNTIME:
 *
 *     const hash = model.gguf.sha256 ? crypto.createHash("sha256") : null
 *         -- codevalancheDesktopManagedLocalEngineModelStore.ts, historical
 *     if (!expectedSha256) return ""
 *         -- the artifact validator, same file, historical (final-only now)
 *
 * A catalog entry with no digest was therefore published on a SIZE CHECK
 * ALONE. The Rust request type has no digest-free shape at all: an empty
 * digest is `FatalCode::DigestMissing`, emitted before a socket is opened,
 * with the comment "There is no digest-free download." The property stops
 * being a habit and becomes a type. The TypeScript transfer has since been
 * made unconditional too (it hashes always and compares against the digest
 * the admission gate returned), so the two implementations now agree — Rust
 * still holds the stronger, BY-CONSTRUCTION form of the property.
 *
 * NO SILENT FALLBACK. If the flag selects Rust and the binary is absent, this
 * fails with a typed error. It does NOT quietly run the TypeScript path: a
 * fallback nobody sees is how "we shipped the safe path" becomes false without
 * anybody lying. The owner's standing rule about provider fallback is the same
 * rule.
 */

import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { existsSync } from "node:fs"
import path from "node:path"
import type { Readable, Writable } from "node:stream"

import { CODEVALANCHE_DESKTOP_RUST_DOWNLOADER_EXE_ENV } from "./codevalancheDesktopSidecarLaunchEnvironment.ts"
import { DOWNLOAD_PROTOCOL_VERSION } from "../generated/contracts/wire-constants/wire-constants.ts"
import { buildCodevalancheDesktopNativeChildEnv } from "./codevalancheDesktopNativeChildEnv.ts"
import {
  createCodevalancheNativeStdioLineFramer,
  createCodevalancheNativeStdioStderrSink,
} from "./codevalancheNativeStdioTransport.ts"

type CodevalancheRustDownloadRequestCommon = {
  readonly url: string
  readonly expectedSizeBytes: number
  readonly stagingDir: string
  readonly destinationPath: string
}

/** Exactly the two requests the Rust binary accepts. Neither has a digest-free shape. */
export type CodevalancheRustDownloadRequest = CodevalancheRustDownloadRequestCommon & (
  | {
      /** 64 lowercase hex. An empty string is a fatal on the Rust side, by design. */
      readonly expectedSha256: string
      readonly expectedSha512?: never
    }
  | {
      /** Padded base64 SHA-512 from electron-builder's update manifest. */
      readonly expectedSha512: string
      /** Optional origin entity validator used only when resuming an update. */
      readonly ifRange?: string
      readonly expectedSha256?: never
    }
)

export type CodevalancheRustSha512StagingRequest = Omit<
  CodevalancheRustDownloadRequestCommon,
  "url"
> & {
  readonly expectedSha512: string
}

/**
 * Directory-level eviction of `<userData>/updates`.
 *
 * The clear above addresses ONE job's two paths, so it can never reclaim the
 * version directory of a candidate the caller no longer holds — which is how
 * the reference profile came to hold 2.27 GB of dead installers for 15 superseded
 * versions (2026-09-10). The enumeration and the recursive removal are the Rust
 * authority's; this request only names the root and the one version to keep.
 */
export type CodevalancheRustUpdateStagingSweepRequest = {
  readonly stagingRoot: string
  /** Null or absent keeps NOTHING; an up-to-date check wants nothing staged. */
  readonly keepVersion?: string | null
}

/** The closed vocabulary of "looked at it and did not remove it". */
type CodevalancheRustStagingSweepSkipReason =
  | "not_a_version_name"
  | "reparse_point"
  | "not_a_directory"
  | "outside_staging_root"
  | "unreadable"
  | "remove_failed"
export type CodevalancheRustStagingSweepSkip = {
  readonly name: string
  readonly reason: CodevalancheRustStagingSweepSkipReason
}

type CodevalancheRustDownloadStaging = "absent" | "retained" | "quarantined" | "removed"
type CodevalancheRustSha512InspectionState = "absent" | "partial" | "published"

/**
 * Exactly one terminal outcome per run, mirroring `DownloaderMessage`:
 *  - published: the artifact is observable at `path`, and `sha256` was computed
 *    by re-reading those bytes FROM DISK after the last write.
 *  - refused: a non-fatal stop; the destination was not touched.
 *  - fatal: the request was rejected before anything happened.
 *  - crashed: no terminal frame arrived. Deliberately distinct from a refusal,
 *    because "the downloader refused" and "the downloader died" must not be
 *    reported to a user as the same sentence.
 */
export type CodevalancheRustDownloadOutcome =
  | { readonly kind: "published"; readonly path: string; readonly sha256: string; readonly bytes: number; readonly resumed: boolean }
  | { readonly kind: "refused"; readonly code: string; readonly detail: string; readonly staging: CodevalancheRustDownloadStaging }
  | { readonly kind: "fatal"; readonly code: string; readonly detail: string }
  | { readonly kind: "crashed"; readonly exitCode: number | null; readonly detail: string }

export type CodevalancheRustDownloaderOutcome = CodevalancheRustDownloadOutcome
  | { readonly kind: "inspected"; readonly state: CodevalancheRustSha512InspectionState; readonly bytes: number }
  | { readonly kind: "cleared"; readonly staging: CodevalancheRustDownloadStaging }
  | {
      readonly kind: "swept"
      readonly removedVersions: readonly string[]
      readonly reclaimedBytes: number
      readonly skippedEntries: readonly CodevalancheRustStagingSweepSkip[]
    }
export type CodevalancheRustTransferOutcome = CodevalancheRustDownloadOutcome
export type CodevalancheRustInspectOutcome = Exclude<
  CodevalancheRustDownloaderOutcome,
  { readonly kind: "published" } | { readonly kind: "cleared" } | { readonly kind: "swept" }
>
export type CodevalancheRustClearOutcome = Exclude<
  CodevalancheRustDownloaderOutcome,
  { readonly kind: "published" } | { readonly kind: "inspected" } | { readonly kind: "swept" }
>
export type CodevalancheRustSweepOutcome = Exclude<
  CodevalancheRustDownloaderOutcome,
  { readonly kind: "published" } | { readonly kind: "inspected" } | { readonly kind: "cleared" }
>

const CODEVALANCHE_RUST_DOWNLOAD_REFUSAL_CODES = new Set([
  "truncated_transfer",
  "digest_mismatch",
  "oversize_body",
  "size_declaration_mismatch",
  "range_not_satisfied",
  "content_range_invalid",
  "staging_artifact_invalid",
  "destination_occupied",
  "unsupported_encoding",
  "http_status_unexpected",
  "transport_failed",
  "publish_failed",
  "storage_failed",
])

const CODEVALANCHE_RUST_DOWNLOAD_FATAL_CODES = new Set([
  "protocol_version_unsupported",
  "request_malformed",
  "digest_missing",
  "digest_malformed",
  "expected_size_invalid",
  "scheme_unsupported",
  "frame_too_large",
  "handshake_required",
])

const CODEVALANCHE_RUST_STAGING_SWEEP_SKIP_REASONS = new Set<string>([
  "not_a_version_name",
  "reparse_point",
  "not_a_directory",
  "outside_staging_root",
  "unreadable",
  "remove_failed",
])

const CODEVALANCHE_RUST_DOWNLOAD_STAGING = new Set<CodevalancheRustDownloadStaging>([
  "absent",
  "retained",
  "quarantined",
  "removed",
])

/**
 * Reads the Rust wire's terminal frame into the product outcome vocabulary.
 *
 * This is deliberately exact: no string/number coercion, no unknown codes,
 * and no extra keys. A protocol drift is a crashed child, not a plausible
 * looking success assembled from malformed bytes.
 */
export function readCodevalancheRustDownloadOutcome(value: unknown): CodevalancheRustDownloaderOutcome | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const frame = value as Record<string, unknown>

  if (frame.type === "published") {
    if (!hasExactKeys(frame, ["type", "path", "sha256", "bytes", "resumed"]) ||
      typeof frame.path !== "string" || frame.path.length === 0 ||
      typeof frame.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(frame.sha256) ||
      !Number.isSafeInteger(frame.bytes) || Number(frame.bytes) <= 0 ||
      typeof frame.resumed !== "boolean") return null
    return {
      kind: "published",
      path: frame.path,
      sha256: frame.sha256,
      bytes: Number(frame.bytes),
      resumed: frame.resumed,
    }
  }

  if (frame.type === "refused") {
    if (!hasExactKeys(frame, ["type", "code", "detail", "staging"]) ||
      typeof frame.code !== "string" || !CODEVALANCHE_RUST_DOWNLOAD_REFUSAL_CODES.has(frame.code) ||
      typeof frame.detail !== "string" ||
      typeof frame.staging !== "string" ||
      !CODEVALANCHE_RUST_DOWNLOAD_STAGING.has(frame.staging as CodevalancheRustDownloadStaging)) return null
    return {
      kind: "refused",
      code: frame.code,
      detail: frame.detail,
      staging: frame.staging as CodevalancheRustDownloadStaging,
    }
  }

  if (frame.type === "fatal") {
    if (!hasExactKeys(frame, ["type", "code", "detail"]) ||
      typeof frame.code !== "string" || !CODEVALANCHE_RUST_DOWNLOAD_FATAL_CODES.has(frame.code) ||
      typeof frame.detail !== "string") return null
    return { kind: "fatal", code: frame.code, detail: frame.detail }
  }

  if (frame.type === "inspected") {
    if (!hasExactKeys(frame, ["type", "state", "bytes"]) ||
      typeof frame.state !== "string" ||
      !["absent", "partial", "published"].includes(frame.state) ||
      !Number.isSafeInteger(frame.bytes) || Number(frame.bytes) < 0) return null
    return {
      kind: "inspected",
      state: frame.state as CodevalancheRustSha512InspectionState,
      bytes: Number(frame.bytes),
    }
  }

  if (frame.type === "cleared") {
    if (!hasExactKeys(frame, ["type", "staging"]) ||
      typeof frame.staging !== "string" ||
      !CODEVALANCHE_RUST_DOWNLOAD_STAGING.has(frame.staging as CodevalancheRustDownloadStaging)) return null
    return { kind: "cleared", staging: frame.staging as CodevalancheRustDownloadStaging }
  }

  if (frame.type === "swept") {
    if (!hasExactKeys(frame, ["type", "removedVersions", "reclaimedBytes", "skippedEntries"]) ||
      !Array.isArray(frame.removedVersions) ||
      !frame.removedVersions.every((version) => typeof version === "string" && version.length > 0) ||
      !Number.isSafeInteger(frame.reclaimedBytes) || Number(frame.reclaimedBytes) < 0 ||
      !Array.isArray(frame.skippedEntries)) return null
    const skippedEntries: CodevalancheRustStagingSweepSkip[] = []
    for (const entry of frame.skippedEntries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null
      const skip = entry as Record<string, unknown>
      if (!hasExactKeys(skip, ["name", "reason"]) ||
        typeof skip.name !== "string" ||
        typeof skip.reason !== "string" ||
        !CODEVALANCHE_RUST_STAGING_SWEEP_SKIP_REASONS.has(skip.reason)) return null
      skippedEntries.push({ name: skip.name, reason: skip.reason as CodevalancheRustStagingSweepSkipReason })
    }
    return {
      kind: "swept",
      removedVersions: frame.removedVersions as string[],
      reclaimedBytes: Number(frame.reclaimedBytes),
      skippedEntries,
    }
  }

  return null
}

function hasExactKeys(frame: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(frame).sort()
  const wanted = [...expected].sort()
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index])
}

/**
 * The child this client talks NDJSON to, and the seam that injects a fake one.
 *
 * Named for the same reason `codevalancheDesktopRustPtyClient.ts` names its
 * `spawnHostProcess` override: the session cases that matter — a frame too large
 * to be one, a line that is not JSON, a host that breaks its own read end, an
 * answer in the same tick as the deadline — are things a CORRECT host never
 * does, so they cannot be reached by driving the real binary. The real binary
 * has its own suite over a real origin; this seam is for the other half.
 */
type CodevalancheRustDownloaderChild = {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: string, listener: (...args: unknown[]) => void): unknown
}

export type CodevalancheRustDownloaderSpawn = (
  executablePath: string,
  args: readonly string[],
  options: {
    stdio: ["pipe", "pipe", "pipe"]
    env: NodeJS.ProcessEnv
    windowsHide: true
  },
) => CodevalancheRustDownloaderChild

/**
 * One frame's ceiling. The downloader's frames are a progress tick and one
 * terminal outcome, so this is enormously generous; it exists because the read
 * loop had NO bound at all, which made the retained stdout a function of
 * whatever the child printed.
 */
export const CODEVALANCHE_RUST_DOWNLOADER_MAX_FRAME_BYTES = 1024 * 1024

export interface CodevalancheRustDownloadOptions {
  readonly onProgress?: (completed: number, total: number) => void
  /** Injected in tests. Production uses `child_process.spawn`. */
  readonly spawnImpl?: CodevalancheRustDownloaderSpawn
  /** Test seam for the per-frame bound. Production uses 1 MiB. */
  readonly maxFrameBytes?: number
  /** Aborting kills the child. The `.part` file is retained, so the next run resumes. */
  readonly signal?: AbortSignal
  /** Injected in tests; production resolves it through `resolveCodevalancheRustDownloaderExecutable`. */
  readonly executablePath?: string
  /**
   * Where the production caller is running FROM, forwarded verbatim to
   * `resolveCodevalancheRustDownloaderExecutable` when no `executablePath` is
   * injected. Without this, only the env override could ever resolve — a
   * packaged app would find no binary even with one sitting in its own
   * resources directory. Ignored when `executablePath` is provided.
   */
  readonly resolution?: { readonly repositoryRoot?: string; readonly resourcesPath?: string }
  readonly timeoutMs?: number
}

/** `codevalanche_download_protocol::DOWNLOAD_PROTOCOL_VERSION` (generated). */
export const CODEVALANCHE_RUST_DOWNLOADER_PROTOCOL_VERSION = DOWNLOAD_PROTOCOL_VERSION

/** The private partial path the Rust host derives from the expected digest. */
export function resolveCodevalancheRustDownloadStagingPath(request: CodevalancheRustDownloadRequest): string {
  const key = typeof request.expectedSha512 === "string"
    ? `sha512-${request.expectedSha512.replace(/=+$/u, "").replace(/\+/gu, "-").replace(/\//gu, "_")}`
    : request.expectedSha256
  return path.join(request.stagingDir, `${key}.part`)
}

/** The env override, and the only supported way to point at a binary elsewhere. */
const CODEVALANCHE_RUST_DOWNLOADER_EXE_ENV = CODEVALANCHE_DESKTOP_RUST_DOWNLOADER_EXE_ENV

class CodevalancheRustDownloaderUnavailableError extends Error {
  readonly code = "codevalanche_rust_downloader_unavailable"
  constructor(searched: readonly string[]) {
    super(
      "The Rust downloader was selected but its executable is not present. Searched:\n" +
        searched.map((candidate) => `  - ${candidate}`).join("\n") +
        `\nBuild it with \`cargo build --release\` in desktop/native/rust/downloader, or set ` +
        `${CODEVALANCHE_RUST_DOWNLOADER_EXE_ENV}. This is deliberately NOT a fallback to the TypeScript ` +
        "path: silently running a different implementation than the one selected is how a claim about " +
        "which code ran stops being true.",
    )
  }
}

/**
 * Resolution order, most explicit first. Every candidate is reported in the
 * failure, so "it did not find it" is never a mystery.
 */
export function resolveCodevalancheRustDownloaderExecutable(
  options: { readonly repositoryRoot?: string; readonly resourcesPath?: string; readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv } = {},
): string {
  const binaryName = codevalancheDesktopPlatform(options.platform).executableName("codevalanche-downloader")
  const candidates = [
    (options.env ?? getEnvironment())[CODEVALANCHE_RUST_DOWNLOADER_EXE_ENV],
    options.resourcesPath ? path.join(/*turbopackIgnore: true*/ options.resourcesPath, "native", binaryName) : null,
    options.repositoryRoot
      ? path.join(/*turbopackIgnore: true*/ options.repositoryRoot, "desktop", "native", "rust", "downloader", "target", "release", binaryName)
      : null,
  ].filter((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0)

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new CodevalancheRustDownloaderUnavailableError(candidates)
}

/**
 * Runs one download to its single terminal frame.
 *
 * Bounded on every axis: a deadline kills the child, an abort kills the child,
 * and a run that produces no terminal frame is reported as `crashed` rather than
 * resolving to something that reads like a refusal.
 */
export async function runCodevalancheRustDownload(
  request: CodevalancheRustDownloadRequest,
  options: CodevalancheRustDownloadOptions = {},
): Promise<CodevalancheRustTransferOutcome> {
  const digestFrame = typeof request.expectedSha512 === "string"
    ? { type: "download_sha512", expectedSha512: request.expectedSha512, ifRange: request.ifRange }
    : { type: "download", expectedSha256: request.expectedSha256 }
  return await runCodevalancheRustDownloaderSession({
    ...digestFrame,
    protocolVersion: CODEVALANCHE_RUST_DOWNLOADER_PROTOCOL_VERSION,
    url: request.url,
    expectedSizeBytes: request.expectedSizeBytes,
    stagingDir: request.stagingDir,
    destinationPath: request.destinationPath,
  }, options) as CodevalancheRustTransferOutcome
}

export async function inspectCodevalancheRustSha512Staging(
  request: CodevalancheRustSha512StagingRequest,
  options: CodevalancheRustDownloadOptions = {},
): Promise<CodevalancheRustInspectOutcome> {
  return await runCodevalancheRustDownloaderSession({
    type: "inspect_sha512",
    protocolVersion: CODEVALANCHE_RUST_DOWNLOADER_PROTOCOL_VERSION,
    expectedSha512: request.expectedSha512,
    expectedSizeBytes: request.expectedSizeBytes,
    stagingDir: request.stagingDir,
    destinationPath: request.destinationPath,
  }, options) as CodevalancheRustInspectOutcome
}

export async function clearCodevalancheRustSha512Staging(
  request: CodevalancheRustSha512StagingRequest,
  options: CodevalancheRustDownloadOptions = {},
): Promise<CodevalancheRustClearOutcome> {
  return await runCodevalancheRustDownloaderSession({
    type: "clear_sha512",
    protocolVersion: CODEVALANCHE_RUST_DOWNLOADER_PROTOCOL_VERSION,
    expectedSha512: request.expectedSha512,
    expectedSizeBytes: request.expectedSizeBytes,
    stagingDir: request.stagingDir,
    destinationPath: request.destinationPath,
  }, options) as CodevalancheRustClearOutcome
}

/**
 * Asks the Rust authority to evict every staged update version except
 * `keepVersion`. TypeScript names the root and the version to keep; the
 * enumeration, the containment proof, the reparse-point refusal and the
 * recursive removal all happen on the other side of this call.
 *
 * `keepVersion` is sent as the empty string when nothing is to be kept, because
 * "keep nothing" must be said rather than omitted: the Rust request has no
 * optional field to forget.
 */
export async function sweepCodevalancheRustUpdateStaging(
  request: CodevalancheRustUpdateStagingSweepRequest,
  options: CodevalancheRustDownloadOptions = {},
): Promise<CodevalancheRustSweepOutcome> {
  return await runCodevalancheRustDownloaderSession({
    type: "sweep_update_staging",
    protocolVersion: CODEVALANCHE_RUST_DOWNLOADER_PROTOCOL_VERSION,
    stagingRoot: request.stagingRoot,
    keepVersion: request.keepVersion ?? "",
  }, options) as CodevalancheRustSweepOutcome
}

async function runCodevalancheRustDownloaderSession(
  requestFrame: Readonly<Record<string, unknown>>,
  options: CodevalancheRustDownloadOptions,
): Promise<CodevalancheRustDownloaderOutcome> {
  const executablePath = options.executablePath ?? resolveCodevalancheRustDownloaderExecutable(options.resolution ?? {})

  const spawnChild = options.spawnImpl
    ?? ((exe, args, spawnOptions) => spawnCodevalancheBackgroundProcess(exe, args, spawnOptions) as unknown as CodevalancheRustDownloaderChild)

  return await new Promise<CodevalancheRustDownloaderOutcome>((resolve) => {
    const child = spawnChild(executablePath, [], {
      // stderr was `"ignore"`, so a transfer that failed for a reason the
      // downloader PRINTED reported only "the downloader exited without
      // emitting published, refused or fatal" — a sentence that named nothing.
      // The sink drains the pipe (an unread pipe stops the child once the OS
      // buffer fills), bounds it, and redacts before retaining.
      stdio: ["pipe", "pipe", "pipe"],
      env: buildCodevalancheDesktopNativeChildEnv(getEnvironment()) as NodeJS.ProcessEnv,
      windowsHide: true,
    })
    let terminal: CodevalancheRustDownloaderOutcome | null = null
    let settled = false
    /**
     * What the session could not read. Skipping these with a bare `continue`
     * made "no terminal frame" and "a terminal frame I could not read" the same
     * sentence, which is exactly the silent loss this lot forbids.
     */
    let unparseableLines = 0
    let refusedFrames = 0
    let discardedBytes = 0
    const stderrSink = createCodevalancheNativeStdioStderrSink()
    stderrSink.attach(child.stderr)

    const finish = (outcome: CodevalancheRustDownloaderOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      options.signal?.removeEventListener("abort", onAbort)
      resolve(outcome)
    }

    /** A crash is the only outcome this client authors, so it is the only one that gets attribution. */
    const crashed = (exitCode: number | null, reason: string): CodevalancheRustDownloaderOutcome => {
      const losses: string[] = []
      if (unparseableLines > 0) losses.push(`${unparseableLines} unparseable line${unparseableLines === 1 ? "" : "s"}`)
      if (refusedFrames > 0) losses.push(`${refusedFrames} frame${refusedFrames === 1 ? "" : "s"} the outcome reader refused`)
      if (discardedBytes > 0) losses.push(`discarded ${discardedBytes} bytes over the frame bound`)
      const detail = losses.length > 0 ? `${reason} (${losses.join("; ")})` : reason
      return { kind: "crashed", exitCode, detail: stderrSink.describe(detail) }
    }

    const onAbort = (): void => {
      // The `.part` file is retained by the downloader on an interrupted
      // transfer, so an aborted download is resumable rather than lost.
      child.kill("SIGKILL")
    }

    const deadline = setTimeout(
      () => {
        child.kill("SIGKILL")
        finish(crashed(null, `no terminal frame within ${options.timeoutMs ?? 0}ms`))
      },
      options.timeoutMs ?? 6 * 60 * 60_000,
    )

    options.signal?.addEventListener("abort", onAbort, { once: true })

    const framer = createCodevalancheNativeStdioLineFramer({
      maxFrameBytes: options.maxFrameBytes ?? CODEVALANCHE_RUST_DOWNLOADER_MAX_FRAME_BYTES,
      // A host that exits without its final newline HAS answered. Discarding
      // that residue reported "the downloader died" about a completed transfer.
      flushIncompleteOnEnd: true,
      onOverflow: (overflow) => { discardedBytes += overflow.discardedBytes },
      onLine: (line) => {
        let frame: Record<string, unknown>
        try {
          frame = JSON.parse(line) as Record<string, unknown>
        } catch {
          unparseableLines += 1
          return
        }
        if (frame.type === "progress") {
          options.onProgress?.(Number(frame.completed ?? 0), Number(frame.total ?? 0))
          return
        }
        const outcome = readCodevalancheRustDownloadOutcome(frame)
        if (!outcome) {
          refusedFrames += 1
          return
        }
        terminal = outcome
      },
    })
    child.stdout.on("data", (chunk: Buffer | string) => framer.push(chunk))

    child.on("error", (error) => finish(crashed(null, (error as Error).message)))
    // `close`, not `exit`: the terminal frame can still be in the pipe when the
    // process is already gone.
    child.on("close", (exitCode) => {
      framer.end()
      if (terminal) {
        finish(terminal)
        return
      }
      finish(crashed(
        typeof exitCode === "number" ? exitCode : null,
        "the downloader exited without emitting published, refused or fatal",
      ))
    })

    // The write end reports its failures by EMITTING them. With no listener a
    // host that exits before draining its stdin produced an out-of-band EPIPE
    // instead of this client's own outcome.
    child.stdin.on("error", (error: Error) => finish(crashed(null, error.message)))
    child.stdin.end(`${JSON.stringify(requestFrame)}\n`)
  })
}
