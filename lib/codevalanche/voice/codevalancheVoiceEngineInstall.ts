/**
 * Getting a speech model onto the user's disk, and off it again.
 *
 * THE DEFECT THIS PREVENTS. A speech model is half a gigabyte fetched from a
 * public CDN over a connection that drops. The naive implementation — fetch,
 * buffer, write — loses the whole transfer to one dropped Wi-Fi frame, fills
 * the disk before noticing there was no room, and leaves a truncated file
 * sitting exactly where the engine will later look for weights. The user then
 * gets an engine that starts and transcribes garbage, which is far worse than
 * an engine that refused to install.
 *
 * So every byte is accounted for: the Rust downloader resumes from its private
 * content-addressed partial, re-hashes the complete file before atomic publish,
 * and this product seam promotes only that verified publication. Room is
 * checked before the first packet, and a failure leaves either the old
 * installation or nothing — never a half one.
 *
 * WHY THIS IS NOT `codevalancheDesktopManagedLocalEngineModelStore.ts`. That store
 * is welded to the TEXT-model catalog: it looks entries up in
 * `CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG`, and an entry there appears in the
 * composer's model picker. A speech recogniser in the list of models you can
 * chat with is nonsense. The Rust transfer authority is shared; this module
 * retains only speech-specific admission, disk policy, receipt and promotion
 * because the registry is what the picker enumerates.
 *
 * THE DIGEST GATE IS NOT ADVISORY. `isCodevalancheVoiceModelInstallable` decides,
 * and it is consulted before any network or disk work, because the alternative
 * is a multi-gigabyte artifact from an untrusted CDN that nothing on this
 * machine can check. An entry whose digest nobody has captured refuses to
 * install and says so; it does not install "for now" with verification
 * deferred, and no digest is ever written into the catalog that was not read
 * off the artifact's own upstream pointer.
 */

import { existsSync } from "node:fs"
import { lstat, mkdir, readFile, rm, statfs } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { moveEntry, writeFileAtomicDurable } from "../../../desktop/bridge/durable-file-io.mjs"

import {
  CODEVALANCHE_VOICE_DEFAULT_MODEL_ID,
  CODEVALANCHE_VOICE_MODEL_VARIANTS,
  findCodevalancheVoiceModelVariant,
  isCodevalancheVoiceModelInstallable,
  type CodevalancheVoiceInstallJob,
  type CodevalancheVoiceInstallPhase,
  type CodevalancheVoiceInstalledModel,
  type CodevalancheVoiceModelVariant,
} from "./codevalancheVoiceModelCatalog.ts"
import { buildHuggingFaceResolveUrl } from "../../desktop/local-models/codevalancheDesktopManagedLocalEngineHttp.ts"
import { withCodevalancheRustDownloadRelay } from "../../desktop/codevalancheDesktopRustDownloadRelay.ts"
import {
  codevalancheDesktopWindowsRoamingAppRoot,
  resolveCodevalancheDesktopPlatformUserDataRoot,
  type CodevalancheDesktopUserDataRootDeps,
} from "../../desktop/codevalancheDesktopUserDataRoot.ts"
import {
  resolveCodevalancheRustDownloadStagingPath,
  runCodevalancheRustDownload,
  type CodevalancheRustDownloadOutcome,
  type CodevalancheRustDownloadRequest,
} from "../../desktop/codevalancheDesktopRustDownloaderClient.ts"
import {
  createCodevalancheOutboundFetch,
  type CodevalancheOutboundFetchInit,
} from "../../runtime/codevalancheOutboundHttpClient.ts"
import { acquireProcessGenerationLock } from "../../runtime/processGenerationLock.ts"
import { getEnvironment } from "../../config/environment.ts"

/**
 * Where speech models live, overridable for tests and for a user who keeps
 * large files off the system volume.
 *
 * Deliberately a DIFFERENT root from `CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE`.
 * Sharing one directory would let a text-model sweep (or an "uninstall local
 * AI" action) delete the speech engine as collateral, and the two lifecycles
 * are genuinely independent: a user can run dictation with no text model
 * installed at all.
 */
export const CODEVALANCHE_VOICE_MODEL_STORE_ENV = "CODEVALANCHE_VOICE_MODEL_STORE"

const CODEVALANCHE_VOICE_RECEIPT_FILE = "model.json"
const CODEVALANCHE_VOICE_ACTIVE_FILE = "active.json"
const CODEVALANCHE_VOICE_RECEIPT_FORMAT = "codevalanche-voice-model-receipt/v1"
const LEGACY_VOICE_RECEIPT_FORMAT = "creator-voice-model-receipt/v1"
const CODEVALANCHE_VOICE_ACTIVE_FORMAT = "codevalanche-voice-active-model/v1"
const LEGACY_VOICE_ACTIVE_FORMAT = "creator-voice-active-model/v1"
const CODEVALANCHE_VOICE_INSTALL_BUSY = "codevalanche_voice_model_install_busy"

/**
 * The window the transfer rate is measured over. A rate computed from the whole
 * transfer keeps reporting the speed of a connection that died two minutes ago,
 * so the remaining-time estimate stays optimistic exactly while the user is
 * wondering whether it has stalled.
 */
const CODEVALANCHE_VOICE_RATE_WINDOW_MS = 5_000

export type CodevalancheVoiceInstallRefusalCode =
  | "unknown-model"
  | "digest-uncaptured"
  | "install-busy"
  | "disk-space-unknown"
  | "insufficient-disk-space"
  | "staging-invalid"
  | "artifact-invalid"
  | "digest-mismatch"
  | "size-mismatch"
  | "transfer-failed"
  | "not-installed"
  | "canceled"
  /** Weights are installed, but no engine binary exists for them to load into. */
  | "engine-unavailable"
  | "engine-start-failed"
  /**
   * An explicit unload arrived while a dictation or a load was still in flight.
   * Refused rather than honoured: work in flight is not idleness, and a 200 with
   * the engine still loaded would be a state lie.
   */
  | "engine-busy"

