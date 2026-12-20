import { resolveCodevalancheManagedLocalEnginePaths } from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import { checkCodevalancheDesktopLocalAiDownloadSpace } from "./codevalancheDesktopLocalAiStoreUsage.ts"
import type { CodevalancheDesktopLocalAiCatalogModel } from "../codevalancheDesktopLocalAiCatalog.ts"
import { isCodevalancheDesktopLocalAiDiskFullError } from "./codevalancheDesktopLocalAiDiskFull.ts"
import {
  fetchCodevalancheLocalEnginePullStream,
  summarizeCodevalancheLocalEngineHttpPayload,
} from "./codevalancheDesktopLocalAiEngineClient.ts"

export const LOCAL_AI_JOB_TTL_MS = 10 * 60 * 1000

type CodevalancheDesktopLocalAiPullStreamFetcher = typeof fetchCodevalancheLocalEnginePullStream

export type CodevalancheDesktopLocalAiInstallJobStatus =
  | "queued"
  | "running"
  | "paused"
  | "succeeded"
  | "failed"
  | "canceled"

export type CodevalancheDesktopLocalAiInstallJob = {
  id: string
  action: "pull" | "update"
  modelId: string
  modelTag: string
  label: string
  status: CodevalancheDesktopLocalAiInstallJobStatus
  percent: number | null
  completedBytes: number | null
  totalBytes: number | null
  speedBytesPerSec: number | null
  etaSeconds: number | null
  resumable: boolean
  message: string
  error: string | null
  startedAt: string
  updatedAt: string
  finishedAt: string | null
  // Internal sampling state for speed/ETA; not part of the serialized contract,
  // but kept on the record so it survives between progress ticks.
  sampleAt: number | null
  sampleBytes: number | null
  // Internal attempt guard. A retry/resume reuses the visible job card, but old
  // stream readers must not be able to write into the new attempt.
  runToken: string
  // Internal (defect 4, 3 Dec 2026): what the failure's own code said, when it
  // had one. "transient_network" and "terminal" decide the auto-retry before
  // any sentence is read; absent, the sentence still decides.
  errorClass?: CodevalancheDesktopLocalAiJobErrorClass | null
}

type CodevalancheDesktopLocalAiJobErrorClass = "transient_network" | "terminal"

const LOCAL_AI_NETWORK_ERROR_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CLOSED",
])

/** The class a thrown failure's own code gives it, or null when it has none. */
function classifyCodevalancheDesktopLocalAiJobError(error: unknown): CodevalancheDesktopLocalAiJobErrorClass | null {
  if (!error || typeof error !== "object") return null
  const codes = [(error as { code?: unknown }).code, ((error as { cause?: unknown }).cause as { code?: unknown } | null | undefined)?.code]
    .filter((code): code is string => typeof code === "string" && code.length > 0)
  if (codes.length === 0) return null
  return codes.some((code) => LOCAL_AI_NETWORK_ERROR_CODES.has(code.toUpperCase())) ? "transient_network" : "terminal"
}

export type CodevalancheDesktopLocalAiInstallJobClient = Omit<
  CodevalancheDesktopLocalAiInstallJob,
  "sampleAt" | "sampleBytes" | "runToken" | "errorClass"
>

const localAiJobsGlobal = globalThis as typeof globalThis & {
  __codevalancheDesktopLocalAiJobs?: Map<string, CodevalancheDesktopLocalAiInstallJob>
  __codevalancheDesktopLocalAiRunTokenCounter?: number
  __codevalancheDesktopLocalAiAutoRetry?: Map<string, CodevalancheDesktopLocalAiAutoRetryState>
}

/**
 * Automatic retry for downloads that died of a TRANSIENT network cause: the
 * job flips back to "queued" with an honest countdown message and re-runs by
 * itself, resuming from the bytes the store already staged. Attempt state is
 * deliberately internal (never serialized): the client contract is unchanged,
 * and a user's own Pause/Cancel/Resume always wins — every terminal or manual
 * transition clears the pending timer, and a fired timer re-checks the run
 * token so it can never hijack an attempt the user restarted manually.
 */
