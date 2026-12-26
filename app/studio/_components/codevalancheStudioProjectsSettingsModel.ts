import { codevalancheHeldAsks } from "../../../lib/client-runtime/codevalancheHeldAsks.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { readCodevalancheProjectsResponseError } from "../../../lib/projects/codevalancheProjectsErrors.ts"
import { studioRequest } from "../../../lib/client-runtime/studioRequest.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
// A merge or its undo runs the owner's git hooks before it answers, several in a row, ten minutes each
// (the engine's HOOK_TIMEOUT): the page must not say "failed" about a merge that is still being made.
const requestMergeWithin = codevalancheRouteFetchWithin(60 * 60_000)
// A pressed action keeps the door's own limit for a change: starting a plan first asks the remote,
// which alone may take the engine a minute. What the page asks by itself ends at the read limit.
const requestChangeWithin = codevalancheRouteFetchWithin()

export type CodevalancheProjectsSettingsAction = "configure" | "restart" | "archive" | "delete"
export type CodevalancheProjectsConfigureSeed = { sourceRunId: string; conversationId: string; effectiveModelId: string }
export type CodevalancheProjectsConfiguration = { revision: number; goal: string; localAccess: boolean; preapprovedFolderPaths: string[]; useWorktrees: boolean
  /** G3b: values stay in the native private settings store. */
  agentEnvNames?: string[]
  setupCommand?: string | null
  minFreeGb?: number
  /** Opt-in only; an absent/empty list adds no build lock. */
  heavyCommands?: string[]
  /** The owner's model for the agents the coordinator starts; null: the coordinator's own. */
  agentModel?: { modelId: string; effort: string | null } | null
  /** Off: an agent that reaches its plan's limit is stopped instead of continuing after the reset. */
  resumeAfterLimit?: boolean
  fetchBeforeStart?: boolean
  /** n10 F3-V3: the saved settings cannot be read; the values shown are the locked ones the engine runs with,
   * not the owner's choices, and a save replaces them only once the owner confirms. */
  unreadable?: true
  /** n10 D1 (U1b.6): the check commands the app runs for this project. */
  checks?: CodevalancheProjectsCheckCommand[] }
/** n10 D1: one check command of the project, as the engine stores it (K6.4). */
export type CodevalancheProjectsCheckCommand = { id: string; command: string; cwd?: string | null; timeoutSec?: number; approvedAt?: number
  /** C-2 G3b-r2-N1: "setup" when it is the project's setup command for new copies. */
  kind?: "setup" | string }
/** What a change sends: the engine resolves `agentModel.model` to a model it can run, or refuses. */
export type CodevalancheProjectsConfigurationPatch = Partial<Omit<CodevalancheProjectsConfiguration, "revision" | "agentModel" | "checks" | "agentEnvNames">>
  & { agentModel?: { model: string; effort?: string } | null; agentEnv?: Record<string, string | null> }
