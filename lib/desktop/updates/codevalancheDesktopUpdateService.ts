import { lstat, mkdir, open, rm } from "node:fs/promises"
import { moveEntry, openExistingForWrite, writeFileAtomicDurable } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { createReadStream } from "node:fs"
import { Readable } from "node:stream"
import { stageCodevalancheInstallerFiles } from "../codevalancheDesktopInstallerFiles.ts"
import { codevalancheDesktopPlatform } from "../codevalancheDesktopPlatform.ts"
import { recordCodevalancheDesktopUpdateListenerFailure, recordCodevalancheDesktopUpdateServiceFailure,
  type CodevalancheDesktopUpdateServiceLog } from "../codevalancheDesktopUpdateErrorLog.ts"

import {
  clearCodevalancheRustSha512Staging,
  inspectCodevalancheRustSha512Staging,
  runCodevalancheRustDownload,
  sweepCodevalancheRustUpdateStaging,
  type CodevalancheRustDownloadOptions,
  type CodevalancheRustDownloadOutcome,
  type CodevalancheRustDownloaderOutcome,
  type CodevalancheRustDownloadRequest,
  type CodevalancheRustSha512StagingRequest,
  type CodevalancheRustStagingSweepSkip,
} from "../codevalancheDesktopRustDownloaderClient.ts"
import {
  withCodevalancheRustDownloadRelay,
  type CodevalancheRustDownloadRelayDependencies,
} from "../codevalancheDesktopRustDownloadRelay.ts"
import { CodevalancheDesktopUpdateFeedError } from "./codevalancheDesktopUpdateFeedSource.ts"
import {
  CODEVALANCHE_DESKTOP_UPDATE_READY_TO_INSTALL_STATUS,
  isCodevalancheDesktopUpdateReadyToInstall,
  type CodevalancheDesktopUpdateState,
} from "../codevalancheDesktopUpdateUiContract.ts"

export type CodevalancheDesktopUpdateServiceState = CodevalancheDesktopUpdateState

export type CodevalancheDesktopUpdateCandidate = {
  readonly version: string
  readonly channel: "dev" | "alpha" | "beta" | "latest" | "stable"
  readonly commit: string
  readonly artifactUrl: string
  readonly fileName: string
  readonly expectedTotalBytes?: number | null
  readonly sha512?: string | null
  readonly fromVersion?: string
  readonly rolloutStage?: "canary" | "staged" | "general"
  /** Null only for a dev-channel candidate followed by an unsigned dev client. */
  readonly signerPins: { readonly subjectSha256: string; readonly thumbprintSha256: string } | null
  /** Present (true) only when the running version is below the signed feed's minimumVersion. */
  readonly updateRequired?: true
  /**
   * Wave 6 item 4: present only when a verified feed switched install-on-close
   * off remotely (`remoteFeatures.installOnClose: "disabled"`); the
   * renderer then goes back to installing when idle after its countdown.
   */
  readonly restartPolicy?: "when-idle"
  /** Original signed document; only used by the explicitly enabled prototype. */
  readonly installerFilesFeed?: unknown
}

export type CodevalancheDesktopUpdateStagingPaths = {
  readonly stagingRoot: string
  readonly versionDir: string
  readonly partialPath: string
  readonly metadataPath: string
}
export type CodevalancheDesktopUpdateStagingSweepResult = {
  readonly removedVersions: readonly string[]
  readonly reclaimedBytes: number
  readonly skippedEntries: readonly CodevalancheRustStagingSweepSkip[]
}
export type CodevalancheDesktopUpdateReadyMetadataInput = {
  readonly paths: CodevalancheDesktopUpdateStagingPaths
  readonly installerPath: string
  readonly candidate: CodevalancheDesktopUpdateCandidate
  readonly outcome: Extract<CodevalancheRustDownloadOutcome, { kind: "published" }>
  readonly etag: string | null
  readonly lastModified: string | null
  readonly now: Date
}
export type CodevalancheDesktopUpdateServiceDependencies = {
  readonly stageInstallerFiles?: typeof stageCodevalancheInstallerFiles
  readonly log?: CodevalancheDesktopUpdateServiceLog
  readonly runRustDownload?: typeof runCodevalancheRustDownload
  readonly inspectRustStaging?: typeof inspectCodevalancheRustSha512Staging
  readonly clearRustStaging?: typeof clearCodevalancheRustSha512Staging
  readonly sweepRustStaging?: typeof sweepCodevalancheRustUpdateStaging
  readonly withRelay?: typeof withCodevalancheRustDownloadRelay
  readonly relay?: CodevalancheRustDownloadRelayDependencies
  readonly rust?: Omit<CodevalancheRustDownloadOptions, "signal" | "onProgress">
  readonly persistReadyMetadata?: (input: CodevalancheDesktopUpdateReadyMetadataInput) => Promise<void>
  readonly promoteReadyInstaller?: (input: {
    readonly paths: CodevalancheDesktopUpdateStagingPaths
    readonly candidate: CodevalancheDesktopUpdateCandidate
  }) => Promise<void>
  readonly now?: () => Date
}
export type CodevalancheDesktopUpdateServiceOptions = {
  readonly experimentalInstallerFiles?: { readonly enabled: boolean; readonly baseInstallerPath: string }
  readonly stagingRoot: string
  readonly currentVersion: string
  readonly checkForUpdate?: () => Promise<CodevalancheDesktopUpdateCandidate | null>
  readonly dependencies?: CodevalancheDesktopUpdateServiceDependencies
}
export type CodevalancheDesktopUpdateActionResult = { readonly ok: boolean; readonly error?: string }
export type CodevalancheDesktopUpdateService = {
  getState(): CodevalancheDesktopUpdateServiceState
  subscribe(listener: (state: CodevalancheDesktopUpdateServiceState) => void): () => void
  recover(): Promise<CodevalancheDesktopUpdateServiceState>
  check(): Promise<CodevalancheDesktopUpdateActionResult>
  download(): Promise<CodevalancheDesktopUpdateActionResult>
  pause(): CodevalancheDesktopUpdateActionResult
  cancel(): Promise<CodevalancheDesktopUpdateActionResult>
  clear(): Promise<CodevalancheDesktopUpdateActionResult>
  readLastStagingSweep(): CodevalancheDesktopUpdateStagingSweepResult | null
  settle(): Promise<void>
}