/**
 * Every refusal this module can produce carries one of the codes above and a
 * sentence a user can act on. There is no generic failure: a surface that
 * receives `insufficient-disk-space` can offer to free space, one that receives
 * `digest-uncaptured` must not offer a retry at all, and the two are impossible
 * to tell apart from "something went wrong".
 */
export class CodevalancheVoiceInstallError extends Error {
  readonly code: CodevalancheVoiceInstallRefusalCode

  constructor(code: CodevalancheVoiceInstallRefusalCode, message: string) {
    super(message)
    this.name = "CodevalancheVoiceInstallError"
    this.code = code
  }
}

/** Transport status for a refusal, decided here so no route invents its own. */
export function statusForCodevalancheVoiceInstallRefusal(code: CodevalancheVoiceInstallRefusalCode): number {
  switch (code) {
    case "unknown-model":
      return 404
    case "not-installed":
      return 404
    case "digest-uncaptured":
      return 409
    case "install-busy":
      return 409
    case "insufficient-disk-space":
      return 507
    case "canceled":
      return 409
    case "engine-busy":
      // 409, like the other "not now" refusals: the request was well formed and
      // the state says no, which is a different thing from a failure.
      return 409
    case "engine-unavailable":
      // 503, not 500: the engine is absent from this build, not broken, and the
      // difference is what tells a surface to explain rather than offer a retry.
      return 503
    default:
      return 500
  }
}

// ---------------------------------------------------------------------------
// Where things live
// ---------------------------------------------------------------------------

export type CodevalancheVoiceModelStorePaths = {
  readonly storeRoot: string
  readonly modelDir: string
  readonly receiptPath: string
  readonly artifactPath: string
  readonly stagingRoot: string
  readonly stagingDir: string
  readonly stagingArtifactPath: string
  readonly stagingReceiptPath: string
  readonly lockPath: string
}

/**
 * The store root, resolved the same way the text-model store resolves its own —
 * explicit override, then the desktop user-data directory, then the platform
 * default. The env precedence is still spelled out here rather than imported,
 * because the two stores must be allowed to diverge and the SHAPE being visibly
 * identical is what lets an operator who moved one know how to move the other.
 * The platform default is the exception: it is shared, so a new platform cannot
 * be right for the model store and wrong for the speech store.
 */
export function resolveCodevalancheVoiceModelStoreRoot(
  env: NodeJS.ProcessEnv = getEnvironment(),
  deps: CodevalancheDesktopUserDataRootDeps = {},
): string {
  const override = env[CODEVALANCHE_VOICE_MODEL_STORE_ENV]?.trim()
  if (override) return path.resolve(override)
  const userDataRoot = path.resolve(
    env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim() ||
      (env.APPDATA ? path.join(env.APPDATA, "Codevalanche Desktop") : "") ||
      (env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Codevalanche Desktop") : "") ||
      resolveCodevalancheDesktopPlatformUserDataRoot({
        home: (deps.homedir ?? os.homedir)(),
        platform: deps.platform ?? process.platform,
        windowsHomeRoot: codevalancheDesktopWindowsRoamingAppRoot,
      }),
  )
  const currentRoot = path.join(userDataRoot, "codevalanche-speech-models")
  const legacyRoot = path.join(userDataRoot, "creator-speech-models")
  return !existsSync(currentRoot) && existsSync(legacyRoot) ? legacyRoot : currentRoot
}

/**
 * A path segment that came from a catalog entry is still checked: `..` or an
 * absolute path in `file` would place the artifact outside the store, and the
 * catalog is a file a future edit touches without thinking about this function.
 */
function assertSafeSegment(value: string, label: string): string {
  if (!value || value === "." || value === ".." || path.isAbsolute(value) || path.basename(value) !== value) {
    throw new CodevalancheVoiceInstallError(
      "artifact-invalid",
      `The speech-model catalog's ${label} "${value}" is not a plain file name, so Codevalanche refuses to resolve a path from it.`,
    )
  }
  return value
}

export function resolveCodevalancheVoiceModelPaths(
  variant: CodevalancheVoiceModelVariant,
  env: NodeJS.ProcessEnv = getEnvironment(),
): CodevalancheVoiceModelStorePaths {
  const storeRoot = resolveCodevalancheVoiceModelStoreRoot(env)
  const id = assertSafeSegment(variant.id, "model id")
  const file = assertSafeSegment(variant.file, "file name")
  const modelDir = path.join(storeRoot, id)
  const stagingRoot = path.join(storeRoot, ".staging")
  const stagingDir = path.join(stagingRoot, id)
  return {
    storeRoot,
    modelDir,
    receiptPath: path.join(modelDir, CODEVALANCHE_VOICE_RECEIPT_FILE),
    artifactPath: path.join(modelDir, file),
    stagingRoot,
    stagingDir,
    stagingArtifactPath: path.join(stagingDir, file),
    stagingReceiptPath: path.join(stagingDir, CODEVALANCHE_VOICE_RECEIPT_FILE),
    lockPath: path.join(storeRoot, ".locks", `${id}.lock`),
  }
}

// ---------------------------------------------------------------------------
// The durable receipt
// ---------------------------------------------------------------------------

/**
 * What an installation vouches for. The digest is recorded so a later start
 * does not have to re-hash half a gigabyte to know the artifact is the one the
 * catalog names — verification is a download-and-promotion control, and turning
 * it into a per-start control would add seconds to every launch for a file only
 * this code writes.
 */
export type CodevalancheVoiceModelReceipt = {
  readonly format: typeof CODEVALANCHE_VOICE_RECEIPT_FORMAT
  readonly modelId: string
  readonly repo: string
  readonly file: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly installedAt: string
}

type PersistedCodevalancheVoiceModelReceipt = Omit<CodevalancheVoiceModelReceipt, "format"> & {
  readonly format: typeof CODEVALANCHE_VOICE_RECEIPT_FORMAT | typeof LEGACY_VOICE_RECEIPT_FORMAT
}

function isCodevalancheVoiceModelReceipt(value: unknown): value is PersistedCodevalancheVoiceModelReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Partial<PersistedCodevalancheVoiceModelReceipt>
  return (
    (record.format === CODEVALANCHE_VOICE_RECEIPT_FORMAT || record.format === LEGACY_VOICE_RECEIPT_FORMAT) &&
    typeof record.modelId === "string" && record.modelId.length > 0 &&
    typeof record.repo === "string" && record.repo.length > 0 &&
    typeof record.file === "string" && record.file.length > 0 &&
    typeof record.sizeBytes === "number" && Number.isSafeInteger(record.sizeBytes) && record.sizeBytes > 0 &&
    typeof record.sha256 === "string" && /^[a-f0-9]{64}$/.test(record.sha256) &&
    typeof record.installedAt === "string" && Number.isFinite(Date.parse(record.installedAt))
  )
}