type CodevalancheDesktopLocalAiAutoRetryState = {
  attempts: number
  timer: unknown
  expectedRunToken: string
  /** The canceler of the scheduler that CREATED the timer — a clear from any
   * call site must use it, or an injected timer would leak past a pause. */
  cancel: (timer: unknown) => void
}

export type CodevalancheDesktopLocalAiAutoRetryDeps = {
  schedule?: (callback: () => void, delayMs: number) => unknown
  cancel?: (timer: unknown) => void
  delaysMs?: readonly number[]
}

const CODEVALANCHE_LOCAL_AI_AUTO_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000]

function getCodevalancheDesktopLocalAiAutoRetryStore(): Map<string, CodevalancheDesktopLocalAiAutoRetryState> {
  if (!localAiJobsGlobal.__codevalancheDesktopLocalAiAutoRetry) {
    localAiJobsGlobal.__codevalancheDesktopLocalAiAutoRetry = new Map()
  }
  return localAiJobsGlobal.__codevalancheDesktopLocalAiAutoRetry
}

export function clearCodevalancheDesktopLocalAiAutoRetry(jobId: string): void {
  const registry = getCodevalancheDesktopLocalAiAutoRetryStore()
  const state = registry.get(jobId)
  if (!state) return
  registry.delete(jobId)
  if (state.timer !== null && state.timer !== undefined) {
    state.cancel(state.timer)
  }
}

/**
 * Narrow on purpose: only messages that read as a lost/failing CONNECTION
 * qualify. Disk space, consent, digest and engine-refusal errors must keep
 * their terminal "failed" so the user sees the real cause and the real fix.
 */
export function isCodevalancheDesktopLocalAiTransientNetworkError(message: string): boolean {
  if (!message) return false
  // F-05 — a full disk is terminal no matter how the sentence is worded. The
  // shared detector also recognizes the typed `disk_full` code, Windows
  // `(os error 112)` and `ENOSPC`, none of which the substrings below matched;
  // an out-of-space write reported with socket-shaped wording was auto-retried.
  if (isCodevalancheDesktopLocalAiDiskFullError(message)) return false
  if (/disk space|no space|consent|refus|denied|checksum|digest|mismatch|unknown model/i.test(message)) {
    return false
  }
  return /\b(fetch failed|network|socket hang up|socket|econn\w*|enotfound|eai_again|etimedout|timed? ?out|offline|disconnected|und_err_\w*)\b/i.test(message)
}

export function getCodevalancheDesktopLocalAiJobsStore(): Map<string, CodevalancheDesktopLocalAiInstallJob> {
  if (!localAiJobsGlobal.__codevalancheDesktopLocalAiJobs) {
    localAiJobsGlobal.__codevalancheDesktopLocalAiJobs = new Map()
  }
  return localAiJobsGlobal.__codevalancheDesktopLocalAiJobs
}

export function serializeCodevalancheDesktopLocalAiJob(
  job: CodevalancheDesktopLocalAiInstallJob,
): CodevalancheDesktopLocalAiInstallJobClient {
  const { sampleAt: _sampleAt, sampleBytes: _sampleBytes, runToken: _runToken, errorClass: _errorClass, ...client } = job
  return client
}

export function listCodevalancheDesktopLocalAiJobs(): CodevalancheDesktopLocalAiInstallJobClient[] {
  const store = getCodevalancheDesktopLocalAiJobsStore()
  const now = Date.now()
  for (const [id, job] of store) {
    if (
      job.finishedAt &&
      now - Date.parse(job.finishedAt) > LOCAL_AI_JOB_TTL_MS
    ) {
      store.delete(id)
    }
  }
  return [...store.values()]
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .map(serializeCodevalancheDesktopLocalAiJob)
}

export function findCodevalancheDesktopLocalAiJobByModelId(
  modelId: string,
): CodevalancheDesktopLocalAiInstallJob | null {
  return [...getCodevalancheDesktopLocalAiJobsStore().values()].find((job) => job.modelId === modelId) ?? null
}

