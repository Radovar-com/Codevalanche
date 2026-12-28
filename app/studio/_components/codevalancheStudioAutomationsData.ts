import { automationInputs, type AutomationBody } from "../../../lib/generated/contracts/workspace-routes/automation-reads.ts"
import {
  readAutomationCancelled, readAutomationDeleted, readAutomationRetried, readAutomationSaved, readAutomationStarted, readAutomationWrite,
  readAutomationHealth, readAutomationHistory, readAutomationList, readAutomationOwnership,
} from "../../../lib/desktop/readAutomationReplies.ts"
import { AUTOMATION_OWNERSHIP_PROJECTS } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import type {
  CodevalancheDesktopAutomation,
  CodevalancheDesktopAutomationCooldownPolicy,
  CodevalancheDesktopAutomationMisfirePolicy,
  CodevalancheDesktopAutomationNativeSkipReason,
  CodevalancheDesktopAutomationOccurrenceEntry,
  CodevalancheDesktopAutomationRetryPolicy,
  CodevalancheDesktopAutomationRetryStrategy,
  CodevalancheDesktopAutomationRun,
  CodevalancheDesktopAutomationRunOutcome,
  CodevalancheDesktopAutomationSkipReason,
  CodevalancheDesktopAutomationTrigger,
} from "@/lib/desktop/codevalancheDesktopAutomationTypes.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { AutomationEvidenceDiagnostic } from "../../../lib/desktop/codevalancheDesktopAutomationEvidenceDiagnostics.ts"
import { describeCodevalancheAgentFailure } from "../../../lib/agent/codevalancheAgentErrorPresentation.ts"
import { studioRequest, type StudioRequestInit } from "../../../lib/client-runtime/studioRequest.ts"
import { backgroundDemandHeaders, backgroundRetryMs } from "../../../lib/client-runtime/backgroundDemand.ts"
import { getStateNotificationClient } from "../../../lib/desktop/notifications/stateNotificationClient.ts"
import {
  readBrowserVisibilitySource,
  scheduleCancellableBrowserTimeout,
  type BrowserTimerRuntime,
  type BrowserVisibilitySource,
} from "../../../lib/ui/browserTimer.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// The refusals the native automation owner can answer a cancel or a retry with.
// Listing them here makes a refusal the UI has no words for a typecheck failure
// rather than a raw error code shown to the user.
type CodevalancheStudioAutomationCancelRefusal = "run_not_running" | "stale_run_id" | "run_already_finished"
type CodevalancheStudioAutomationRetryRefusal =
  | "run_not_found"
  | "run_still_running"
  | "outcome_not_retryable"
  | "captured_definition_unavailable"
  | "previous_run_running"
  | "automation_disabled"
  | "automation_not_found"
  | "automation_changed"

export type CodevalancheStudioAutomationListItem = {
  automation: CodevalancheDesktopAutomation
  scheduleLabel: string
  nextRunAt: string | null
  running: boolean
  /** Native delivery waiting for the coordinator's idle-only admission. */
  admissionPending?: boolean
  /** Custody is retained while the automation's result cannot be verified. */
  recoveryUnconfirmed?: boolean
  runningRunId: string | null
  cancelRequested: boolean
  lastRun: CodevalancheDesktopAutomationRun | null
  currentAttempt: number
  pendingRetry: { runId: string; attempt: number; at: string } | null
  retryAttemptsExhausted: boolean
  cooldownUntil: string | null
  schedulerError?: { code: string; at: string } | null
  evidenceErrors?: readonly AutomationEvidenceDiagnostic[]
}

export type CodevalancheStudioAutomationsList = {
  ok: boolean
  error?: string
  workspaceRoot?: string
  timeZone?: string
  items: CodevalancheStudioAutomationListItem[]
  /** At least one saved automation could not be read and is missing from `items`. */
  incomplete?: boolean
  /**
   * The scheduler's heartbeat, answered beside the list so an open dialog
   * costs one request per refresh instead of two (Q39).
   */
  health?: CodevalancheStudioAutomationSchedulerHealth | null
}

export type CodevalancheStudioAutomationSchedulerHealth = {
  schedulerAlive: boolean
  lastTickAt: string | null
  lastTickFired: number
  lastTickSkipped: number
  lastTickError?: { code: string; at: string; resumeAt?: string } | null
  automationErrors?: readonly { automationId: string; workspaceRoot: string; code: string; at: string }[]
  evidenceErrors?: readonly AutomationEvidenceDiagnostic[]
  runningCount: number
  /** The runs in flight right now, across every project. */
  runningRunIds?: readonly string[]
}

/** The three facts the sidebar needs from one run to know who owns a thread. */
export type CodevalancheStudioAutomationRunOwnershipRow = {
  automationId: string
  conversationId?: string
  kind?: "agent" | "thread_retention"
}