const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/u
const FILE_PATTERN = /^[0-9A-Za-z][0-9A-Za-z. _()+-]{0,127}$/u
const SHA512_PATTERN = /^[A-Za-z0-9+/]{86}==$/u
// Legacy feeds used abbreviated Git object IDs; accept only the Git hex shape,
// never an arbitrary label. New release writers still emit full 40-byte IDs.
const COMMIT_PATTERN = /^[a-f0-9]{7,64}$/u
const RELEASE_CHANNELS = new Set(["dev", "alpha", "beta", "latest", "stable"])
const METADATA_SCHEMA = "codevalanche-desktop-update-download-v1"
const PUBLISHER_PIN_PATTERN = /^[a-f0-9]{64}$/u

export function resolveCodevalancheDesktopUpdateStagingRoot(userDataPath: string): string {
  return path.join(userDataPath, "updates")
}
export function resolveCodevalancheDesktopUpdateStagingPaths(stagingRoot: string, version: string): CodevalancheDesktopUpdateStagingPaths {
  if (!VERSION_PATTERN.test(version)) throw new Error("update_version_invalid")
  const versionDir = path.join(stagingRoot, version)
  return { stagingRoot, versionDir, partialPath: path.join(versionDir, "installer.part"), metadataPath: path.join(versionDir, "download.json") }
}
export function resolveCodevalancheDesktopUpdateFinalInstallerPath(
  paths: CodevalancheDesktopUpdateStagingPaths,
  fileName: string,
): string {
  if (!FILE_PATTERN.test(fileName) || !fileName.endsWith(".exe")) throw new Error("update_file_name_invalid")
  const installerPath = path.join(paths.versionDir, fileName)
  if (path.dirname(path.resolve(installerPath)) !== path.resolve(paths.versionDir)) {
    throw new Error("update_file_name_invalid")
  }
  return installerPath
}

async function clearDuplicatePartialAfterVerifiedFinal(input: {
  readonly options: CodevalancheDesktopUpdateServiceOptions
  readonly candidate: CodevalancheDesktopUpdateCandidate
  readonly paths: CodevalancheDesktopUpdateStagingPaths
  readonly deps: CodevalancheDesktopUpdateServiceDependencies
  readonly rustOptions: (extra?: Pick<CodevalancheRustDownloadOptions, "signal" | "onProgress">) => CodevalancheRustDownloadOptions
}): Promise<boolean> {
  const inspect = input.deps.inspectRustStaging ?? inspectCodevalancheRustSha512Staging
  const finalOutcome = await inspect(
    rustStagingRequest(input.options.stagingRoot, input.candidate, "final"),
    input.rustOptions(),
  )
  if (finalOutcome.kind !== "inspected" || finalOutcome.state !== "published") return false
  const clear = input.deps.clearRustStaging ?? clearCodevalancheRustSha512Staging
  const cleared = await clear(
    rustStagingRequest(input.options.stagingRoot, input.candidate, "partial"),
    input.rustOptions(),
  )
  if (cleared.kind !== "cleared") return false
  try {
    await assertCanonicalReadyInstaller(input.paths, input.candidate)
    return true
  } catch (cause) {
    recordCodevalancheDesktopUpdateServiceFailure(cause, "update_installer_promotion_failed", "reconciliation", input.deps.log)
    return false
  }
}
function validateCandidate(candidate: CodevalancheDesktopUpdateCandidate): string | null {
  if (!VERSION_PATTERN.test(candidate.version)) return "update_version_invalid"
  if (!RELEASE_CHANNELS.has(candidate.channel)) return "update_channel_invalid"
  if (!COMMIT_PATTERN.test(candidate.commit)) return "update_commit_invalid"
  if (!FILE_PATTERN.test(candidate.fileName) || !candidate.fileName.endsWith(".exe")) return "update_file_name_invalid"
  try { if (new URL(candidate.artifactUrl).protocol !== "https:") return "update_artifact_url_invalid" }
  catch { return "update_artifact_url_invalid" }
  if (!Number.isSafeInteger(candidate.expectedTotalBytes) || Number(candidate.expectedTotalBytes) <= 0) return "update_expected_total_invalid"
  if (typeof candidate.sha512 !== "string" || !SHA512_PATTERN.test(candidate.sha512)) return "update_integrity_contract_missing"
  if (candidate.signerPins === null) {
    // Only the dev and stable channels may carry an unpinned candidate; see the feed source.
    if (candidate.channel !== "dev" && candidate.channel !== "stable") return "update_signer_pins_invalid"
    return null
  }
  if (
    !candidate.signerPins
    || !PUBLISHER_PIN_PATTERN.test(candidate.signerPins.subjectSha256)
    || !PUBLISHER_PIN_PATTERN.test(candidate.signerPins.thumbprintSha256)
  ) return "update_signer_pins_invalid"
  return null
}
/** Same signed installer contract: what the staged file was verified against. */
function isSameSignedInstaller(previous: CodevalancheDesktopUpdateCandidate, next: CodevalancheDesktopUpdateCandidate): boolean {
  return previous.version === next.version
    && previous.sha512 === next.sha512
    && previous.expectedTotalBytes === next.expectedTotalBytes
    && previous.fileName === next.fileName
}