export function startCodevalancheDesktopLocalAiInstallJob(input: {
  action: "pull" | "update"
  model: CodevalancheDesktopLocalAiCatalogModel
  timeoutMs: number
  runJob?: (jobId: string, timeoutMs: number, runToken: string) => void | Promise<void>
}): CodevalancheDesktopLocalAiInstallJob {
  const store = getCodevalancheDesktopLocalAiJobsStore()
  const existingForModel = findCodevalancheDesktopLocalAiJobByModelId(input.model.modelId)
  const runJob = input.runJob ?? runCodevalancheDesktopLocalAiInstallJob
  const runToken = createCodevalancheDesktopLocalAiRunToken()
  if (existingForModel && (existingForModel.status === "queued" || existingForModel.status === "running")) {
    return existingForModel
  }

  const launch = (job: CodevalancheDesktopLocalAiInstallJob) => {
    const artifact = input.model.gguf
    const issue = artifact ? checkCodevalancheDesktopLocalAiDownloadSpace({
      root: resolveCodevalancheManagedLocalEnginePaths().modelStoreRoot,
      id: input.model.id,
      sha256: artifact.sha256,
      sizeBytes: artifact.sizeBytes,
    }) : null
    if (issue) {
      finishCodevalancheDesktopLocalAiJob(job.id, { status: "failed", message: "Download could not start", error: issue }, runToken)
      return store.get(job.id)!
    }
    void runJob(job.id, input.timeoutMs, runToken)
    return job
  }

  const now = new Date().toISOString()
  // Reuse the card for a paused/failed/canceled model so resume/retry continues in place.
  if (existingForModel) {
    // A manual resume/retry supersedes any pending automatic retry: fresh
    // attempts budget, and the old timer can never hijack the new run token.
    clearCodevalancheDesktopLocalAiAutoRetry(existingForModel.id)
    const resumed: CodevalancheDesktopLocalAiInstallJob = {
      ...existingForModel,
      ...(existingForModel.status === "succeeded"
        ? { percent: null, completedBytes: null, totalBytes: null }
        : {}),
      action: input.action,
      status: "queued",
      message: existingForModel.completedBytes ? "Resuming" : "Queued",
      error: null,
      speedBytesPerSec: null,
      etaSeconds: null,
      updatedAt: now,
      finishedAt: null,
      sampleAt: null,
      sampleBytes: null,
      runToken,
    }
    store.set(resumed.id, resumed)
    return launch(resumed)
  }

  const job: CodevalancheDesktopLocalAiInstallJob = {
    id: `local_ai_${input.model.id}_${Date.now().toString(36)}`,
    action: input.action,
    modelId: input.model.modelId,
    modelTag: input.model.tag,
    label: input.model.label,
    status: "queued",
    percent: null,
    completedBytes: null,
    totalBytes: null,
    speedBytesPerSec: null,
    etaSeconds: null,
    resumable: true,
    message: "Queued",
    error: null,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    sampleAt: null,
    sampleBytes: null,
    runToken,
  }
  store.set(job.id, job)
  return launch(job)
}