export type CodevalancheStudioAutomationDraftPayload = {
  nativePermission?: import("../../../lib/ai/codevalancheNativePermission.ts").CodevalancheNativePermission | null
  workspaceRoot: string
  /** The project the automation belongs to (see `projectBody`). */
  workspaceId?: string | null
  name: string
  description?: string
  instructions: string
  stopCondition?: string | null
  watchFile?: string | null
  trigger: CodevalancheDesktopAutomationTrigger
  modelId: string
  connectionId: string
  harnessId?: string | null
  reasoningEffort?: string | null
  enabled?: boolean
  retryPolicy?: CodevalancheDesktopAutomationRetryPolicy
  misfirePolicy?: CodevalancheDesktopAutomationMisfirePolicy
  cooldown?: CodevalancheDesktopAutomationCooldownPolicy
}

// A request that never reached the app (the window lost its connection to the
// local server) is a refusal like any other, not an exception: before, a Save
// that failed that way rejected inside the click handler and the form simply
// stayed put with nothing said. Delete, Stop and Retry did the same until
// they moved onto `automationRequest`.
const CODEVALANCHE_STUDIO_AUTOMATION_UNREACHABLE = "automation_request_unreachable"

/**
 * Every automations write: the server's receipt once its shape and target are
 * the asked ones, the server's own refusal code, `invalid_response_<status>`
 * when it answered without JSON, or the unreachable code. It never throws.
 *
 * A write (save, run, stop, retry, delete) waits for the server: one that
 * timed out on screen may still have happened, and "failed" would then be a
 * false sentence. Reads keep studioRequest's 15 s limit.
 */
async function automationRequest<T extends { ok: true }>(
  url: string,
  init: StudioRequestInit,
  decode: (body: unknown) => T | undefined,
) {
  const result = await studioRequest(url, init)
  if (!result.ok && result.failure !== "http" && result.failure !== "invalid_json") {
    return { ok: false as const, error: CODEVALANCHE_STUDIO_AUTOMATION_UNREACHABLE }
  }
  return readAutomationWrite(result, decode)
}

/** A write waits for the engine's own answer: giving up early would not undo it. */
const waitForAnswer = { timeoutMs: null } as const

const automationWrite = <K extends keyof AutomationBody>(operation: K, json: AutomationBody[K]): StudioRequestInit => ({
  method: automationInputs[operation].method,
  json,
  ...waitForAnswer,
})

/**
 * The project an automation belongs to, beside its folder (ui-1141, 9 Nov
 * 2026): several projects may share one folder and each works by its own id,
 * so every request names its project when the caller knows it. Without it the
 * desktop resolves the folder alone, as before.
 */
type CodevalancheStudioAutomationProject = { workspaceId?: string | null }
const projectBody = (input: CodevalancheStudioAutomationProject, keys: typeof automationInputs.Edit.keys) => ({
  ...(input.workspaceId?.trim() ? { [keys.PROJECT]: input.workspaceId.trim() } : {}),
})
const projectQuery = (input: CodevalancheStudioAutomationProject & { workspaceRoot: string }, keys: typeof automationInputs.List.keys) =>
  `${keys.ROOT}=${encodeURIComponent(input.workspaceRoot)}` +
  (input.workspaceId?.trim() ? `&${keys.PROJECT}=${encodeURIComponent(input.workspaceId.trim())}` : "")

const automationUrl = (path: string, query: string | URLSearchParams) => path + "?" + query.toString()

export async function fetchCodevalancheStudioAutomations(input: CodevalancheStudioAutomationProject & {
  workspaceRoot: string
  signal?: AbortSignal
}): Promise<CodevalancheStudioAutomationsList> {
  const result = await studioRequest(
    automationUrl(codevalancheRoutePath(automationInputs.List.path), projectQuery(input, automationInputs.List.keys)),
    { method: automationInputs.List.method, ...(input.signal ? { signal: input.signal } : {}) },
  )
  return readAutomationList(result)
}