export type CodevalancheProjectsAutonomyMode = "controlled" | "automatic" | "autonomous"
type CodevalancheProjectsAutonomyPresentation = {
  supportedModes: CodevalancheProjectsAutonomyMode[]; requestedRevision: number; effectiveRevision: number; pending: boolean
}
export type CodevalancheProjectsSettingsView = {
  configured: boolean
  effectiveModelId: string
  effectiveModelLabel?: string
  lifecycle?: "active" | "stopped" | "archived"
  coordinatorConversationId?: string
  configure?: { sourceRunId: string; conversationId: string }
  autonomy?: { mode: CodevalancheProjectsAutonomyMode; revision: number }
  autonomyPresentation?: CodevalancheProjectsAutonomyPresentation
  configuration?: CodevalancheProjectsConfiguration
  dataPolicy?: { boundary: "inherit" | "device_only"; revision: number }
  offeredActions?: CodevalancheProjectsSettingsAction[]
  coordinatorEffort?: string
  threadModelLabel?: string
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
const modes: readonly CodevalancheProjectsAutonomyMode[] = ["controlled", "automatic", "autonomous"]
const isMode = (value: unknown): value is CodevalancheProjectsAutonomyMode => typeof value === "string" && modes.includes(value as CodevalancheProjectsAutonomyMode)
const revision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0

/** Read only server-qualified state. Historical model labels and client selections are not availability evidence. */
export function readCodevalancheStudioProjectsSettings(payload: unknown, configureSeed?: CodevalancheProjectsConfigureSeed): CodevalancheProjectsSettingsView | null {
  if (!record(payload) || payload.ok !== true || !record(payload.state)) throw new CodevalancheStudioError("projects_settings_unavailable")
  const project = payload.state.project
  const label = record(payload.presentation) && text(payload.presentation.effectiveModelLabel) ? payload.presentation.effectiveModelLabel : undefined
  if (record(project)) {
    const presentation = record(payload.presentation) ? payload.presentation : undefined
    const offeredSettings = record(presentation?.settings) ? presentation.settings : undefined
    const capabilities = record(offeredSettings?.capabilities) ? offeredSettings.capabilities : presentation
    // A closed (archived) mission is read too, so its settings window opens and shows what it had (bug, 10 Nov 2026).
    if (project.mode !== "coordinator" || !["active", "stopped", "archived"].includes(String(project.lifecycle))
      || !record(project.target) || !text(project.target.selectedModelId) || !text(project.coordinatorThreadId)
      || !record(payload.state.threads)) return null
    if (project.autonomy !== undefined && (!record(project.autonomy) || !isMode(project.autonomy.mode)
      || !revision(project.autonomy.revision) || project.autonomy.revision < 1)) return null
    const autonomy = record(project.autonomy) ? { mode: project.autonomy.mode as CodevalancheProjectsAutonomyMode, revision: project.autonomy.revision as number } : undefined
    const offered = record(payload.presentation) && record(payload.presentation.autonomy) ? payload.presentation.autonomy : undefined
    const autonomyPresentation = offered && Array.isArray(offered.supportedModes) && revision(offered.requestedRevision)
      && revision(offered.effectiveRevision) && typeof offered.pending === "boolean"
      && offered.requestedRevision === (autonomy?.revision ?? 0)
      ? { supportedModes: [...new Set(offered.supportedModes.filter(isMode))], requestedRevision: offered.requestedRevision,
          effectiveRevision: offered.effectiveRevision, pending: offered.pending } : undefined
    const coordinator = payload.state.threads[project.coordinatorThreadId]
    const settingsValue = record(project.settings) ? project.settings : offeredSettings
    const configuration = record(settingsValue) && revision(settingsValue.revision) && typeof settingsValue.goal === "string"
      && typeof settingsValue.localAccess === "boolean" && typeof settingsValue.useWorktrees === "boolean" && Array.isArray(settingsValue.preapprovedFolderPaths)
      && settingsValue.preapprovedFolderPaths.every(text) ? readConfiguration(settingsValue) : undefined
    return record(coordinator) && coordinator.role === "coordinator" && text(coordinator.conversationId)
      ? { configured: true, effectiveModelId: project.target.selectedModelId, ...(label && label !== project.target.selectedModelId ? { effectiveModelLabel: label } : {}),
          lifecycle: project.lifecycle as CodevalancheProjectsSettingsView["lifecycle"], coordinatorConversationId: coordinator.conversationId,
          ...(autonomy ? { autonomy } : {}), ...(autonomyPresentation ? { autonomyPresentation } : {}), ...(configuration ? { configuration } : {}),
          ...(record(project.dataPolicy) && ["inherit", "device_only"].includes(String(project.dataPolicy.boundary)) && revision(project.dataPolicy.revision)
            ? { dataPolicy: project.dataPolicy as CodevalancheProjectsSettingsView["dataPolicy"] } : {}),
          ...(Array.isArray(capabilities?.actions) ? { offeredActions: capabilities.actions.filter((value): value is CodevalancheProjectsSettingsAction =>
            ["restart", "archive", "delete"].includes(String(value))) } : {}),
          ...(text(presentation?.coordinatorEffort) ? { coordinatorEffort: presentation.coordinatorEffort } : {}),
          ...(text(presentation?.threadModelLabel) ? { threadModelLabel: presentation.threadModelLabel } : {}) } : null
  }
  const availability = payload.availability
  const seed = record(availability) && record(availability.configure) ? availability.configure : configureSeed
  if (!seed) return null
  return text(seed.sourceRunId) && text(seed.conversationId) && typeof seed.effectiveModelId === "string"
    ? { configured: false, effectiveModelId: seed.effectiveModelId, ...(label && label !== seed.effectiveModelId ? { effectiveModelLabel: label } : {}), configure: { sourceRunId: seed.sourceRunId, conversationId: seed.conversationId } } : null
}

/** `unreadable` only as the engine's own `true`; anything else is readable settings. */
function readConfiguration(value: Record<string, unknown>): CodevalancheProjectsConfiguration {
  // An older native host might include private G3b settings. Never carry those
  // values into public view state, client diagnostics or a later settings patch.
  const { unreadable, checks, agentEnv: _privateEnvironment, ...rest } = value
  // n10 U1b.6: only well formed commands are listed; a malformed entry is left out, never shown half.
  const listed = Array.isArray(checks) ? checks.filter((check): check is CodevalancheProjectsCheckCommand => record(check) && text(check.id) && text(check.command)) : []
  return { ...rest as CodevalancheProjectsConfiguration, ...(listed.length ? { checks: listed } : {}), ...(unreadable === true ? { unreadable: true as const } : {}) }
}

export function codevalancheStudioProjectsSettingsActions(view: CodevalancheProjectsSettingsView): CodevalancheProjectsSettingsAction[] {
  if (!view.configured) return view.configure ? ["configure"] : []
  if (view.offeredActions) return view.offeredActions
  return [] // A controller-term rotation alone is not a qualified native coordinator restart.
}

const apiPath = (workspaceId: string) => codevalancheRoutePath("/api/codevalanche/workspaces/:param/projects", workspaceId)
export class CodevalancheProjectsSettingsAuthorizationError extends Error {
  readonly status: 401 | 403
  constructor(status: 401 | 403) {
    super("projects_settings_authorization_unavailable")
    this.status = status
    this.name = "CodevalancheProjectsSettingsAuthorizationError"
  }
}
export function assertProjectsSettingsAuthorization(response: Pick<Response, "status">): void {
  if (response.status === 401 || response.status === 403) throw new CodevalancheProjectsSettingsAuthorizationError(response.status)
}
export async function fetchCodevalancheStudioProjectsSettings(workspaceId: string, signal?: AbortSignal, configureSeed?: CodevalancheProjectsConfigureSeed) {
  const response = await requestRouteWithin(apiPath(workspaceId), { cache: "no-store", credentials: "same-origin", signal })
  assertProjectsSettingsAuthorization(response)
  const payload: unknown = await response.json()
  if (!response.ok || !record(payload) || payload.ok !== true) throw readCodevalancheProjectsResponseError(payload, "projects_settings_unavailable")
  return readCodevalancheStudioProjectsSettings(payload, configureSeed)
}

export async function changeCodevalancheStudioProjectsSettings(input: {
  workspaceId: string; view: CodevalancheProjectsSettingsView; action: CodevalancheProjectsSettingsAction; requestId: string
}) {
  if (!codevalancheStudioProjectsSettingsActions(input.view).includes(input.action)) throw new CodevalancheStudioError("projects_settings_action_unavailable")
  const body = input.action === "configure"
    ? { action: input.action, sourceRunId: input.view.configure!.sourceRunId, conversationId: input.view.configure!.conversationId, requestId: input.requestId }
    : input.action === "restart" ? { action: input.action, requestId: input.requestId, reason: "User requested coordinator restart." } : { action: input.action }
  await requestCodevalancheStudioProjectsAction(input.workspaceId, body)
  // Lifecycle replies can be receipts. Re-read authoritative state after every successful command.
  return fetchCodevalancheStudioProjectsSettings(input.workspaceId)
}

export async function changeCodevalancheStudioProjectsAutonomy(input: {
  workspaceId: string; view: CodevalancheProjectsSettingsView; mode: CodevalancheProjectsAutonomyMode
}) {
  if (!input.view.configured || !input.view.autonomyPresentation?.supportedModes.includes(input.mode)) throw new CodevalancheStudioError("projects_settings_action_unavailable")
  return changeProject(input.workspaceId, { action: "autonomy", expectedAutonomyRevision: input.view.autonomy?.revision ?? 0, mode: input.mode })
}

export async function changeCodevalancheStudioProjectsConfiguration(input: {
  workspaceId: string; view: CodevalancheProjectsSettingsView
  patch: CodevalancheProjectsConfigurationPatch
  /** n10 F3-V3: the owner confirmed replacing settings that cannot be read (the old text is kept by the engine). */
  resetUnreadable?: true
}) {
  if (!input.view.configuration) throw new CodevalancheStudioError("projects_settings_action_unavailable")
  return changeProject(input.workspaceId, { action: "settings", expectedSettingsRevision: input.view.configuration.revision,
    patch: input.resetUnreadable ? { ...input.patch, resetUnreadableSettings: true } : input.patch })
}
export async function changeCodevalancheStudioProjectsDataPolicy(input: {
  workspaceId: string; view: CodevalancheProjectsSettingsView; boundary: "inherit" | "device_only"
}) {
  if (!input.view.configured) throw new CodevalancheStudioError("projects_settings_action_unavailable")
  return changeProject(input.workspaceId, { action: "data_policy", expectedPolicyRevision: input.view.dataPolicy?.revision ?? 0, boundary: input.boundary })
}
async function changeProject(workspaceId: string, body: unknown) {
  await requestCodevalancheStudioProjectsAction(workspaceId, body)
  return fetchCodevalancheStudioProjectsSettings(workspaceId)
}
/** What a person pressed goes ahead of the page's reads, as Send and Stop do; `background` is the page's own bookkeeping. */
export async function requestCodevalancheStudioProjectsAction(workspaceId: string, body: unknown, options: { background?: boolean } = {}) {
  const init = { method: "POST", credentials: "same-origin" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
  const runsHooks = record(body) && body.action === "task" && typeof body.taskAction === "string" && body.taskAction.startsWith("merge_")
  const request = runsHooks ? requestMergeWithin : options.background ? requestRouteWithin : requestChangeWithin
  const response = options.background ? await request(apiPath(workspaceId), init)
    : await codevalancheHeldAsks.urgent(() => request(apiPath(workspaceId), { ...init, priority: "high" }))
  assertProjectsSettingsAuthorization(response)
  const payload: unknown = await response.json()
  if (!response.ok || !record(payload) || payload.ok !== true) throw readCodevalancheProjectsResponseError(payload, "projects_settings_update_failed")
  return payload
}
export async function fetchCodevalancheStudioProjectsView<T>(workspaceId: string, view: string, query: Record<string, string> = {}, signal?: AbortSignal): Promise<T> {
  const params = new URLSearchParams({ view, ...query })
  const response = await requestRouteWithin(`${apiPath(workspaceId)}?${params}`, { cache: "no-store", credentials: "same-origin", signal })
  assertProjectsSettingsAuthorization(response)
  const payload: unknown = await response.json()
  if (!response.ok || !record(payload) || payload.ok !== true || !("view" in payload)) throw readCodevalancheProjectsResponseError(payload, "projects_settings_unavailable")
  return payload.view as T
}

/** G3b: a retained worktree copy, as the projects route lists it. */
export type CodevalancheRetainedWorktreeCopy = { kept?: "busy" | "local" | "undelivered" | "unconfirmed" | null; id: string; title: string | null; path: string; bytes: number; partial: boolean; createdAtMs: number; removable: boolean }
/**
 * G3b: list the retained copies or remove one; the answer is the list after it, or null when it could not be read.
 * No time limit, only the caller's cancel: listing measures each copy's size on disk, and removing deletes a worktree.
 */
export async function requestCodevalancheStudioRetainedWorktrees(workspaceId: string,
  command: { action: "retained_worktrees" } | { action: "remove_retained_worktree"; copyId: string }, signal?: AbortSignal): Promise<CodevalancheRetainedWorktreeCopy[] | null> {
  const answer = await studioRequest(apiPath(workspaceId), { method: "POST", credentials: "same-origin", json: command, signal, timeoutMs: null })
  const payload = answer.ok ? answer.body : null
  return record(payload) && payload.ok === true && Array.isArray(payload.copies) ? payload.copies as CodevalancheRetainedWorktreeCopy[] : null
}