function rustStagingRequest(
  root: string,
  candidate: CodevalancheDesktopUpdateCandidate,
  destination: "partial" | "final" = "partial",
): CodevalancheRustSha512StagingRequest {
  const paths = resolveCodevalancheDesktopUpdateStagingPaths(root, candidate.version)
  return {
    expectedSha512: candidate.sha512!,
    expectedSizeBytes: candidate.expectedTotalBytes!,
    stagingDir: paths.versionDir,
    destinationPath: destination === "partial"
      ? paths.partialPath
      : resolveCodevalancheDesktopUpdateFinalInstallerPath(paths, candidate.fileName),
  }
}
async function isMissing(pathname: string): Promise<boolean> {
  try { await lstat(pathname); return false }
  catch (error) { return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT") }
}
async function assertRegularSingleLink(pathname: string): Promise<void> {
  const stats = await lstat(pathname)
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) throw new Error("update_staged_installer_untrusted")
}
export async function promoteCodevalancheDesktopReadyInstaller(input: {
  readonly paths: CodevalancheDesktopUpdateStagingPaths
  readonly candidate: CodevalancheDesktopUpdateCandidate
}): Promise<void> {
  const installerPath = resolveCodevalancheDesktopUpdateFinalInstallerPath(input.paths, input.candidate.fileName)
  await mkdir(input.paths.versionDir, { recursive: true })
  await assertRegularSingleLink(input.paths.partialPath)
  if (!(await isMissing(installerPath))) throw new Error("update_installer_promotion_collision")
  const partialHandle = await openExistingForWrite(input.paths.partialPath, "r+")
  try {
    const stats = await partialHandle.stat()
    if (!stats.isFile() || stats.nlink !== 1) throw new Error("update_staged_installer_untrusted")
    await partialHandle.sync()
  } finally { await partialHandle.close() }
  await moveEntry(input.paths.partialPath, installerPath)
  await assertRegularSingleLink(installerPath)
  const finalHandle = await openExistingForWrite(installerPath, "r+")
  try { await finalHandle.sync() }
  finally { await finalHandle.close() }
}
async function assertCanonicalReadyInstaller(
  paths: CodevalancheDesktopUpdateStagingPaths,
  candidate: CodevalancheDesktopUpdateCandidate,
): Promise<string> {
  const installerPath = resolveCodevalancheDesktopUpdateFinalInstallerPath(paths, candidate.fileName)
  await assertRegularSingleLink(installerPath)
  if (!(await isMissing(paths.partialPath))) throw new Error("update_installer_partial_still_published")
  return installerPath
}
async function writeReadyMetadata(input: CodevalancheDesktopUpdateReadyMetadataInput): Promise<void> {
  await mkdir(input.paths.versionDir, { recursive: true })
  const expectedInstallerPath = resolveCodevalancheDesktopUpdateFinalInstallerPath(input.paths, input.candidate.fileName)
  if (input.installerPath !== expectedInstallerPath) throw new Error("update_installer_path_mismatch")
  const record = {
    schema: METADATA_SCHEMA, version: input.candidate.version, artifactUrl: input.candidate.artifactUrl,
    channel: input.candidate.channel, commit: input.candidate.commit,
    fileName: input.candidate.fileName, expectedTotalBytes: input.candidate.expectedTotalBytes,
    bytesDownloaded: input.outcome.bytes, etag: input.etag, lastModified: input.lastModified,
    sha512: input.candidate.sha512, ...(input.candidate.fromVersion ? { fromVersion: input.candidate.fromVersion } : {}),
    ...(input.candidate.rolloutStage ? { rolloutStage: input.candidate.rolloutStage } : {}),
    // Omitted, not null, when absent: the shell reads a missing key as "no
    // pins" and a null value as a malformed record.
    ...(input.candidate.signerPins ? { signerPins: input.candidate.signerPins } : {}),
    phase: "ready_to_install", resumed: input.outcome.resumed, restartCount: 0,
    updatedAt: input.now.toISOString(), failure: null,
  }
  await writeFileAtomicDurable(input.paths.metadataPath, `${JSON.stringify(record, null, 2)}\n`)
}
// Shared with the native resolver: a halt outlives the sidecar and its candidate.
const PUBLISHER_HALT_NAME = "update-publisher-halt.json"
async function syncPublisherHaltDirectory(stagingRoot: string): Promise<void> {
  if (!codevalancheDesktopPlatform().filesystem.syncDirectories) return
  const directory = await open(stagingRoot, "r")
  try { await directory.sync() } finally { await directory.close() }
}
async function persistPublisherHalt(stagingRoot: string): Promise<void> {
  await mkdir(stagingRoot, { recursive: true })
  const target = path.join(stagingRoot, PUBLISHER_HALT_NAME)
  await writeFileAtomicDurable(target, `${JSON.stringify({ reason: "update_halted_by_publisher" })}\n`)
  await syncPublisherHaltDirectory(stagingRoot)
}