/** Both automation surfaces read on native changes and park their fallback while hidden. */
export function observeCodevalancheStudioAutomationList(
  refresh: (signal: AbortSignal) => Promise<unknown>,
  fallbackMs: () => number,
  options: {
    notifications?: Pick<ReturnType<typeof getStateNotificationClient>, "subscribe">
    visibility?: BrowserVisibilitySource | null
    timer?: BrowserTimerRuntime
  } = {},
): () => void {
  const lifetime = new AbortController()
  const notifications = options.notifications ?? getStateNotificationClient()
  const visibility = options.visibility === undefined ? readBrowserVisibilitySource() : options.visibility
  const hidden = () => visibility?.visibilityState === "hidden"
  let cancelFallback: (() => void) | undefined
  let needsFallback = false
  let pending = false
  let reading = false

  function disarm() {
    cancelFallback?.()
    cancelFallback = undefined
  }

  function arm() {
    if (!needsFallback || reading || hidden() || lifetime.signal.aborted || cancelFallback) return
    cancelFallback = scheduleCancellableBrowserTimeout(() => {
      cancelFallback = undefined
      invalidate()
    }, fallbackMs(), options.timer)
  }

  async function read() {
    if (hidden() || lifetime.signal.aborted) {
      pending = false
      return
    }
    if (reading || !pending) return
    pending = false
    reading = true
    disarm()
    try {
      await refresh(lifetime.signal)
    } catch {
      // Keep the last list until the next native change or retry.
    } finally {
      reading = false
      if (pending) void read()
      else arm()
    }
  }

  function invalidate() {
    if (hidden() || lifetime.signal.aborted || pending) return
    pending = true
    queueMicrotask(() => void read())
  }

  const releaseHealth = notifications.subscribe("automation-health", invalidate, ready => {
    needsFallback = !ready
    if (needsFallback) arm()
    else disarm()
  })
  const releaseChanges = notifications.subscribe("automations", invalidate)
  const onVisibility = () => { if (hidden()) disarm(); else invalidate() }
  visibility?.addEventListener("visibilitychange", onVisibility)
  invalidate()
  return () => {
    lifetime.abort()
    disarm()
    releaseHealth()
    releaseChanges()
    visibility?.removeEventListener("visibilitychange", onVisibility)
  }
}

/** Where a read of the list or of a history stands; `error` is the engine's code, empty when none came. */
export type CodevalancheStudioAutomationRead = { phase: "loading" | "ready" } | { phase: "failed"; error: string }

export async function fetchCodevalancheStudioAutomationRuns(input: CodevalancheStudioAutomationProject & {
  workspaceRoot: string
  automationId?: string
  limit?: number
  signal?: AbortSignal
}): Promise<{
  ok: boolean
  error?: string
  runs: CodevalancheDesktopAutomationRun[]
  /** Scheduled occurrences the native authority skipped or deferred (H-L6-04); never runs. */
  occurrences: CodevalancheDesktopAutomationOccurrenceEntry[]
  incomplete?: boolean
}> {
  const { keys } = automationInputs.Runs
  const params = new URLSearchParams({ [keys.ROOT]: input.workspaceRoot })
  if (input.workspaceId?.trim()) params.set(keys.PROJECT, input.workspaceId.trim())
  if (input.automationId) params.set(keys.FILTER, input.automationId)
  if (input.limit) params.set(keys.LIMIT, String(input.limit))
  const result = await studioRequest(automationUrl(codevalancheRoutePath(automationInputs.Runs.path), params), {
    method: automationInputs.Runs.method,
    ...(input.signal ? { signal: input.signal } : {}),
  })
  return readAutomationHistory(result, input)
}

/** One row group of an automation's history: a retry chain, or one occurrence the authority did not start. */
export type CodevalancheStudioAutomationHistoryEntry =
  | { readonly kind: "runs"; readonly key: string; readonly atMs: number; readonly rootRunId: string; readonly attempts: CodevalancheDesktopAutomationRun[] }
  | { readonly kind: "occurrence"; readonly key: string; readonly atMs: number; readonly note: CodevalancheDesktopAutomationOccurrenceEntry }

/**
 * The history list: the run groups (one per root run, attempts oldest first)
 * and one row per skipped or deferred occurrence, newest first, each placed at
 * its own time. A group sits at its newest attempt.
 *
 * Both lists arrive capped. When one of them was cut, nothing older than its
 * oldest loaded entry is shown from the other: a note placed among runs the
 * list never loaded would claim a quiet stretch that was not quiet.
 */
export function buildCodevalancheStudioAutomationHistory(input: {
  groups: readonly { readonly rootRunId: string; readonly attempts: CodevalancheDesktopAutomationRun[] }[]
  occurrences: readonly CodevalancheDesktopAutomationOccurrenceEntry[]
  runsTruncated: boolean
  occurrencesTruncated: boolean
}): CodevalancheStudioAutomationHistoryEntry[] {
  const startedAtMs = (run: CodevalancheDesktopAutomationRun) => Date.parse(run.startedAt)
  const runEntries = input.groups.filter((group) => group.attempts.length > 0).map((group): CodevalancheStudioAutomationHistoryEntry => ({
    kind: "runs", key: `runs:${group.rootRunId}`, atMs: Math.max(...group.attempts.map(startedAtMs)), rootRunId: group.rootRunId, attempts: group.attempts,
  }))
  const noteEntries = input.occurrences.map((note): CodevalancheStudioAutomationHistoryEntry => ({
    kind: "occurrence", key: `occurrence:${note.projectionId}`, atMs: note.scheduledForMs, note,
  }))
  const oldest = (times: number[]) => times.length > 0 ? Math.min(...times) : Number.NEGATIVE_INFINITY
  const cutoffMs = Math.max(
    input.runsTruncated ? oldest(input.groups.flatMap((group) => group.attempts.map(startedAtMs))) : Number.NEGATIVE_INFINITY,
    input.occurrencesTruncated ? oldest(input.occurrences.map((note) => note.scheduledForMs)) : Number.NEGATIVE_INFINITY,
  )
  // Stable: a run group and a note at the same instant keep the run first.
  return [...runEntries, ...noteEntries]
    .filter((entry) => !(entry.atMs < cutoffMs))
    .sort((left, right) => right.atMs - left.atMs)
}

