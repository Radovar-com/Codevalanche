import {
  isProjectSuccess, isProjectSettingsSuccess, readProjectSettingsState, readProjectSettingsChange, projectSettingsAcknowledged,
  type ProjectAutonomyMode, type ProjectBoundary, type ProjectCheck, type ProjectConfiguration,
  type ProjectLifecycle, type ProjectOfferedAction, type ProjectSettingsPatch,
} from "../../../lib/generated/contracts/workspace-routes/project-settings.ts"
import { projectCommandMethod, projectCommandPath, readProjectTaskRequest, readProjectTaskReply, readManualCommand, projectCommandAcknowledgement, readProjectCommandBody } from "../../../lib/generated/contracts/workspace-routes/project-commands.ts"
import { readProjectCopies, readProjectView, type ProjectViewMap } from "../../../lib/generated/contracts/workspace-routes/project-views.ts"
import { MERGE_HOOK_MS, PLAN_FETCH_MS } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { codevalancheHeldAsks } from "../../../lib/client-runtime/codevalancheHeldAsks.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { readCodevalancheProjectsResponseError } from "../../../lib/projects/codevalancheProjectsErrors.ts"
import { studioRequest } from "../../../lib/client-runtime/studioRequest.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
// A merge or its undo runs the owner's git hooks before it answers, several in a row, ten minutes each
// (the engine's HOOK_TIMEOUT): the page must not say "failed" about a merge that is still being made.
const requestMergeWithin = codevalancheRouteFetchWithin(6 * MERGE_HOOK_MS)
// A pressed action keeps the door's own limit for a change: starting a plan first asks the remote,
// which alone may take the engine a minute. What the page asks by itself ends at the read limit.
const requestChangeWithin = codevalancheRouteFetchWithin()
const requestStartPlanWithin = codevalancheRouteFetchWithin(Math.max(CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS, 5 * PLAN_FETCH_MS))