export async function runCodevalancheDesktopLocalAiInstallJob(
  jobId: string,
  timeoutMs: number,
  runToken?: string,
  pullStreamFetcher: CodevalancheDesktopLocalAiPullStreamFetcher = fetchCodevalancheLocalEnginePullStream,
  retryDeps?: CodevalancheDesktopLocalAiAutoRetryDeps,
): Promise<void> {
  const store = getCodevalancheDesktopLocalAiJobsStore()
  const job = store.get(jobId)
  if (!job) return
  const expectedRunToken = runToken ?? job.runToken
  if (job.runToken !== expectedRunToken) return
  updateCodevalancheDesktopLocalAiJob(jobId, {
    status: "running",
    message: "Starting download",
  }, expectedRunToken)

  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await pullStreamFetcher(job.modelTag, controller.signal)

    if (!response.ok) {
      const text = await response.text().catch(() => "")
      finishCodevalancheDesktopLocalAiJob(jobId, {
        status: "failed",
        message: "Download failed",
        error: `Local model download failed with HTTP ${response.status}: ${summarizeCodevalancheLocalEngineHttpPayload(text)}`,
      }, expectedRunToken)
      return
    }

    if (!response.body) {
      finishCodevalancheDesktopLocalAiJob(jobId, {
        status: "failed",
        message: "Download failed",
        error: "Local model download did not expose progress.",
      }, expectedRunToken)
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let sawSuccess = false
    const onSuccess = () => { sawSuccess = true }
    for (;;) {
      const read = await reader.read()
      if (read.done) break
      buffer += decoder.decode(read.value, { stream: true })
      buffer = processCodevalancheDesktopLocalAiProgressBuffer(jobId, buffer, expectedRunToken, onSuccess)
    }
    buffer += decoder.decode()
    processCodevalancheDesktopLocalAiProgressBuffer(jobId, `${buffer}\n`, expectedRunToken, onSuccess)

    // Only auto-complete if the stream ended while still running. A paused,
    // canceled, or failed status was already set from a progress line.
    const latest = store.get(jobId)
    if (latest && latest.runToken === expectedRunToken && (latest.status === "running" || latest.status === "queued")) {
      finishCodevalancheDesktopLocalAiJob(jobId, {
        status: sawSuccess ? "succeeded" : "failed",
        ...(sawSuccess ? { percent: 100 } : {}),
        message: sawSuccess ? "Installed" : "Download interrupted",
        error: sawSuccess ? null : "Download ended before verification was confirmed. Resume or retry the download.",
      }, expectedRunToken)
    }
  } catch (error) {
    const latest = store.get(jobId)
    // A pause/cancel may surface as an aborted fetch; don't report it as a failure.
    if (!latest || latest.runToken !== expectedRunToken) {
      return
    }
    if (latest.status !== "running" && latest.status !== "queued") {
      return
    }
    finishCodevalancheDesktopLocalAiJob(jobId, {
      status: "failed",
      message: "Download failed",
      error: error instanceof Error ? error.message : "Local model download failed.",
      errorClass: classifyCodevalancheDesktopLocalAiJobError(error),
    }, expectedRunToken)
  } finally {
    clearTimeout(timeoutHandle)
    // ONE consolidation point for every exit path: if this attempt settled as
    // a transient-network failure, flip it back to queued and schedule the
    // next attempt; every other outcome leaves the job exactly as it settled.
    maybeScheduleCodevalancheDesktopLocalAiAutoRetry({
      jobId,
      timeoutMs,
      failedRunToken: expectedRunToken,
      pullStreamFetcher,
      ...(retryDeps ? { retryDeps } : {}),
    })
  }
}

function maybeScheduleCodevalancheDesktopLocalAiAutoRetry(input: {
  jobId: string
  timeoutMs: number
  failedRunToken: string
  pullStreamFetcher: CodevalancheDesktopLocalAiPullStreamFetcher
  retryDeps?: CodevalancheDesktopLocalAiAutoRetryDeps
}): void {
  const store = getCodevalancheDesktopLocalAiJobsStore()
  const job = store.get(input.jobId)
  if (!job) return
  if (job.runToken !== input.failedRunToken) return
  if (job.status !== "failed") return
  if (!job.error) return
  const transient = job.errorClass
    ? job.errorClass === "transient_network" && !isCodevalancheDesktopLocalAiDiskFullError(job.error)
    : isCodevalancheDesktopLocalAiTransientNetworkError(job.error)
  if (!transient) return

  const registry = getCodevalancheDesktopLocalAiAutoRetryStore()
  const delays = input.retryDeps?.delaysMs ?? CODEVALANCHE_LOCAL_AI_AUTO_RETRY_DELAYS_MS
  const attempts = registry.get(input.jobId)?.attempts ?? 0
  if (attempts >= delays.length) {
    registry.delete(input.jobId)
    return
  }

  const delayMs = delays[attempts] ?? delays[delays.length - 1] ?? 5_000
  const attemptNumber = attempts + 1
  updateCodevalancheDesktopLocalAiJob(input.jobId, {
    status: "queued",
    message: `Connection lost — retrying in ${Math.round(delayMs / 1000)}s (attempt ${attemptNumber} of ${delays.length})`,
    error: null,
    errorClass: null,
    finishedAt: null,
    speedBytesPerSec: null,
    etaSeconds: null,
    sampleAt: null,
    sampleBytes: null,
  }, input.failedRunToken)

  const schedule = input.retryDeps?.schedule ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const cancel = input.retryDeps?.cancel
    ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const state: CodevalancheDesktopLocalAiAutoRetryState = {
    attempts: attemptNumber,
    timer: null,
    expectedRunToken: input.failedRunToken,
    cancel,
  }
  state.timer = schedule(() => {
    state.timer = null
    const current = getCodevalancheDesktopLocalAiJobsStore().get(input.jobId)
    const entry = getCodevalancheDesktopLocalAiAutoRetryStore().get(input.jobId)
    // The retry fires only into the exact waiting state it scheduled: any
    // manual resume (new token), pause, cancel or removal makes it a no-op.
    if (!current || !entry || entry !== state) return
    if (current.status !== "queued") return
    if (current.runToken !== state.expectedRunToken) return
    const nextRunToken = createCodevalancheDesktopLocalAiRunToken()
    getCodevalancheDesktopLocalAiJobsStore().set(input.jobId, {
      ...current,
      runToken: nextRunToken,
      message: current.completedBytes ? "Resuming" : "Queued",
      updatedAt: new Date().toISOString(),
    })
    void runCodevalancheDesktopLocalAiInstallJob(
      input.jobId,
      input.timeoutMs,
      nextRunToken,
      input.pullStreamFetcher,
      input.retryDeps,
    )
  }, delayMs)
  registry.set(input.jobId, state)
}