/** "Skipped at 03:30 — <reason>" / "Deferred at 03:30 — <reason>", in the native reason's words. */
export function describeCodevalancheStudioAutomationOccurrenceNote(
  note: CodevalancheDesktopAutomationOccurrenceEntry,
  formatTime: (ms: number) => string,
): string {
  const time = formatTime(note.scheduledForMs)
  const reason = codevalancheStudioAutomationCopy.nativeSkipReason[note.skipReason]
  return note.disposition === "deferred"
    ? studioT("studio.remaining.automation.occurrence.deferred", { time, reason })
    : studioT("studio.remaining.automation.occurrence.skipped", { time, reason })
}

/**
 * The run ledgers of several projects in bounded requests, trimmed to ownership.
 *
 * Each project is named by its id beside its folder and answered by its id
 * (ui-1141): several projects may share one folder, each with its own ledger.
 *
 * The sidebar's legacy-ownership backfill used to ask once per project, so a
 * boot with nine projects showed nine `automations/runs` answers inside half a
 * second (Q39, 2026-09-25). The server still opens each ledger, one after the
 * other; the window spends one connection instead of nine.
 *
 * Per project: the rows, or null when that project could not be read. A
 * failed request is null for every project, and the caller treats null as
 * "no answer" rather than "owns nothing".
 */