/**
 * Write-then-rename, with an fsync in between.
 *
 * A plain `writeFile` that is interrupted by a power cut leaves a zero-length
 * or half-written receipt, and a receipt that does not parse reads as "not
 * installed" — so the user loses a finished download to a crash that happened
 * after it finished.
 */
async function writeCodevalancheVoiceJsonDurable(filePath: string, value: unknown): Promise<void> {
  await writeFileAtomicDurable(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

async function lstatOrNull(target: string) {
  return lstat(target).catch((error: unknown) => {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  })
}

/**
 * The receipt for one variant, or `null`.
 *
 * A receipt that disagrees with the catalog it was written under is treated as
 * absent rather than repaired. It describes a different artifact revision, and
 * the recovery a user can act on is "install it again" — silently adopting the
 * new catalog's numbers over old bytes would vouch for a file nobody checked.
 */
export async function readCodevalancheVoiceModelReceipt(
  variant: CodevalancheVoiceModelVariant,
  env: NodeJS.ProcessEnv = getEnvironment(),
): Promise<CodevalancheVoiceModelReceipt | null> {
  const paths = resolveCodevalancheVoiceModelPaths(variant, env)
  let raw: string
  try {
    raw = await readFile(paths.receiptPath, "utf8")
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isCodevalancheVoiceModelReceipt(parsed)) return null
  if (parsed.modelId !== variant.id || parsed.repo !== variant.repo || parsed.file !== variant.file) return null
  const artifact = await lstatOrNull(paths.artifactPath)
  if (!artifact?.isFile() || artifact.isSymbolicLink() || artifact.size !== parsed.sizeBytes) return null
  return { ...parsed, format: CODEVALANCHE_VOICE_RECEIPT_FORMAT }
}

/**
 * Every variant this machine actually has, in catalog order.
 *
 * Never throws. A Settings panel polling this must not die on one corrupt byte
 * on disk; an unreadable entry is simply not installed, and the install path
 * keeps sole authority over judging and repairing that state.
 */
export async function listCodevalancheVoiceInstalledModels(
  env: NodeJS.ProcessEnv = getEnvironment(),
): Promise<readonly CodevalancheVoiceInstalledModel[]> {
  const installed: CodevalancheVoiceInstalledModel[] = []
  for (const variant of CODEVALANCHE_VOICE_MODEL_VARIANTS) {
    try {
      const receipt = await readCodevalancheVoiceModelReceipt(variant, env)
      if (receipt) {
        installed.push({
          modelId: receipt.modelId,
          sizeBytes: receipt.sizeBytes,
          installedAt: receipt.installedAt,
        })
      }
    } catch {
      // A path that cannot even be resolved is not an installation.
    }
  }
  return installed
}

/**
 * The absolute artifact path for a model that is verifiably installed, or
 * `null`.
 *
 * The sidecar loads weights from this and from nowhere else, which is why it
 * returns null instead of a hopeful path: an engine told to load a file that is
 * not there fails after spawn with the binary's own error text, and the user
 * sees an engine crash where they should have seen "not installed yet".
 */
export async function resolveCodevalancheVoiceInstalledArtifactPath(
  modelId: string,
  env: NodeJS.ProcessEnv = getEnvironment(),
): Promise<string | null> {
  const variant = findCodevalancheVoiceModelVariant(modelId)
  if (!variant) return null
  const receipt = await readCodevalancheVoiceModelReceipt(variant, env)
  if (!receipt) return null
  return resolveCodevalancheVoiceModelPaths(variant, env).artifactPath
}

// ---------------------------------------------------------------------------
// Which variant dictation uses
// ---------------------------------------------------------------------------

/**
 * The active model, chosen by the user or derived from what is installed.
 *
 * Derivation order matters: the explicitly activated one when it is still
 * installed, then the catalog's recommended default, then whatever else is
 * installed. A user who removes the model they activated must not be dropped
 * into "no engine" while another one sits on their disk.
 */
export async function resolveCodevalancheVoiceActiveModelId(
  env: NodeJS.ProcessEnv = getEnvironment(),
): Promise<string | null> {
  const installed = await listCodevalancheVoiceInstalledModels(env)
  if (installed.length === 0) return null
  const chosen = await readCodevalancheVoiceActiveSelection(env)
  if (chosen && installed.some((entry) => entry.modelId === chosen)) return chosen
  if (installed.some((entry) => entry.modelId === CODEVALANCHE_VOICE_DEFAULT_MODEL_ID)) {
    return CODEVALANCHE_VOICE_DEFAULT_MODEL_ID
  }
  return installed[0]?.modelId ?? null
}

async function readCodevalancheVoiceActiveSelection(env: NodeJS.ProcessEnv): Promise<string | null> {
  const activePath = path.join(resolveCodevalancheVoiceModelStoreRoot(env), CODEVALANCHE_VOICE_ACTIVE_FILE)
  try {
    const parsed = JSON.parse(await readFile(activePath, "utf8")) as Record<string, unknown>
    if (
      parsed?.format !== CODEVALANCHE_VOICE_ACTIVE_FORMAT
      && parsed?.format !== LEGACY_VOICE_ACTIVE_FORMAT
    ) return null
    return typeof parsed.modelId === "string" ? parsed.modelId : null
  } catch {
    return null
  }
}

export async function setCodevalancheVoiceActiveModel(
  modelId: string,
  env: NodeJS.ProcessEnv = getEnvironment(),
): Promise<void> {
  const variant = findCodevalancheVoiceModelVariant(modelId)
  if (!variant) {
    throw new CodevalancheVoiceInstallError("unknown-model", `Codevalanche has no speech engine called "${modelId}".`)
  }
  const receipt = await readCodevalancheVoiceModelReceipt(variant, env)
  if (!receipt) {
    throw new CodevalancheVoiceInstallError(
      "not-installed",
      `${variant.label} is not installed, so it cannot be made the active speech engine.`,
    )
  }
  const storeRoot = resolveCodevalancheVoiceModelStoreRoot(env)
  await mkdir(storeRoot, { recursive: true })
  await writeCodevalancheVoiceJsonDurable(path.join(storeRoot, CODEVALANCHE_VOICE_ACTIVE_FILE), {
    format: CODEVALANCHE_VOICE_ACTIVE_FORMAT,
    modelId,
    selectedAt: new Date().toISOString(),
  })
}

// ---------------------------------------------------------------------------
// Live install jobs
// ---------------------------------------------------------------------------

type CodevalancheVoiceInstallJobState = {
  modelId: string
  phase: CodevalancheVoiceInstallPhase
  receivedBytes: number
  totalBytes: number
  error: string | null
  resumable: boolean
  controller: AbortController | null
  intent: "run" | "cancel"
  /** [timestampMs, receivedBytes] samples, trimmed to the rate window. */
  samples: [number, number][]
}

/**
 * Jobs live on `globalThis`, not in a module-scoped `Map`.
 *
 * Next's dev server re-evaluates a route's module graph on edit, and a
 * module-scoped registry would be replaced while a download is still running:
 * the transfer keeps writing bytes to disk while the Settings panel polls a
 * fresh, empty registry and reports the download as gone. This is the same
 * reason the managed engine keeps its own state there.
 */
const codevalancheVoiceInstallGlobal = globalThis as typeof globalThis & {
  __codevalancheVoiceInstallJobs?: Map<string, CodevalancheVoiceInstallJobState>
}

function getCodevalancheVoiceInstallJobs(): Map<string, CodevalancheVoiceInstallJobState> {
  codevalancheVoiceInstallGlobal.__codevalancheVoiceInstallJobs ??= new Map<string, CodevalancheVoiceInstallJobState>()
  return codevalancheVoiceInstallGlobal.__codevalancheVoiceInstallJobs
}

/**
 * Rate over the trailing window, and the time left at that rate.
 *
 * `null` rather than a number when there is not yet a second sample: a
 * remaining-time estimate computed from one data point is a guess presented as
 * a measurement, and the surface can render "starting" for the half second it
 * takes to have two.
 */
function measureCodevalancheVoiceTransferRate(
  state: CodevalancheVoiceInstallJobState,
): { bytesPerSecond: number | null; etaSeconds: number | null } {
  const samples = state.samples
  const first = samples[0]
  const last = samples[samples.length - 1]
  if (!first || !last || samples.length < 2) return { bytesPerSecond: null, etaSeconds: null }
  const elapsedMs = last[0] - first[0]
  const movedBytes = last[1] - first[1]
  if (elapsedMs <= 0 || movedBytes <= 0) return { bytesPerSecond: null, etaSeconds: null }
  const bytesPerSecond = Math.round((movedBytes * 1000) / elapsedMs)
  const remaining = Math.max(0, state.totalBytes - state.receivedBytes)
  return {
    bytesPerSecond,
    etaSeconds: bytesPerSecond > 0 ? Math.ceil(remaining / bytesPerSecond) : null,
  }
}

function projectCodevalancheVoiceInstallJob(state: CodevalancheVoiceInstallJobState): CodevalancheVoiceInstallJob {
  const rate = measureCodevalancheVoiceTransferRate(state)
  const percent = state.totalBytes > 0
    ? Math.min(100, Math.round((state.receivedBytes / state.totalBytes) * 1000) / 10)
    : 0
  return {
    modelId: state.modelId,
    phase: state.phase,
    receivedBytes: state.receivedBytes,
    totalBytes: state.totalBytes,
    percent,
    bytesPerSecond: rate.bytesPerSecond,
    etaSeconds: rate.etaSeconds,
    error: state.error,
    resumable: state.resumable,
  }
}

/**
 * Live jobs, plus the ones only the DISK remembers.
 *
 * THE DEFECT THIS PREVENTS. Jobs live in memory. A user who downloads 400 MB of
 * a 574 MB model and then closes Codevalanche has those 400 MB on disk and nothing
 * that says so: the panel reopens showing "not installed, 574 MB", and pressing
 * Install appears to start from zero. It does not — the transfer resumes — but
 * a progress bar that jumps from 0% to 70% a second later reads as a bug, and
 * the user who did not press it never learns their bandwidth is still banked.
 *
 * A staged partial with no running transfer is reported as `absent` and
 * `resumable`, which is precisely what those two contract fields mean together.
 */
export async function listCodevalancheVoiceInstallJobsIncludingStaged(
  env: NodeJS.ProcessEnv = getEnvironment(),
): Promise<readonly CodevalancheVoiceInstallJob[]> {
  const live = getCodevalancheVoiceInstallJobs()
  const jobs: CodevalancheVoiceInstallJob[] = [...live.values()].map(projectCodevalancheVoiceInstallJob)
  for (const variant of CODEVALANCHE_VOICE_MODEL_VARIANTS) {
    if (live.has(variant.id)) continue
    const footprint = await measureCodevalancheVoiceModelFootprintBytes(variant, env)
    if (footprint.installedBytes > 0 || footprint.stagedBytes <= 0) continue
    jobs.push({
      modelId: variant.id,
      phase: "absent",
      receivedBytes: footprint.stagedBytes,
      totalBytes: variant.sizeBytes,
      percent: variant.sizeBytes > 0
        ? Math.min(100, Math.round((footprint.stagedBytes / variant.sizeBytes) * 1000) / 10)
        : 0,
      // No rate: nothing has moved in this process, and inventing one from a
      // previous run's speed would be a measurement of a connection that no
      // longer exists.
      bytesPerSecond: null,
      etaSeconds: null,
      error: null,
      resumable: true,
    })
  }
  return jobs
}

export function readCodevalancheVoiceInstallJob(modelId: string): CodevalancheVoiceInstallJob | null {
  const state = getCodevalancheVoiceInstallJobs().get(modelId)
  return state ? projectCodevalancheVoiceInstallJob(state) : null
}

/**
 * Clears a finished job so the surface stops showing a completed or failed
 * strip forever. In-flight jobs are NOT cleared — a dismiss that silently
 * abandoned a running transfer would leave bytes moving with nothing reporting
 * them.
 */
export function dismissCodevalancheVoiceInstallJob(modelId: string): boolean {
  const jobs = getCodevalancheVoiceInstallJobs()
  const state = jobs.get(modelId)
  if (!state) return false
  if (state.phase === "queued" || state.phase === "downloading" || state.phase === "verifying") return false
  jobs.delete(modelId)
  return true
}

function recordCodevalancheVoiceProgress(
  state: CodevalancheVoiceInstallJobState,
  receivedBytes: number,
  now: number,
): void {
  state.receivedBytes = receivedBytes
  state.samples.push([now, receivedBytes])
  while (state.samples.length > 2 && (state.samples[0]?.[0] ?? now) < now - CODEVALANCHE_VOICE_RATE_WINDOW_MS) {
    state.samples.shift()
  }
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

export type CodevalancheVoiceArtifactFetch = (
  url: string,
  init?: CodevalancheOutboundFetchInit,
) => Promise<Response>

export type CodevalancheVoiceEngineInstallDependencies = {
  readonly env?: NodeJS.ProcessEnv
  /**
   * The TLS/SSRF broker used by the loopback relay. Rust, not this function,
   * owns transfer, resume, byte accounting and digest custody.
   */
  readonly artifactFetch?: CodevalancheVoiceArtifactFetch
  /** The only transfer implementation. Injection keeps the product seam testable. */
  readonly runRustDownload?: typeof runCodevalancheRustDownload
  readonly rustDownloaderExecutablePath?: string
  readonly getAvailableDiskBytes?: (volumeRoot: string) => Promise<bigint>
  /**
   * The cross-process claim. Injected because the real lock reads this
   * process's start fingerprint from the OS, which a unit test has no business
   * depending on.
   */
  readonly acquireModelLock?: (lockPath: string) => () => void
  readonly now?: () => number
}

const codevalancheVoiceArtifactFetch = createCodevalancheOutboundFetch("artifact_download")

async function readCodevalancheVoiceAvailableDiskBytes(volumeRoot: string): Promise<bigint> {
  const fileSystem = await statfs(volumeRoot, { bigint: true })
  if (
    typeof fileSystem.bavail !== "bigint" || typeof fileSystem.bsize !== "bigint" ||
    fileSystem.bavail < BigInt(0) || fileSystem.bsize <= BigInt(0)
  ) {
    throw new Error("The filesystem reported an implausible capacity.")
  }
  return fileSystem.bavail * fileSystem.bsize
}

function acquireCodevalancheVoiceModelLock(lockPath: string): () => void {
  try {
    return acquireProcessGenerationLock({ lockPath, busyCode: CODEVALANCHE_VOICE_INSTALL_BUSY })
  } catch (error) {
    if (error instanceof Error && error.message === CODEVALANCHE_VOICE_INSTALL_BUSY) {
      throw new CodevalancheVoiceInstallError(
        "install-busy",
        "Another Codevalanche window is already installing or removing this speech engine. Wait for it to finish.",
      )
    }
    throw error
  }
}

/**
 * THE ADMISSION GATE, and its return value is the whole design.
 *
 * It hands back the expected digest, and every comparison below uses THAT value
 * rather than re-reading `variant.sha256`. So a catalog entry that loses its
 * digest after admission — or a future call site that forgets this gate —
 * cannot turn the transfer into a size-only check, because the variable the
 * transfer compares against was never optional.
 */
function admitCodevalancheVoiceModelInstall(variant: CodevalancheVoiceModelVariant): string {
  const verdict = isCodevalancheVoiceModelInstallable(variant)
  if (!verdict.installable || !variant.sha256) {
    throw new CodevalancheVoiceInstallError(
      "digest-uncaptured",
      verdict.reason ??
        `${variant.label} has no verified checksum, so Codevalanche will not download it.`,
    )
  }
  return variant.sha256
}

/**
 * The same two refusals the transfer applies, available BEFORE it starts.
 *
 * A download runs for minutes; a route that awaited it would hold an HTTP
 * request open for the whole thing and time out. So the route starts the
 * transfer in the background and answers immediately — which means the two
 * refusals a user must see instantly (there is no such engine; its checksum was
 * never captured) have to be reachable without running the transfer. This is
 * that door, and it is the SAME predicate: the transfer still admits itself
 * independently, so a caller that forgets this cannot widen anything.
 */
export function assertCodevalancheVoiceModelInstallable(modelId: string): CodevalancheVoiceModelVariant {
  const variant = findCodevalancheVoiceModelVariant(modelId)
  if (!variant) {
    throw new CodevalancheVoiceInstallError("unknown-model", `Codevalanche has no speech engine called "${modelId}".`)
  }
  admitCodevalancheVoiceModelInstall(variant)
  return variant
}

/**
 * Downloads, verifies and promotes one variant.
 *
 * Takes the variant rather than an id so a test can exercise the transfer with
 * a digest it captured itself, instead of waiting for someone to capture the
 * catalog's. The catalog-bound entry point is `installCodevalancheVoiceModel`.
 */
export async function downloadCodevalancheVoiceModel(
  variant: CodevalancheVoiceModelVariant,
  dependencies: CodevalancheVoiceEngineInstallDependencies = {},
): Promise<CodevalancheVoiceInstalledModel> {
  const env = dependencies.env ?? getEnvironment()
  const now = dependencies.now ?? Date.now
  const expectedSha256 = admitCodevalancheVoiceModelInstall(variant)
  const paths = resolveCodevalancheVoiceModelPaths(variant, env)
  const jobs = getCodevalancheVoiceInstallJobs()

  const running = jobs.get(variant.id)
  if (running && (running.phase === "queued" || running.phase === "downloading" || running.phase === "verifying")) {
    throw new CodevalancheVoiceInstallError(
      "install-busy",
      `${variant.label} is already downloading.`,
    )
  }

  const state: CodevalancheVoiceInstallJobState = {
    modelId: variant.id,
    phase: "queued",
    receivedBytes: 0,
    totalBytes: variant.sizeBytes,
    error: null,
    resumable: false,
    controller: new AbortController(),
    intent: "run",
    samples: [],
  }
  jobs.set(variant.id, state)

  const release = (dependencies.acquireModelLock ?? acquireCodevalancheVoiceModelLock)(paths.lockPath)
  try {
    const existingReceipt = await readCodevalancheVoiceModelReceipt(variant, env)
    if (existingReceipt) {
      state.phase = "installed"
      state.receivedBytes = existingReceipt.sizeBytes
      return {
        modelId: existingReceipt.modelId,
        sizeBytes: existingReceipt.sizeBytes,
        installedAt: existingReceipt.installedAt,
      }
    }

    await mkdir(paths.stagingDir, { recursive: true })
    const remoteUrl = buildHuggingFaceResolveUrl(variant.repo, variant.file)
    const rustRequest: CodevalancheRustDownloadRequest = {
      url: remoteUrl,
      expectedSha256,
      expectedSizeBytes: variant.sizeBytes,
      stagingDir: paths.stagingDir,
      destinationPath: paths.stagingArtifactPath,
    }
    const receivedBytes = await reconcileCodevalancheVoiceRustPartial(paths, rustRequest, variant.sizeBytes)
    state.receivedBytes = receivedBytes
    state.resumable = receivedBytes > 0

    // Room is checked BEFORE the first packet, and only for what is still
    // missing: a resumed download that already has 400 MB on disk must not be
    // refused for wanting 574 MB of free space it does not need.
    const requiredBytes = BigInt(variant.sizeBytes - receivedBytes)
    let availableBytes: bigint
    try {
      availableBytes = await (dependencies.getAvailableDiskBytes ?? readCodevalancheVoiceAvailableDiskBytes)(
        paths.stagingRoot,
      )
      if (typeof availableBytes !== "bigint" || availableBytes < BigInt(0)) {
        throw new Error("The filesystem reported an implausible free-space figure.")
      }
    } catch {
      throw new CodevalancheVoiceInstallError(
        "disk-space-unknown",
        `Codevalanche could not check the free space on the volume holding ${paths.storeRoot}, so it did not start a ${variant.approximateSizeLabel} download.`,
      )
    }
    if (availableBytes < requiredBytes) {
      throw new CodevalancheVoiceInstallError(
        "insufficient-disk-space",
        `${variant.label} needs ${requiredBytes} more bytes and the volume holding ${paths.storeRoot} has ${availableBytes} free. Free some space and try again.`,
      )
    }

    state.phase = "downloading"
    const fetchImpl = dependencies.artifactFetch ?? codevalancheVoiceArtifactFetch
    const runRust = dependencies.runRustDownload ?? runCodevalancheRustDownload
    const runWithUrl = (url: string): Promise<CodevalancheRustDownloadOutcome> => runRust(
      { ...rustRequest, url },
      {
        executablePath: dependencies.rustDownloaderExecutablePath,
        signal: state.controller?.signal ?? undefined,
        onProgress: (completed, total) => {
          const at = now()
          recordCodevalancheVoiceProgress(state, completed, at)
          state.totalBytes = total
          state.resumable = completed > 0
        },
        resolution: {
          resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
          repositoryRoot: process.cwd(),
        },
      },
    )
    // An injected runner sees the immutable product request directly. Production
    // receives a loopback URL: the outbound broker keeps TLS/SSRF authority,
    // while Rust alone owns Range, streaming, hashing and atomic publication.
    const outcome = dependencies.runRustDownload
      ? await runWithUrl(remoteUrl)
      : await withCodevalancheRustDownloadRelay(remoteUrl, runWithUrl, { fetchImpl })

    if (state.intent === "cancel") {
      throw new CodevalancheVoiceInstallError("canceled", `The ${variant.label} download was canceled.`)
    }
    if (outcome.kind !== "published") {
      throw codevalancheVoiceRustDownloadFailure(outcome, variant)
    }
    if (path.resolve(outcome.path) !== path.resolve(paths.stagingArtifactPath) || outcome.bytes !== variant.sizeBytes) {
      throw new CodevalancheVoiceInstallError(
        "staging-invalid",
        `The Rust downloader published ${variant.file} outside its declared staging contract.`,
      )
    }
    recordCodevalancheVoiceProgress(state, outcome.bytes, now())
    state.phase = "verifying"
    return await promoteCodevalancheVoiceStaging(variant, paths, outcome.sha256, expectedSha256, state)
  } catch (error) {
    const refusal = normalizeCodevalancheVoiceInstallFailure(error, variant, state)
    state.phase = "failed"
    state.error = refusal.message
    // A canceled job keeps nothing: the user asked for those bytes to go away,
    // and leaving a partial behind means the next install silently resumes a
    // transfer they explicitly stopped.
    if (refusal.code === "canceled") {
      await rm(paths.stagingDir, { recursive: true, force: true }).catch(() => undefined)
      state.resumable = false
      state.receivedBytes = 0
    }
    throw refusal
  } finally {
    if (state.controller) state.controller = null
    release()
  }
}

function normalizeCodevalancheVoiceInstallFailure(
  error: unknown,
  variant: CodevalancheVoiceModelVariant,
  state: CodevalancheVoiceInstallJobState,
): CodevalancheVoiceInstallError {
  if (state.intent === "cancel") {
    return new CodevalancheVoiceInstallError("canceled", `The ${variant.label} download was canceled.`)
  }
  if (error instanceof CodevalancheVoiceInstallError) return error
  const detail = error instanceof Error ? error.message : String(error)
  return new CodevalancheVoiceInstallError(
    "transfer-failed",
    `${variant.label} did not finish downloading: ${detail}`,
  )
}

function codevalancheVoiceRustDownloadFailure(
  outcome: Exclude<CodevalancheRustDownloadOutcome, { readonly kind: "published" }>,
  variant: CodevalancheVoiceModelVariant,
): CodevalancheVoiceInstallError {
  if (outcome.kind === "refused") {
    if (outcome.code === "digest_mismatch") {
      return new CodevalancheVoiceInstallError(
        "digest-mismatch",
        `The downloaded ${variant.file} does not match the checksum Codevalanche has for it, so it was not installed.`,
      )
    }
    if (["oversize_body", "size_declaration_mismatch", "truncated_transfer", "content_range_invalid"]
      .includes(outcome.code)) {
      return new CodevalancheVoiceInstallError(
        "size-mismatch",
        `The download of ${variant.file} did not match the catalog's declared size: ${outcome.detail}`,
      )
    }
    if (["staging_artifact_invalid", "destination_occupied"].includes(outcome.code)) {
      return new CodevalancheVoiceInstallError("staging-invalid", outcome.detail)
    }
    return new CodevalancheVoiceInstallError(
      "transfer-failed",
      `${variant.label} did not finish downloading: ${outcome.code}: ${outcome.detail}`,
    )
  }
  if (outcome.kind === "fatal") {
    return new CodevalancheVoiceInstallError(
      "transfer-failed",
      `${variant.label} was refused by the Rust downloader: ${outcome.code}: ${outcome.detail}`,
    )
  }
  return new CodevalancheVoiceInstallError(
    "transfer-failed",
    `${variant.label}'s Rust downloader exited without a terminal frame (exit ${String(outcome.exitCode)}): ${outcome.detail}`,
  )
}

/**
 * Moves a partial left by the retired TypeScript transfer into Rust's private,
 * content-addressed namespace. The bytes gain no trust from the rename: Rust
 * re-hashes the complete file before it can publish to the destination.
 */
async function reconcileCodevalancheVoiceRustPartial(
  paths: CodevalancheVoiceModelStorePaths,
  request: CodevalancheRustDownloadRequest,
  expectedSizeBytes: number,
): Promise<number> {
  const rustPartialPath = resolveCodevalancheRustDownloadStagingPath(request)
  const legacy = await lstatOrNull(paths.stagingArtifactPath)
  const existingRust = await lstatOrNull(rustPartialPath)

  if (legacy) {
    if (!legacy.isFile() || legacy.isSymbolicLink()) {
      throw new CodevalancheVoiceInstallError(
        "staging-invalid",
        `Something that is not a regular file is occupying ${paths.stagingArtifactPath}. Remove it and try again.`,
      )
    }
    if (legacy.size > expectedSizeBytes || existingRust) {
      // An oversize legacy file can never be a valid prefix. When Rust already
      // has a partial, that content-addressed file is the sole resume point.
      await rm(paths.stagingArtifactPath, { force: true })
    } else {
      await moveEntry(paths.stagingArtifactPath, rustPartialPath)
    }
  }

  const staged = await lstatOrNull(rustPartialPath)
  if (!staged) return 0
  if (!staged.isFile() || staged.isSymbolicLink()) {
    throw new CodevalancheVoiceInstallError(
      "staging-invalid",
      `Something that is not a regular file is occupying ${rustPartialPath}. Remove it and try again.`,
    )
  }
  // Rust quarantines an oversize content-addressed partial. Count none of it as
  // resumable so the disk admission check still reserves a complete artifact.
  return staged.size > expectedSizeBytes ? 0 : staged.size
}

/**
 * The only way bytes become an installation.
 *
 * The digest comparison happens HERE, before the rename, so a mismatch leaves
 * the staging directory to be cleaned and the model directory untouched. Doing
 * it the other way round — promote, then verify, then roll back — has a window
 * in which the engine could load an unverified artifact, and that window is the
 * whole thing this gate exists to close.
 */
async function promoteCodevalancheVoiceStaging(
  variant: CodevalancheVoiceModelVariant,
  paths: CodevalancheVoiceModelStorePaths,
  observedSha256: string,
  expectedSha256: string,
  state: CodevalancheVoiceInstallJobState,
): Promise<CodevalancheVoiceInstalledModel> {
  if (observedSha256 !== expectedSha256) {
    await rm(paths.stagingDir, { recursive: true, force: true }).catch(() => undefined)
    throw new CodevalancheVoiceInstallError(
      "digest-mismatch",
      `The downloaded ${variant.file} does not match the checksum Codevalanche has for it, so it was deleted rather than installed.`,
    )
  }
  const staged = await lstatOrNull(paths.stagingArtifactPath)
  if (!staged?.isFile() || staged.isSymbolicLink() || staged.size !== variant.sizeBytes) {
    throw new CodevalancheVoiceInstallError(
      "staging-invalid",
      `The staged ${variant.file} is not the size the catalog declares, so it was not installed.`,
    )
  }

  const receipt: CodevalancheVoiceModelReceipt = {
    format: CODEVALANCHE_VOICE_RECEIPT_FORMAT,
    modelId: variant.id,
    repo: variant.repo,
    file: variant.file,
    sizeBytes: variant.sizeBytes,
    sha256: expectedSha256,
    installedAt: new Date().toISOString(),
  }
  await writeCodevalancheVoiceJsonDurable(paths.stagingReceiptPath, receipt)
  if (await lstatOrNull(paths.modelDir)) {
    throw new CodevalancheVoiceInstallError(
      "artifact-invalid",
      `${paths.modelDir} already exists, so the freshly verified download was not promoted over it.`,
    )
  }
  await mkdir(path.dirname(paths.modelDir), { recursive: true })
  await moveEntry(paths.stagingDir, paths.modelDir)

  state.phase = "installed"
  state.receivedBytes = variant.sizeBytes
  state.totalBytes = variant.sizeBytes
  state.resumable = false
  return { modelId: receipt.modelId, sizeBytes: receipt.sizeBytes, installedAt: receipt.installedAt }
}

/** The catalog-bound entry point. Refuses an id the catalog does not name. */
export async function installCodevalancheVoiceModel(
  modelId: string,
  dependencies: CodevalancheVoiceEngineInstallDependencies = {},
): Promise<CodevalancheVoiceInstalledModel> {
  const variant = findCodevalancheVoiceModelVariant(modelId)
  if (!variant) {
    throw new CodevalancheVoiceInstallError("unknown-model", `Codevalanche has no speech engine called "${modelId}".`)
  }
  return downloadCodevalancheVoiceModel(variant, dependencies)
}

/**
 * Stops an in-flight download.
 *
 * Returns false when there is nothing running rather than pretending to have
 * stopped something: a surface that shows "canceled" for a transfer that is
 * still writing to disk is lying to the user about where their bandwidth is
 * going.
 */
export function cancelCodevalancheVoiceModelInstall(modelId: string): boolean {
  const state = getCodevalancheVoiceInstallJobs().get(modelId)
  if (!state || !state.controller) return false
  state.intent = "cancel"
  state.controller.abort()
  return true
}

/**
 * Deletes an installation, and the partial download beside it.
 *
 * Refuses while the same model is downloading — removing files a transfer is
 * writing into produces a promotion onto a directory that vanished halfway
 * through, and the resulting state is neither installed nor absent.
 */
export async function removeCodevalancheVoiceModel(
  modelId: string,
  dependencies: CodevalancheVoiceEngineInstallDependencies = {},
): Promise<void> {
  const variant = findCodevalancheVoiceModelVariant(modelId)
  if (!variant) {
    // Catalog-bound on purpose: without this, a caller could name any directory
    // under the store root and have it recursively deleted.
    throw new CodevalancheVoiceInstallError("unknown-model", `Codevalanche has no speech engine called "${modelId}".`)
  }
  return removeCodevalancheVoiceModelVariant(variant, dependencies)
}

/**
 * The removal core, taking the variant so the destructive path can be exercised
 * against bytes a test wrote. `removeCodevalancheVoiceModel` is the catalog-bound
 * door and remains the only way a request from outside this process reaches it.
 */
export async function removeCodevalancheVoiceModelVariant(
  variant: CodevalancheVoiceModelVariant,
  dependencies: CodevalancheVoiceEngineInstallDependencies = {},
): Promise<void> {
  const env = dependencies.env ?? getEnvironment()
  const modelId = variant.id
  const jobs = getCodevalancheVoiceInstallJobs()
  const state = jobs.get(modelId)
  if (state && (state.phase === "queued" || state.phase === "downloading" || state.phase === "verifying")) {
    throw new CodevalancheVoiceInstallError(
      "install-busy",
      `${variant.label} is downloading right now. Cancel the download before removing it.`,
    )
  }

  const paths = resolveCodevalancheVoiceModelPaths(variant, env)
  const installed = await lstatOrNull(paths.modelDir)
  const staged = await lstatOrNull(paths.stagingDir)
  if (!installed && !staged) {
    throw new CodevalancheVoiceInstallError("not-installed", `${variant.label} is not installed.`)
  }

  const release = (dependencies.acquireModelLock ?? acquireCodevalancheVoiceModelLock)(paths.lockPath)
  try {
    await rm(paths.modelDir, { recursive: true, force: true })
    await rm(paths.stagingDir, { recursive: true, force: true })
  } finally {
    release()
  }
  jobs.delete(modelId)
}

/**
 * How much of the store one variant occupies right now, installed or staged.
 * Read-only and never throws: it exists so a Settings panel can say "412 MB of
 * 574 MB downloaded" after a restart, when no in-memory job survives.
 */
export async function measureCodevalancheVoiceModelFootprintBytes(
  variant: CodevalancheVoiceModelVariant,
  env: NodeJS.ProcessEnv = getEnvironment(),
): Promise<{ readonly installedBytes: number; readonly stagedBytes: number }> {
  try {
    const paths = resolveCodevalancheVoiceModelPaths(variant, env)
    const installed = await lstatOrNull(paths.artifactPath)
    const staged = await lstatOrNull(paths.stagingArtifactPath)
    return {
      installedBytes: installed?.isFile() && !installed.isSymbolicLink() ? installed.size : 0,
      stagedBytes: staged?.isFile() && !staged.isSymbolicLink() ? staged.size : 0,
    }
  } catch {
    return { installedBytes: 0, stagedBytes: 0 }
  }
}