export function processCodevalancheDesktopLocalAiProgressBuffer(
  jobId: string,
  buffer: string,
  runToken?: string,
  onSuccess?: () => void,
): string {
  let nextBuffer = buffer
  for (;;) {
    const newlineIndex = nextBuffer.indexOf("\n")
    if (newlineIndex < 0) return nextBuffer
    const line = nextBuffer.slice(0, newlineIndex).trim()
    nextBuffer = nextBuffer.slice(newlineIndex + 1)
    if (line) applyCodevalancheDesktopLocalAiProgressLine(jobId, line, runToken, onSuccess)
  }
}

export function applyCodevalancheDesktopLocalAiProgressLine(
  jobId: string,
  line: string,
  runToken?: string,
  onSuccess?: () => void,
): void {
  const active = getCodevalancheDesktopLocalAiJobsStore().get(jobId)
  if (!active || (active.status !== "queued" && active.status !== "running")) return
  if (runToken && active.runToken !== runToken) {
    return
  }
  try {
    const payload = JSON.parse(line) as {
      status?: unknown
      completed?: unknown
      total?: unknown
      error?: unknown
    }
    if (typeof payload.error === "string" && payload.error.trim()) {
      finishCodevalancheDesktopLocalAiJob(jobId, {
        status: "failed",
        message: "Download failed",
        error: payload.error.trim(),
      }, runToken)
      return
    }

    const statusText = typeof payload.status === "string" ? payload.status.trim() : ""

    if (statusText === "paused") {
      updateCodevalancheDesktopLocalAiJob(jobId, {
        status: "paused",
        message: "Paused",
        speedBytesPerSec: null,
        etaSeconds: null,
        sampleAt: null,
        sampleBytes: null,
      }, runToken)
      return
    }
    if (statusText === "canceled") {
      finishCodevalancheDesktopLocalAiJob(jobId, {
        status: "canceled",
        message: "Canceled",
        error: null,
        percent: null,
        completedBytes: null,
        totalBytes: null,
      }, runToken)
      return
    }
    if (statusText === "success") {
      // The engine emits this only after verified publication. EOF alone is not success.
      onSuccess?.()
      return
    }

    const completed = typeof payload.completed === "number" && Number.isFinite(payload.completed) && payload.completed >= 0 ? payload.completed : null
    const total = typeof payload.total === "number" && Number.isFinite(payload.total) && payload.total > 0 ? payload.total : null
    const observedPercent = completed !== null && total && total > 0
      ? Math.max(0, Math.min(99, Math.round((completed / total) * 100)))
      : null

    const store = getCodevalancheDesktopLocalAiJobsStore()
    const current = store.get(jobId)
    const percent = observedPercent === null
      ? current?.percent ?? null
      : Math.max(current?.percent ?? 0, observedPercent)
    let speedBytesPerSec = current?.speedBytesPerSec ?? null
    let etaSeconds = current?.etaSeconds ?? null
    let sampleAt = current?.sampleAt ?? null
    let sampleBytes = current?.sampleBytes ?? null
    const now = Date.now()
    if (completed !== null) {
      if (sampleAt !== null && sampleBytes !== null && now > sampleAt) {
        const deltaBytes = completed - sampleBytes
        const deltaSeconds = (now - sampleAt) / 1000
        if (deltaBytes > 0 && deltaSeconds >= 0.5) {
          const instantSpeed = deltaBytes / deltaSeconds
          // Smooth the rate so the readout doesn't jitter between ticks.
          speedBytesPerSec = speedBytesPerSec === null
            ? instantSpeed
            : speedBytesPerSec * 0.6 + instantSpeed * 0.4
          etaSeconds = total && total > completed && speedBytesPerSec > 0
            ? Math.round((total - completed) / speedBytesPerSec)
            : null
          sampleAt = now
          sampleBytes = completed
        }
      } else {
        sampleAt = now
        sampleBytes = completed
      }
    }

    updateCodevalancheDesktopLocalAiJob(jobId, {
      status: "running",
      message: statusText || "Downloading",
      completedBytes: completed === null
        ? current?.completedBytes ?? null
        : Math.max(current?.completedBytes ?? 0, total ? Math.min(total, completed) : completed),
      totalBytes: total ?? current?.totalBytes ?? null,
      percent,
      speedBytesPerSec: speedBytesPerSec === null ? null : Math.round(speedBytesPerSec),
      etaSeconds,
      sampleAt,
      sampleBytes,
    }, runToken)
  } catch {
    updateCodevalancheDesktopLocalAiJob(jobId, {
      status: "running",
      message: "Downloading",
    }, runToken)
  }
}