export async function fetchCodevalancheStudioAutomationRunOwnership(input: {
  workspaces: readonly { readonly id: string; readonly rootDir: string }[]
  signal?: AbortSignal
}): Promise<ReadonlyMap<string, readonly CodevalancheStudioAutomationRunOwnershipRow[] | null>> {
  const answers = new Map<string, readonly CodevalancheStudioAutomationRunOwnershipRow[] | null>(
    input.workspaces.map((workspace) => [workspace.id, null]),
  )
  if (input.workspaces.length === 0) return answers
  try {
    const { keys, ownership } = automationInputs.Runs
    const params = new URLSearchParams({ [keys.VIEW]: ownership })
    // The route refuses a longer list whole, so the rest is asked for beside it.
    const rest = input.workspaces.slice(AUTOMATION_OWNERSHIP_PROJECTS)
    if (rest.length > 0) for (const [id, rows] of await fetchCodevalancheStudioAutomationRunOwnership({ ...input, workspaces: rest })) answers.set(id, rows)
    for (const workspace of input.workspaces.slice(0, AUTOMATION_OWNERSHIP_PROJECTS)) {
      params.append(keys.ROOT, workspace.rootDir)
      params.append(keys.PROJECT, workspace.id)
    }
    const result = await studioRequest(automationUrl(codevalancheRoutePath(automationInputs.Runs.path), params), {
      method: automationInputs.Runs.method,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    for (const [id, rows] of readAutomationOwnership(result, input.workspaces.slice(0, AUTOMATION_OWNERSHIP_PROJECTS))) {
      answers.set(id, rows)
    }
    return answers
  } catch {
    // A malformed row list: no answer, never "owns nothing".
    return answers
  }
}

export async function createCodevalancheStudioAutomation(
  payload: CodevalancheStudioAutomationDraftPayload,
): Promise<{ ok: boolean; error?: string; automation?: CodevalancheDesktopAutomation }> {
  return automationRequest(
    codevalancheRoutePath(automationInputs.Create.path),
    automationWrite("Create", payload),
    body => readAutomationSaved(body, { enabled: payload.enabled ?? true }),
  )
}

export async function updateCodevalancheStudioAutomation(input: CodevalancheStudioAutomationProject & {
  workspaceRoot: string
  automationId: string
  patch: Partial<Omit<CodevalancheStudioAutomationDraftPayload, "workspaceRoot" | "workspaceId">>
}): Promise<{ ok: boolean; error?: string; automation?: CodevalancheDesktopAutomation }> {
  const { keys } = automationInputs.Edit
  return automationRequest(
    codevalancheRoutePath(automationInputs.Edit.path, input.automationId),
    automationWrite("Edit", { [keys.ROOT]: input.workspaceRoot, ...projectBody(input, keys), ...input.patch }),
    body => readAutomationSaved(body, { id: input.automationId, enabled: input.patch.enabled }),
  )
}

/**
 * The words for a refused Save. A refusal the form has words for is named;
 * anything else is the general sentence — never the server's code.
 */
export type CodevalancheStudioAutomationErrorOperation = "save" | "run" | "load" | "update" | "delete" | "cancel" | "retry"

/** A sentence for the action; the original server code stays a separate detail. */
export function describeCodevalancheStudioAutomationError(error: string | undefined, operation: CodevalancheStudioAutomationErrorOperation): string {
  if (error === "automation_watch_unavailable") return studioT("studio.automation.changes.unavailable")
  if (error === "automation_watch_stale") return studioT("studio.automation.changes.stale")
  if (error === "claude_model_id_invalid") return studioT("studio.runStatus.failureClaudeModelId")
  if (error === "automation_run_in_flight" || (operation === "delete" && error === "previous_run_running")) {
    return studioT("studio.remaining.automation.error.runInFlight")
  }
  if (error?.startsWith("codevalanche_desktop_automation_hosted_run_start_refused:")) {
    return studioT("studio.remaining.automation.error.hostedStartRefused")
  }
  if (error === "automation_native_permission_required") {
    return studioT("studio.remaining.automation.error.permissionRequired")
  }
  if (error === "missing_name_instructions_trigger_exact_binding_or_workspace_root") {
    return studioT("studio.remaining.automation.error.requiredFields")
  }
  if (error?.includes("codevalanche_desktop_automation_limit_reached")) {
    return studioT("studio.remaining.automation.error.limitReached")
  }
  if (error === "mission_routine_limit:10") return studioT("studio.remaining.automation.error.missionActiveLimit")
  if (operation === "run") {
    if (error === "previous_run_running") return codevalancheStudioAutomationCopy.retryRefusal.previous_run_running
    if (error === "automation_disabled") return codevalancheStudioAutomationCopy.retryRefusal.automation_disabled
    if (error === "automation_changed") return codevalancheStudioAutomationCopy.retryRefusal.automation_changed
  }
  if ((operation === "run" || operation === "retry") && error === "codevalanche_desktop_automation_delivery_conflict:active_lease_exists") {
    return studioT("studio.remaining.automation.error.anotherRunning")
  }
  if (operation === "cancel" && error && Object.hasOwn(codevalancheStudioAutomationCopy.cancelRefusal, error)) {
    return codevalancheStudioAutomationCopy.cancelRefusal[error as CodevalancheStudioAutomationCancelRefusal]
  }
  if (operation === "retry" && error && Object.hasOwn(codevalancheStudioAutomationCopy.retryRefusal, error)) {
    return codevalancheStudioAutomationCopy.retryRefusal[error as CodevalancheStudioAutomationRetryRefusal]
  }
  const fallbackKeys = {
    save: "studio.remaining.automation.error.saveFailed",
    run: "studio.remaining.automation.error.runFailed",
    load: "studio.remaining.automation.error.loadFailed",
    update: "studio.remaining.automation.error.updateFailed",
    delete: "studio.remaining.automation.error.deleteFailed",
    cancel: "studio.remaining.automation.error.cancelFailed",
    retry: "studio.remaining.automation.error.retryFailed",
  } as const
  return studioT(fallbackKeys[operation])
}

export function describeCodevalancheStudioAutomationSaveError(error: string | undefined): string {
  return describeCodevalancheStudioAutomationError(error, "save")
}

/** The words for a refused Run now, on the same terms. */
export function describeCodevalancheStudioAutomationRunNowError(error: string | undefined): string {
  return describeCodevalancheStudioAutomationError(error, "run")
}

const HOSTED_AUTOMATION_REFUSAL_KEYS = {
  workspace_root_unresolvable: "studio.remaining.automation.error.workspaceUnavailable",
  automation_model_unqualified: "studio.remaining.automation.error.modelUnqualified",
  automation_connection_binding_unavailable: "studio.remaining.automation.error.connectionUnavailable",
  automation_harness_binding_unavailable: "studio.remaining.automation.error.harnessUnavailable",
  automation_reasoning_binding_unavailable: "studio.remaining.automation.error.reasoningUnavailable",
  automation_native_permission_required: "studio.remaining.automation.error.nativePermissionRequired",
  start_refused: "studio.remaining.automation.error.hostedStartRefused",
  dispatch_refused: "studio.remaining.automation.error.dispatchRefused",
  state_unavailable: "studio.remaining.automation.error.stateUnavailable",
} as const

/** Native failure words use the chat presentation; executor refusals use their own copy. */
export function describeCodevalancheStudioAutomationRunFailure(error: string): string {
  if (error === "claude_model_id_invalid" || error.startsWith("claude_model_id_invalid: ")) return studioT("studio.runStatus.failureClaudeModelId")
  const hostedPrefix = "codevalanche_desktop_automation_hosted_run_"
  // The engine refuses a deleted account itself, once the run is admitted: the same code, unprefixed.
  if (error.startsWith(hostedPrefix) || error.startsWith("automation_connection_binding_unavailable")) {
    const code = error.slice(error.startsWith(hostedPrefix) ? hostedPrefix.length : 0).split(":", 1)[0]
    if (Object.hasOwn(HOSTED_AUTOMATION_REFUSAL_KEYS, code)) {
      return studioT(HOSTED_AUTOMATION_REFUSAL_KEYS[code as keyof typeof HOSTED_AUTOMATION_REFUSAL_KEYS])
    }
  }
  if (error === "agent_loop_max_iterations") return studioT("studio.remaining.automation.error.iterationLimit")
  if (error.startsWith("automation_hosted_run_unsettled:")) return studioT("studio.remaining.automation.error.stateUnsettled")
  // This is the executor's code + message envelope, not a search through prose.
  const recorded = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+): ([\s\S]*)$/u.exec(error)
  if (recorded) return describeCodevalancheAgentFailure(recorded[1], recorded[2]) || studioT("studio.remaining.automation.error.failed")
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u.test(error)) {
    const described = describeCodevalancheAgentFailure(error, null)
    return described && described !== error ? described : studioT("studio.remaining.automation.error.failed")
  }
  return error
}