function mapRustFailure(outcome: CodevalancheRustDownloaderOutcome): { status: "failed" | "recovery-required"; code: string } {
  if (outcome.kind === "refused") {
    if (outcome.code === "digest_mismatch") return { status: "recovery-required", code: "update_checksum_mismatch" }
    if (outcome.code === "staging_artifact_invalid") return { status: "recovery-required", code: "update_staging_artifact_corrupt" }
    if (outcome.code === "content_range_invalid") return { status: "failed", code: "update_content_range_invalid" }
    if (outcome.code === "range_not_satisfied") return { status: "failed", code: "update_range_not_satisfiable" }
    if (["size_declaration_mismatch", "oversize_body"].includes(outcome.code)) return { status: "failed", code: "update_total_mismatch" }
  }
  if (outcome.kind === "fatal" && ["digest_missing", "digest_malformed"].includes(outcome.code)) return { status: "recovery-required", code: "update_integrity_contract_missing" }
  return { status: "failed", code: "update_transport_failed" }
}

export function createCodevalancheDesktopUpdateService(options: CodevalancheDesktopUpdateServiceOptions): CodevalancheDesktopUpdateService {
  const deps = options.dependencies ?? {}
  const listeners = new Set<(state: CodevalancheDesktopUpdateServiceState) => void>()
  let candidate: CodevalancheDesktopUpdateCandidate | null = null
  let controller: AbortController | null = null
  let stopKind: "pause" | "cancel" | null = null
  let activeTransfer: Promise<CodevalancheDesktopUpdateActionResult> | null = null
  let controlBusy = false
  let lastStagingSweep: CodevalancheDesktopUpdateStagingSweepResult | null = null
  /**
   * Staging is a queue of ONE. Every version directory other than the candidate
   * currently offered is either already installed or already superseded, and the
   * the reference profile held 2.27 GB of exactly those (2026-09-10).
   *
   * This function asks; it does not delete. R3 took recursive deletion over
   * staging away from TypeScript and gave it to the Rust downloader authority,
   * and the ENUMERATION belongs on the same side of that line as the removal —
   * TypeScript listing the directory and choosing what Rust then deletes would
   * be the same authority wearing a different hat. So the version shape, the
   * containment proof, the reparse-point refusal and the recursive delete are
   * all `sweep_update_staging` in `codevalanche-downloader`.
   *
   * Eviction is housekeeping: a refusal is recorded, never surfaced as an
   * update failure, because reclaiming bytes is not the action the user asked
   * for.
   */
  const evictStagedVersionsExcept = async (keepVersion: string | null): Promise<void> => {
    const sweep = deps.sweepRustStaging ?? sweepCodevalancheRustUpdateStaging
    const outcome = await sweep({ stagingRoot: options.stagingRoot, keepVersion }, rustOptions())
      .catch((cause) => {
        recordCodevalancheDesktopUpdateServiceFailure(cause, "update_failed", "staging-sweep", deps.log, "warn")
        return null
      })
    if (outcome?.kind === "swept") {
      lastStagingSweep = {
        removedVersions: outcome.removedVersions,
        reclaimedBytes: outcome.reclaimedBytes,
        skippedEntries: outcome.skippedEntries,
      }
    }
  }
  let state: CodevalancheDesktopUpdateServiceState = {
    status: "idle", currentVersion: options.currentVersion, latestVersion: "", bytesDownloaded: 0,
    totalBytes: null, resumed: false, failureCode: "", enabled: Boolean(options.checkForUpdate),
    fromVersion: "", rolloutStage: "general",
  }
  const publish = (patch: Partial<CodevalancheDesktopUpdateServiceState>) => {
    state = { ...state, ...patch }
    for (const listener of listeners) {
      try { listener(state) }
      catch (cause) {
        // One failed observer must not prevent the other surfaces seeing the committed state.
        recordCodevalancheDesktopUpdateListenerFailure(cause, deps.log)
      }
    }
    return state
  }
  /** Drops what only the previous candidate said (absent, not undefined, on the wire). */
  const clearOfferFlags = () => {
    const { updateRequired: _required, restartPolicy: _policy, ...rest } = state
    state = rest
  }
  const rustOptions = (extra: Pick<CodevalancheRustDownloadOptions, "signal" | "onProgress"> = {}): CodevalancheRustDownloadOptions => ({
    ...deps.rust,
    resolution: deps.rust?.resolution ?? { repositoryRoot: process.cwd(), resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath },
    ...extra,
  })
  const clearCandidate = async (): Promise<CodevalancheDesktopUpdateActionResult> => {
    if (!candidate) return { ok: false, error: "no_update_candidate" }
    const request = candidate
    const clear = deps.clearRustStaging ?? clearCodevalancheRustSha512Staging
    const finalOutcome = await clear(rustStagingRequest(options.stagingRoot, request, "final"), rustOptions())
    const partialOutcome = await clear(rustStagingRequest(options.stagingRoot, request, "partial"), rustOptions())
    if (finalOutcome.kind !== "cleared" || partialOutcome.kind !== "cleared") {
      return { ok: false, error: "update_clear_failed" }
    }
    const paths = resolveCodevalancheDesktopUpdateStagingPaths(options.stagingRoot, request.version)
    try {
      await rm(paths.metadataPath, { force: true })
      await rm(`${paths.metadataPath}.tmp`, { force: true })
    } catch (cause) {
      recordCodevalancheDesktopUpdateServiceFailure(cause, "update_clear_failed", "clear", deps.log)
      publish({ status: "recovery-required", failureCode: "update_clear_failed" })
      return { ok: false, error: "update_clear_failed" }
    }
    publish({ status: "available", bytesDownloaded: 0, totalBytes: request.expectedTotalBytes ?? null, resumed: false, failureCode: "" })
    return { ok: true }
  }
  const transfer = async (request: CodevalancheDesktopUpdateCandidate): Promise<CodevalancheDesktopUpdateActionResult> => {
    const paths = resolveCodevalancheDesktopUpdateStagingPaths(options.stagingRoot, request.version)
    const runRust = deps.runRustDownload ?? runCodevalancheRustDownload
    const relay = deps.withRelay ?? withCodevalancheRustDownloadRelay
    controller = new AbortController(); stopKind = null
    let etag: string | null = null; let lastModified: string | null = null
    const rustRequest: CodevalancheRustDownloadRequest = {
      url: request.artifactUrl, expectedSha512: request.sha512!, expectedSizeBytes: request.expectedTotalBytes!,
      stagingDir: paths.versionDir, destinationPath: paths.partialPath,
    }
    let outcome: CodevalancheRustDownloadOutcome
    try {
      let reconstructed: CodevalancheRustDownloadOutcome | null = null
      if (options.experimentalInstallerFiles?.enabled === true && request.installerFilesFeed) {
        let locallyPublished: CodevalancheRustDownloadOutcome | null = null
        const staged = await (deps.stageInstallerFiles ?? stageCodevalancheInstallerFiles)({
          ...options.experimentalInstallerFiles, candidate: request, signedFeed: request.installerFilesFeed,
          versionDir: paths.versionDir, partialPath: paths.partialPath, signal: controller.signal,
          downloadFile: async (file) => {
            const result = await relay(file.url, (url) => {
              controller!.signal.throwIfAborted()
              return runRust({ ...file, url }, rustOptions({ signal: controller!.signal }))
            }, deps.relay)
            if (result.kind !== "published") throw new Error("installer_files_transfer_failed")
          },
          publishInstaller: async (assembledPath) => {
            locallyPublished = await relay(request.artifactUrl,
              (url) => {
                controller!.signal.throwIfAborted()
                return runRust({ ...rustRequest, url }, rustOptions({ signal: controller!.signal }))
              }, {
                // Local reconstructed bytes go through the ordinary native
                // SHA-512 transfer. A 200 response restarts any partial range.
                fetchImpl: async () => new Response(
                  Readable.toWeb(createReadStream(/*turbopackIgnore: true*/ assembledPath)) as ReadableStream<Uint8Array>,
                  { status: 200, headers: { "content-length": String(request.expectedTotalBytes) } },
                ),
              })
            if (locallyPublished.kind !== "published") throw new Error("installer_files_publication_failed")
          },
        }).catch(() => false)
        if (staged) {
          try {
            const inspected = await (deps.inspectRustStaging ?? inspectCodevalancheRustSha512Staging)(
              rustRequest, rustOptions({ signal: controller.signal }),
            )
            if (inspected.kind === "inspected" && inspected.state === "published") {
              reconstructed = locallyPublished
            }
          } catch { /* Use the ordinary full-installer transfer after any refusal. */ }
          if (!reconstructed) {
            await (deps.clearRustStaging ?? clearCodevalancheRustSha512Staging)(rustRequest, rustOptions())
          }
        }
      }
      controller.signal.throwIfAborted()
      outcome = reconstructed ?? await relay(request.artifactUrl, (relayUrl) => {
        controller!.signal.throwIfAborted()
        return runRust({ ...rustRequest, url: relayUrl }, rustOptions({
        signal: controller!.signal,
        onProgress: (completed, total) => publish({ status: completed === total ? "verifying" : "downloading", bytesDownloaded: completed, totalBytes: total, resumed: completed > 0 && state.bytesDownloaded > 0 }),
      }))
      }, { ...deps.relay, onUpstreamResponse: (identity) => {
        etag = identity.etag; lastModified = identity.lastModified; deps.relay?.onUpstreamResponse?.(identity)
      } })
    } catch (cause) {
      controller = null
      if (stopKind === "pause") { stopKind = null; publish({ status: "paused" }); return { ok: true } }
      if (stopKind === "cancel") { stopKind = null; return clearCandidate() }
      recordCodevalancheDesktopUpdateServiceFailure(cause, "update_transport_failed", "transfer", deps.log)
      publish({ status: "failed", failureCode: "update_transport_failed" })
      return { ok: false, error: "update_transport_failed" }
    }
    controller = null
    if (stopKind) {
      const stopped = stopKind; stopKind = null
      if (stopped === "cancel") return clearCandidate()
      publish({ status: "paused" }); return { ok: true }
    }
    if (outcome.kind === "published") {
      const promote = deps.promoteReadyInstaller ?? promoteCodevalancheDesktopReadyInstaller
      try {
        await promote({ paths, candidate: request })
      } catch (cause) {
        const reconciled = await clearDuplicatePartialAfterVerifiedFinal({
          options,
          candidate: request,
          paths,
          deps,
          rustOptions,
        }).catch((reconciliationCause) => {
          recordCodevalancheDesktopUpdateServiceFailure(reconciliationCause, "update_installer_promotion_failed", "reconciliation", deps.log)
          return false
        })
        if (!reconciled) {
          recordCodevalancheDesktopUpdateServiceFailure(cause, "update_installer_promotion_failed", "transfer", deps.log)
          publish({ status: "recovery-required", failureCode: "update_installer_promotion_failed" })
          return { ok: false, error: "update_installer_promotion_failed" }
        }
      }
      let installerPath: string
      try { installerPath = await assertCanonicalReadyInstaller(paths, request) }
      catch (cause) {
        recordCodevalancheDesktopUpdateServiceFailure(cause, "update_installer_promotion_failed", "transfer", deps.log)
        publish({ status: "recovery-required", failureCode: "update_installer_promotion_failed" })
        return { ok: false, error: "update_installer_promotion_failed" }
      }
      const persistReadyMetadata = deps.persistReadyMetadata ?? writeReadyMetadata
      try {
        await persistReadyMetadata({ paths, installerPath, candidate: request, outcome, etag, lastModified, now: (deps.now ?? (() => new Date()))() })
      } catch (cause) {
        recordCodevalancheDesktopUpdateServiceFailure(cause, "update_metadata_persist_failed", "transfer", deps.log)
        publish({ status: "recovery-required", failureCode: "update_metadata_persist_failed" })
        return { ok: false, error: "update_metadata_persist_failed" }
      }
      // W3-F1: the same word the audit record beside the installer already
      // carries (`phase: "ready_to_install"`, written immediately above).
      publish({ status: CODEVALANCHE_DESKTOP_UPDATE_READY_TO_INSTALL_STATUS, bytesDownloaded: outcome.bytes, totalBytes: request.expectedTotalBytes!, resumed: outcome.resumed, failureCode: "" })
      // The installer that is now ready is the only one worth bytes.
      await evictStagedVersionsExcept(request.version)
      return { ok: true }
    }
    const failure = mapRustFailure(outcome); publish({ status: failure.status, failureCode: failure.code })
    return { ok: false, error: failure.code }
  }
  const recoverCandidate = async (): Promise<CodevalancheDesktopUpdateServiceState> => {
      if (!candidate) return state
      const inspect = deps.inspectRustStaging ?? inspectCodevalancheRustSha512Staging
      let outcome = await inspect(rustStagingRequest(options.stagingRoot, candidate, "final"), rustOptions())
      let needsPromotion = false
      if (outcome.kind === "inspected" && outcome.state === "absent") {
        outcome = await inspect(rustStagingRequest(options.stagingRoot, candidate, "partial"), rustOptions())
        needsPromotion = outcome.kind === "inspected" && outcome.state === "published"
      }
      if (outcome.kind === "inspected") {
        if (outcome.state === "published") {
          const paths = resolveCodevalancheDesktopUpdateStagingPaths(options.stagingRoot, candidate.version)
          if (needsPromotion) {
            const promote = deps.promoteReadyInstaller ?? promoteCodevalancheDesktopReadyInstaller
            try { await promote({ paths, candidate }) }
            catch (cause) {
              recordCodevalancheDesktopUpdateServiceFailure(cause, "update_installer_promotion_failed", "recovery", deps.log)
              publish({ status: "recovery-required", failureCode: "update_installer_promotion_failed" })
              return state
            }
          }
          if (!needsPromotion) {
            const canonical = await clearDuplicatePartialAfterVerifiedFinal({
              options,
              candidate,
              paths,
              deps,
              rustOptions,
            }).catch((cause) => {
              recordCodevalancheDesktopUpdateServiceFailure(cause, "update_installer_promotion_failed", "reconciliation", deps.log)
              return false
            })
            if (!canonical) {
              publish({ status: "recovery-required", failureCode: "update_installer_promotion_failed" })
              return state
            }
          }
          let installerPath: string
          try { installerPath = await assertCanonicalReadyInstaller(paths, candidate) }
          catch (cause) {
            recordCodevalancheDesktopUpdateServiceFailure(cause, "update_installer_promotion_failed", "recovery", deps.log)
            publish({ status: "recovery-required", failureCode: "update_installer_promotion_failed" })
            return state
          }
          const persistReadyMetadata = deps.persistReadyMetadata ?? writeReadyMetadata
          try {
            await persistReadyMetadata({
              paths,
              installerPath,
              candidate,
              outcome: { kind: "published", path: installerPath, sha256: "", bytes: outcome.bytes, resumed: true },
              etag: null,
              lastModified: null,
              now: (deps.now ?? (() => new Date()))(),
            })
          } catch (cause) {
            recordCodevalancheDesktopUpdateServiceFailure(cause, "update_metadata_persist_failed", "recovery", deps.log)
            publish({ status: "recovery-required", failureCode: "update_metadata_persist_failed" })
            return state
          }
          publish({ status: CODEVALANCHE_DESKTOP_UPDATE_READY_TO_INSTALL_STATUS, bytesDownloaded: outcome.bytes, totalBytes: candidate.expectedTotalBytes!, resumed: outcome.bytes > 0, failureCode: "" })
        }
        else if (outcome.state === "partial") publish({ status: "paused", bytesDownloaded: outcome.bytes, totalBytes: candidate.expectedTotalBytes!, resumed: outcome.bytes > 0, failureCode: "" })
        else publish({ status: "available", bytesDownloaded: 0, resumed: false, failureCode: "" })
      } else { const failure = mapRustFailure(outcome); publish({ status: failure.status, failureCode: failure.code }) }
      return state
  }
  const clearIdleCandidate = async (): Promise<CodevalancheDesktopUpdateActionResult> => {
    if (activeTransfer) return { ok: false, error: "update_download_already_running" }
    if (controlBusy) return { ok: false, error: "update_operation_in_progress" }
    controlBusy = true
    try { return await clearCandidate() }
    finally { controlBusy = false }
  }
  const service: CodevalancheDesktopUpdateService = {
    getState: () => state,
    readLastStagingSweep: () => lastStagingSweep,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async recover() {
      // Inspect/promotion must never race the transfer or another control
      // operation. The caller keeps observing the active operation's state.
      if (activeTransfer || controlBusy) return state
      controlBusy = true
      try { return await recoverCandidate() }
      finally { controlBusy = false }
    },
    async check() {
      if (activeTransfer) return { ok: false, error: "update_download_already_running" }
      if (controlBusy) return { ok: false, error: "update_operation_in_progress" }
      controlBusy = true
      try {
      if (!options.checkForUpdate) { publish({ failureCode: "update_delivery_not_configured" }); return { ok: false, error: "update_delivery_not_configured" } }
      // Wave 6 item 4: while the app stays open, a ready update is re-checked
      // periodically so a newer release is not missed. That re-check must not
      // take the ready notice off screen: no "checking" flash, and a feed that
      // is merely unreachable leaves the verified installer ready for the next
      // close. Only a publisher halt withdraws it (the signed kill switch).
      const readyVersion = candidate && isCodevalancheDesktopUpdateReadyToInstall(state.status) ? state.latestVersion : ""
      if (!readyVersion) publish({ status: "checking", failureCode: "" })
      const readyCandidate = readyVersion ? candidate : null
      try { candidate = await options.checkForUpdate() }
      catch (error) {
        const code = error instanceof CodevalancheDesktopUpdateFeedError ? error.code : "update_check_failed"
        // Nothing published on this channel yet is a calm "latest version", not a
        // failed check; the code rides along so the notice can say so.
        if (code === "update_feed_not_published" && !readyVersion) {
          candidate = null
          clearOfferFlags()
          publish({ status: "up-to-date", latestVersion: options.currentVersion, failureCode: code })
          await evictStagedVersionsExcept(null)
          return { ok: true }
        }
        if (code !== "update_feed_not_published") recordCodevalancheDesktopUpdateServiceFailure(error, code, "check", deps.log)
        if (code === "update_halted_by_publisher") {
          candidate = null
          clearOfferFlags()
          try { await persistPublisherHalt(options.stagingRoot) }
          catch {
            publish({ status: "recovery-required", failureCode: "update_halt_persistence_failed" })
            return { ok: false, error: "update_halt_persistence_failed" }
          }
          publish({ status: "failed", failureCode: code })
          return { ok: false, error: code }
        }
        if (readyVersion) return { ok: false, error: code }
        publish({ status: "failed", failureCode: code }); return { ok: false, error: code }
      }
      if (!candidate) {
        clearOfferFlags()
        publish({ status: "up-to-date", latestVersion: options.currentVersion })
        // Nothing is offered, so nothing staged is wanted. This is the sweep
        // that reclaims the installer of the build now RUNNING, which is how
        // the owner's dead 2.27 GB accumulated in the first place.
        await evictStagedVersionsExcept(null)
        return { ok: true }
      }
      const invalid = validateCandidate(candidate)
      if (invalid) { publish({ status: "recovery-required", failureCode: invalid }); return { ok: false, error: invalid } }
      // Only a new, valid offer lifts the durable native halt.
      try {
        if (!(await isMissing(path.join(options.stagingRoot, PUBLISHER_HALT_NAME)))) {
          const sweep = deps.sweepRustStaging ?? sweepCodevalancheRustUpdateStaging
          const outcome = await sweep({ stagingRoot: options.stagingRoot, keepVersion: null }, rustOptions())
          // Ordinary audit files are not installable version directories.
          if (outcome.kind !== "swept" || outcome.skippedEntries.some(entry =>
            entry.reason !== "not_a_version_name" && entry.reason !== "not_a_directory")) {
            throw new Error("update_halt_persistence_failed")
          }
          await syncPublisherHaltDirectory(options.stagingRoot)
          await rm(path.join(options.stagingRoot, PUBLISHER_HALT_NAME), { force: true })
          await syncPublisherHaltDirectory(options.stagingRoot)
        }
      }
      catch {
        candidate = null
        publish({ status: "recovery-required", failureCode: "update_halt_persistence_failed" })
        return { ok: false, error: "update_halt_persistence_failed" }
      }
      clearOfferFlags()
      state = {
        ...state,
        // Wave 6 item 4: the signed minimumVersion floor is shown as such, and
        // a remote switch back to "install when idle" reaches the renderer.
        ...(candidate.updateRequired ? { updateRequired: true } : {}),
        ...(candidate.restartPolicy === "when-idle" ? { restartPolicy: "when-idle" as const } : {}),
      }
      if (readyVersion === candidate.version) publish({ failureCode: "" })
      else publish({ status: "available", latestVersion: candidate.version, totalBytes: candidate.expectedTotalBytes!, fromVersion: candidate.fromVersion ?? options.currentVersion, rolloutStage: candidate.rolloutStage ?? "general" })
      // The periodic re-check of the SAME signed release (same version, hash,
      // size and file name) has nothing to re-verify: the installer on disk was
      // already inspected against exactly this contract, so no native SHA-512
      // pass and no metadata write every interval while the app stays open.
      if (readyCandidate && isSameSignedInstaller(readyCandidate, candidate)) return { ok: true }
      await recoverCandidate()
      // A resolved candidate supersedes everything else on disk, including the
      // installer of the version currently running.
      await evictStagedVersionsExcept(candidate.version)
      return { ok: true }
      } finally { controlBusy = false }
    },
    async download() {
      if (controlBusy) return { ok: false, error: "update_operation_in_progress" }
      if (!candidate) return { ok: false, error: "no_update_candidate" }
      if (activeTransfer) return { ok: false, error: "update_download_already_running" }
      if (state.status === "recovery-required") return { ok: false, error: "update_staging_requires_clear" }
      publish({ status: "downloading", latestVersion: candidate.version, failureCode: "" })
      activeTransfer = transfer(candidate).catch((cause) => {
        recordCodevalancheDesktopUpdateServiceFailure(cause, "update_failed", "active-transfer", deps.log)
        throw cause
      }).finally(() => { activeTransfer = null }); return { ok: true }
    },
    pause() { if (!controller) return { ok: false, error: "no_active_download" }; stopKind = "pause"; publish({ status: "paused" }); controller.abort(); return { ok: true } },
    async cancel() { if (!candidate) return { ok: false, error: "no_update_candidate" }; if (controller) { stopKind = "cancel"; controller.abort(); return await activeTransfer?.catch(() => ({ ok: false, error: "update_clear_failed" })) ?? { ok: false, error: "update_clear_failed" } }; return clearIdleCandidate() },
    clear: clearIdleCandidate,
    async settle() { await activeTransfer?.catch(() => undefined) },
  }
  return service
}