export function updateCodevalancheDesktopLocalAiJob(
  jobId: string,
  patch: Partial<Omit<CodevalancheDesktopLocalAiInstallJob, "id" | "modelId" | "modelTag" | "label" | "startedAt" | "runToken">>,
  runToken?: string,
): void {
  const store = getCodevalancheDesktopLocalAiJobsStore()
  const current = store.get(jobId)
  if (!current) return
  if (runToken && current.runToken !== runToken) return
  // A pause always beats a pending automatic retry — the user chose to stop.
  if (patch.status === "paused") {
    clearCodevalancheDesktopLocalAiAutoRetry(jobId)
  }
  store.set(jobId, {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  })
}

export function finishCodevalancheDesktopLocalAiJob(
  jobId: string,
  patch: Pick<CodevalancheDesktopLocalAiInstallJob, "status" | "message" | "error"> &
    Partial<Pick<CodevalancheDesktopLocalAiInstallJob, "percent" | "completedBytes" | "totalBytes" | "errorClass">>,
  runToken?: string,
): void {
  const store = getCodevalancheDesktopLocalAiJobsStore()
  const current = store.get(jobId)
  if (!current) return
  if (runToken && current.runToken !== runToken) return
  // Success and cancel end the retry story; a failure must NOT clear the
  // attempts ledger, or the consolidation pass would reset it every round
  // and retry forever.
  if (patch.status === "succeeded" || patch.status === "canceled") {
    clearCodevalancheDesktopLocalAiAutoRetry(jobId)
  }
  const now = new Date().toISOString()
  store.set(jobId, {
    ...current,
    ...patch,
    // Each settlement says its own class; an earlier attempt's never carries over.
    errorClass: patch.errorClass ?? null,
    updatedAt: now,
    finishedAt: now,
  })
}

function createCodevalancheDesktopLocalAiRunToken(): string {
  localAiJobsGlobal.__codevalancheDesktopLocalAiRunTokenCounter =
    (localAiJobsGlobal.__codevalancheDesktopLocalAiRunTokenCounter ?? 0) + 1
  return `${Date.now().toString(36)}_${localAiJobsGlobal.__codevalancheDesktopLocalAiRunTokenCounter.toString(36)}`
}