export async function deleteCodevalancheStudioAutomation(input: CodevalancheStudioAutomationProject & {
  workspaceRoot: string
  automationId: string
}): Promise<{ ok: boolean; error?: string }> {
  return automationRequest(
    automationUrl(codevalancheRoutePath(automationInputs.Delete.path, input.automationId), projectQuery(input, automationInputs.Delete.keys)),
    { method: automationInputs.Delete.method, ...waitForAnswer },
    readAutomationDeleted,
  )
}

export async function runCodevalancheStudioAutomationNow(input: CodevalancheStudioAutomationProject & {
  workspaceRoot: string
  automationId: string
  changeDecision?: { id: string; allow: boolean }
}): Promise<{ ok: boolean; error?: string; runId?: string; conversationId?: string }> {
  const { keys } = automationInputs.Run
  return automationRequest(
    codevalancheRoutePath(automationInputs.Run.path, input.automationId),
    automationWrite("Run", { [keys.ROOT]: input.workspaceRoot, ...projectBody(input, keys), [keys.DECISION]: input.changeDecision }),
    body => readAutomationStarted(body, input.changeDecision),
  )
}

export async function cancelCodevalancheStudioAutomationRun(input: CodevalancheStudioAutomationProject & {
  workspaceRoot: string
  automationId: string
  runId: string
}): Promise<{ ok: boolean; error?: string; runId?: string }> {
  const { keys } = automationInputs.Cancel
  return automationRequest(
    codevalancheRoutePath(automationInputs.Cancel.path, input.automationId),
    automationWrite("Cancel", { [keys.ROOT]: input.workspaceRoot, ...projectBody(input, keys), [keys.RUN]: input.runId }),
    body => readAutomationCancelled(body, input.runId),
  )
}

export async function retryCodevalancheStudioAutomationRun(input: CodevalancheStudioAutomationProject & {
  workspaceRoot: string
  automationId: string
  runId: string
  useLatestDefinition?: boolean
}): Promise<{ ok: boolean; error?: string; runId?: string; attempt?: number }> {
  const { keys } = automationInputs.Retry
  return automationRequest(
    codevalancheRoutePath(automationInputs.Retry.path, input.automationId),
    automationWrite("Retry", {
      [keys.ROOT]: input.workspaceRoot,
      ...projectBody(input, keys),
      [keys.RUN]: input.runId,
      [keys.LATEST]: input.useLatestDefinition === true,
    }),
    body => readAutomationRetried(body, input.runId),
  )
}