export type CodevalancheProjectsSettingsAction = "configure" | ProjectOfferedAction
export type CodevalancheProjectsConfigureSeed = { sourceRunId: string; conversationId: string; effectiveModelId: string }
export type CodevalancheProjectsConfiguration = ProjectConfiguration
export type CodevalancheProjectsCheckCommand = ProjectCheck
export type CodevalancheProjectsConfigurationPatch = ProjectSettingsPatch
export type CodevalancheProjectsSettingsView = {
  configured: boolean
  /** Empty before the Coordinator's first turn. */
  effectiveModelId: string
  effectiveModelLabel?: string
  lifecycle?: ProjectLifecycle
  coordinatorConversationId?: string
  configure?: { sourceRunId: string; conversationId: string }
  configuration?: CodevalancheProjectsConfiguration
  dataPolicy?: { boundary: ProjectBoundary; revision: number }
  offeredActions?: CodevalancheProjectsSettingsAction[]
  coordinatorEffort?: string
  threadModelLabel?: string
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
/** Read only server-qualified state. Historical labels and client selections do not establish availability. */
export function readCodevalancheStudioProjectsSettings(payload: unknown, configureSeed?: CodevalancheProjectsConfigureSeed, workspaceId?: string): CodevalancheProjectsSettingsView | null {
  if (!isProjectSettingsSuccess(payload)) throw new CodevalancheStudioError("projects_settings_unavailable")
  const presentation = record(payload.presentation) ? payload.presentation : undefined
  const label = text(presentation?.effectiveModelLabel) ? presentation.effectiveModelLabel : undefined
  if (payload.state.project != null) {
    const current = readProjectSettingsState(payload.state, presentation, workspaceId)
    // No model before the owner's first message to the Coordinator: its settings are already theirs to change.
    if (!current) return null
    const { project, lead, configuration, actions } = current
    const { dataPolicy, lifecycle, target } = project
    return { configured: true, effectiveModelId: target.selectedModelId,
      ...(label && label !== target.selectedModelId ? { effectiveModelLabel: label } : {}),
      lifecycle, coordinatorConversationId: lead.conversationId,
      ...(configuration ? { configuration } : {}), ...(dataPolicy ? { dataPolicy } : {}),
      ...(actions ? { offeredActions: actions } : {}),
      ...(text(presentation?.coordinatorEffort) ? { coordinatorEffort: presentation.coordinatorEffort } : {}),
      ...(text(presentation?.threadModelLabel) ? { threadModelLabel: presentation.threadModelLabel } : {}) }
  }
  const availability = payload.availability
  const seed = record(availability) && record(availability.configure) ? availability.configure : configureSeed
  if (!seed) return null
  return text(seed.sourceRunId) && text(seed.conversationId) && typeof seed.effectiveModelId === "string"
    ? { configured: false, effectiveModelId: seed.effectiveModelId, ...(label && label !== seed.effectiveModelId ? { effectiveModelLabel: label } : {}), configure: { sourceRunId: seed.sourceRunId, conversationId: seed.conversationId } } : null
}

export function codevalancheStudioProjectsSettingsActions(view: CodevalancheProjectsSettingsView): CodevalancheProjectsSettingsAction[] {
  if (!view.configured) return view.configure ? ["configure"] : []
  if (view.offeredActions) return view.offeredActions
  return [] // A controller-term rotation alone is not a qualified native coordinator restart.
}

const apiPath = (workspaceId: string) => codevalancheRoutePath(projectCommandPath, workspaceId)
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
  const payload = await readProjectCommandBody(response)
  if (response.status !== 200 || !isProjectSettingsSuccess(payload)) throw readCodevalancheProjectsResponseError(payload, "projects_settings_unavailable")
  return readCodevalancheStudioProjectsSettings(payload, configureSeed, workspaceId)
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
  workspaceId: string; view: CodevalancheProjectsSettingsView; boundary: ProjectBoundary
}) {
  if (!input.view.configured) throw new CodevalancheStudioError("projects_settings_action_unavailable")
  return changeProject(input.workspaceId, { action: "data_policy", expectedPolicyRevision: input.view.dataPolicy?.revision ?? 0, boundary: input.boundary })
}
async function changeProject(workspaceId: string, body: unknown) {
  await requestCodevalancheStudioProjectsAction(workspaceId, body)
  return fetchCodevalancheStudioProjectsSettings(workspaceId)
}
/** What a person pressed goes ahead of the page's reads, as Send and Stop do; `background` is the page's own bookkeeping. */
export async function requestCodevalancheStudioProjectsAction(workspaceId: string, body: unknown, options: { background?: boolean } = {}): Promise<Record<string, unknown>> {
  const runsHooks = record(body) && body.action === "task" && typeof body.taskAction === "string" && body.taskAction.startsWith("merge_")
  const task = !runsHooks && record(body) && body.action === "task" ? readProjectTaskRequest(body) : undefined
  const command = readManualCommand(body, workspaceId)
  const change = readProjectSettingsChange(body)
  if (change === null) throw readCodevalancheProjectsResponseError(null,
    record(body) && body.action === "settings" ? "projects_settings_invalid" : "projects_settings_update_failed")
  if (task === null || command === null) throw readCodevalancheProjectsResponseError(null, "projects_settings_update_failed")
  const init = { method: task || command || change ? projectCommandMethod : "POST", credentials: "same-origin" as const, headers: { "Content-Type": "application/json" }, body: JSON.stringify(task ?? command ?? body) }
  const request = runsHooks ? requestMergeWithin : options.background ? requestRouteWithin
    : record(body) && body.action === "start_plan" ? requestStartPlanWithin : requestChangeWithin
  const response = options.background ? await request(apiPath(workspaceId), init)
    : await codevalancheHeldAsks.urgent(() => request(apiPath(workspaceId), { ...init, priority: "high" }))
  assertProjectsSettingsAuthorization(response)
  const payload: unknown = await readProjectCommandBody(response)
  if (change) {
    if (!projectSettingsAcknowledged(payload, response.status, workspaceId, change)) throw readCodevalancheProjectsResponseError(payload, "projects_settings_update_failed")
    return payload
  }
  if (task) {
    const reply = readProjectTaskReply(payload, response.status, workspaceId, task)
    if (!reply.ok) throw readCodevalancheProjectsResponseError(reply, "projects_settings_update_failed")
    return reply
  }
  if (command) {
    const commandId = projectCommandAcknowledgement(payload, response.status, workspaceId, command)
    if (!commandId) throw readCodevalancheProjectsResponseError(payload, "projects_settings_update_failed")
    return { ok: true, commandId }
  }
  if (!isProjectSuccess(payload, response.status)) throw readCodevalancheProjectsResponseError(payload, "projects_settings_update_failed")
  return payload
}
export async function fetchCodevalancheStudioProjectsView<K extends keyof ProjectViewMap>(
  workspaceId: string, view: K, query: Record<string, string> = {}, signal?: AbortSignal,
): Promise<ProjectViewMap[K]> {
  const params = new URLSearchParams({ view, ...query })
  const response = await requestRouteWithin(`${apiPath(workspaceId)}?${params}`, { cache: "no-store", credentials: "same-origin", signal })
  assertProjectsSettingsAuthorization(response)
  const payload: unknown = await readProjectCommandBody(response)
  if (!isProjectSuccess(payload, response.status) || !("view" in payload)) throw readCodevalancheProjectsResponseError(payload, "projects_settings_unavailable")
  const result = readProjectView(payload, workspaceId, view, query)
  if (result === undefined) throw readCodevalancheProjectsResponseError(payload, "projects_settings_unavailable")
  return result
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
  return readProjectCopies(payload, workspaceId)
}