export async function fetchCodevalancheStudioAutomationSchedulerHealth(input: {
  signal?: AbortSignal
  background?: boolean
} = {}): Promise<{
  ok: boolean
  health: CodevalancheStudioAutomationSchedulerHealth | null
  deferredMs?: number
}> {
  const result = await studioRequest(codevalancheRoutePath(automationInputs.Health.path), {
    method: automationInputs.Health.method,
    ...(input.background ? { headers: backgroundDemandHeaders } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  })
  if (input.background) {
    const deferredMs = backgroundRetryMs(result.response)
    if (deferredMs !== undefined) return { ok: false, health: null, deferredMs }
  }
  return readAutomationHealth(result)
}

// Centralized trust copy for automations (English v1; the single seam a
// Romanian pass will translate). Load-bearing honesty strings live here, not
// inline in JSX.
export const codevalancheStudioAutomationCopy = {
  get localBanner() { return studioT("studio.remaining.automation.localBanner") },
  schedulerActive: (relative: string) => studioT("studio.remaining.automation.schedulerActive", { relative }),
  get schedulerIdle() { return studioT("studio.remaining.automation.schedulerIdle") },
  get nextRunSuffix() { return studioT("studio.remaining.automation.nextRunSuffix") },
  outcome: {
    get running() { return studioT("studio.remaining.automation.outcome.running") },
    get success() { return studioT("studio.remaining.automation.outcome.success") },
    get waiting_review() { return studioT("studio.remaining.automation.outcome.waitingReview") },
    get failed() { return studioT("studio.remaining.automation.outcome.failed") },
    get canceled() { return studioT("studio.remaining.automation.outcome.canceled") },
    get no_findings() { return studioT("studio.remaining.automation.outcome.noFindings") },
    get skipped() { return studioT("studio.remaining.automation.outcome.skipped") },
    get never() { return studioT("studio.remaining.automation.outcome.never") },
  } as const satisfies Record<CodevalancheDesktopAutomationRunOutcome | "never", string>,
  skipReason: {
    get computer_asleep() { return studioT("studio.remaining.automation.skip.computerAsleep") },
    get previous_run_running() { return studioT("studio.remaining.automation.skip.previousRunRunning") },
    get another_automation_running() { return studioT("studio.remaining.automation.skip.anotherAutomationRunning") },
    get app_closed() { return studioT("studio.remaining.automation.skip.appClosed") },
    // Deliberately not phrased as a provider or quota limit: this is Codevalanche's
    // own pause after repeated failures, and calling it anything else would
    // send the user to look for a problem that is not there.
    get cooldown_active() { return studioT("studio.remaining.automation.skip.cooldownActive") },
  } as const satisfies Record<CodevalancheDesktopAutomationSkipReason, string>,
  // The native authority's reasons (H-L6-04). It does not know whether the app
  // was closed or the computer asleep, and a run in progress may belong to any
  // automation (one lease for all), so neither is claimed.
  nativeSkipReason: {
    get misfire_policy() { return studioT("studio.remaining.automation.skip.missedRunsSkipped") },
    get cooldown() { return studioT("studio.remaining.automation.skip.cooldownActive") },
    get previous_run_running() { return studioT("studio.remaining.automation.skip.runInProgress") },
  } as const satisfies Record<CodevalancheDesktopAutomationNativeSkipReason, string>,
  get pendingDiffNotice() { return studioT("studio.remaining.automation.pendingDiffNotice") },
  get interruptedNotice() { return studioT("studio.remaining.automation.interruptedNotice") },
  get cancelStopping() { return studioT("studio.remaining.automation.cancelStopping") },
  get canceledInterruptedNotice() { return studioT("studio.remaining.automation.canceledInterruptedNotice") },
  cancelRefusal: {
    get run_not_running() { return studioT("studio.remaining.automation.cancel.runNotRunning") },
    get stale_run_id() { return studioT("studio.remaining.automation.cancel.staleRunId") },
    get run_already_finished() { return studioT("studio.remaining.automation.cancel.runAlreadyFinished") },
  } as const satisfies Record<CodevalancheStudioAutomationCancelRefusal, string>,
  retryStrategy: {
    get none() { return studioT("studio.remaining.automation.retry.none") },
    get fixed() { return studioT("studio.remaining.automation.retry.fixed") },
    get exponential() { return studioT("studio.remaining.automation.retry.exponential") },
  } as const satisfies Record<CodevalancheDesktopAutomationRetryStrategy, string>,
  retryRefusal: {
    get run_not_found() { return studioT("studio.remaining.automation.retry.runNotFound") },
    get run_still_running() { return studioT("studio.remaining.automation.retry.runStillRunning") },
    get outcome_not_retryable() { return studioT("studio.remaining.automation.retry.outcomeNotRetryable") },
    get captured_definition_unavailable() { return studioT("studio.remaining.automation.retry.capturedDefinitionUnavailable") },
    get previous_run_running() { return studioT("studio.remaining.automation.retry.previousRunRunning") },
    get automation_disabled() { return studioT("studio.remaining.automation.retry.automationDisabled") },
    get automation_not_found() { return studioT("studio.remaining.automation.retry.runNotFound") },
    get automation_changed() { return studioT("studio.remaining.automation.retry.automationChanged") },
  } as const satisfies Record<CodevalancheStudioAutomationRetryRefusal, string>,
  retryAttemptsExhaustedNotice: (attempts: number) => studioT("studio.remaining.automation.retryAttemptsExhausted", { count: attempts }),
  retryWaiting: (attempt: number, relative: string) => studioT("studio.remaining.automation.retryWaiting", { attempt, relative }),
  get retryPaused() { return studioT("studio.remaining.automation.retryPaused") },
  attemptLabel: (attempt: number, maxAttempts: number, strategy: string) =>
    strategy === "none"
      ? studioT("studio.remaining.automation.attempt", { attempt })
      : studioT("studio.remaining.automation.attemptOf", { attempt, maxAttempts }),
  misfirePolicy: {
    get skip() { return studioT("studio.remaining.automation.misfire.skip") },
    get run_once() { return studioT("studio.remaining.automation.misfire.runOnce") },
  } as const satisfies Record<CodevalancheDesktopAutomationMisfirePolicy, string>,
  cooldownActive: (relative: string) => studioT("studio.remaining.automation.cooldownActive", { relative }),
  catchUpNotice: (scheduledFor: string) => studioT("studio.remaining.automation.catchUpNotice", { scheduledFor }),
} as const

export function formatCodevalancheStudioAutomationRelativeTime(iso: string | null, nowMs: number): string {
  if (!iso) return ""
  const targetMs = Date.parse(iso)
  if (!Number.isFinite(targetMs)) return ""
  const deltaMs = targetMs - nowMs
  const absMs = Math.abs(deltaMs)
  const minutes = Math.round(absMs / 60_000)
  let label: string
  if (absMs < 45_000) {
    label = studioT("studio.remaining.automation.relative.underMinute")
  } else if (minutes < 60) {
    label = studioT("studio.remaining.automation.relative.minutes", { count: minutes })
  } else if (minutes < 48 * 60) {
    const hours = Math.round(minutes / 60)
    label = studioT("studio.remaining.automation.relative.hours", { count: hours })
  } else {
    label = studioT("studio.remaining.automation.relative.days", { count: Math.round(minutes / (24 * 60)) })
  }
  return deltaMs >= 0
    ? studioT("studio.remaining.automation.relative.future", { relative: label })
    : studioT("studio.remaining.automation.relative.past", { relative: label })
}

/**
 * The one line that answers "is anything actually going to run my automations?"
 *
 * It lives here rather than inline in the dialog because it is the surface's
 * only honesty claim about the scheduler, and it has exactly two truthful
 * shapes: a scheduler that has completed a heartbeat, timestamped so a stale
 * one reads as stale rather than as "active"; and one that has not, said
 * plainly instead of shown as an empty space the reader would mistake for
 * "fine". A tick recorded with no timestamp is not evidence of life, so it
 * falls to the idle line too.
 */
function describeCodevalancheStudioAutomationSchedulerHealth(
  health: CodevalancheStudioAutomationSchedulerHealth | null,
  nowMs: number,
): string {
  if (health?.lastTickError) {
    // Owner decision D-R11-1 (b1): a large clock step back stays refused, and
    // the line says why and when the authority accepts work again.
    const resumes = health.lastTickError.code === "clock_regressed" && Date.parse(health.lastTickError.resumeAt ?? "") > nowMs
      ? formatCodevalancheStudioAutomationRelativeTime(health.lastTickError.resumeAt ?? null, nowMs) : ""
    if (resumes) return studioT("studio.remaining.automation.schedulerClockPaused", { relative: resumes })
    return studioT("studio.remaining.automation.schedulerFailed")
  }
  if (health?.evidenceErrors?.length) {
    return studioT("studio.remaining.automation.evidenceDegraded")
  }
  if (health?.automationErrors?.length) {
    return studioT("studio.remaining.automation.schedulerPartial")
  }
  if (!health?.schedulerAlive || !health.lastTickAt) {
    return codevalancheStudioAutomationCopy.schedulerIdle
  }
  const relative = formatCodevalancheStudioAutomationRelativeTime(health.lastTickAt, nowMs)
  // An unreadable timestamp is not a heartbeat. Claiming "just now" for one
  // would turn a broken clock into the most reassuring reading on the surface.
  if (!relative) return codevalancheStudioAutomationCopy.schedulerIdle
  return codevalancheStudioAutomationCopy.schedulerActive(relative)
}

/** Only what needs the person: a scheduler that runs as it should says nothing. */
export function describeCodevalancheStudioAutomationSchedulerProblem(
  health: CodevalancheStudioAutomationSchedulerHealth | null,
  nowMs: number,
): string | null {
  if (!health) return null
  if (health.lastTickAt && !health.schedulerAlive) return studioT("studio.remaining.automation.schedulerFailed")
  return health.lastTickError || health.evidenceErrors?.length || health.automationErrors?.length
    ? describeCodevalancheStudioAutomationSchedulerHealth(health, nowMs)
    : null
}
