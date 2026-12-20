"use client"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
// Relative, because `node --test` imports this module directly and has no `@/`
// alias to resolve.
import {
  buildCodevalancheProjectlessTaskWorkspaceName,
  normalizeCodevalancheProjectlessTaskBinding,
} from "../../../lib/codevalanche/workspace/workspaceProjectlessTaskBinding.ts"
import {
  isCodevalancheAppManagedWorkspace,
  isCodevalancheReservedWorkspace,
  normalizeCodevalancheWorkspaceReservedRole,
} from "../../../lib/codevalanche/workspace/workspaceReservedRole.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * Creating a task that belongs to no project.
 *
 * TWO WRITES, IN THIS ORDER, AND NO PROMPT BETWEEN THEM. First an app-managed
 * workspace — created with no `rootDir`, which is what makes the workspace store
 * place it under Codevalanche's own storage root instead of asking the user
 * where their task should live. Then the conversation inside it, created with
 * `projectlessTask: true`, so the ledger stamps the binding from the workspace
 * it is actually in.
 *
 * ISOLATED PER TASK. Each task gets its own workspace rather than sharing one
 * bucket: two unrelated tasks in one directory share a git state and an agent's
 * blast radius, and "this task went wrong" stops being containable.
 *
 * IF THE SECOND WRITE FAILS, the workspace is left in place and the error is
 * raised. Deleting a freshly created workspace to tidy up would be a delete
 * issued by an error path, and an error path is the last place that should be
 * removing directories.
 */
export async function createCodevalancheStudioProjectlessTask(input: {
  readonly title: string
  readonly fetchImpl?: typeof fetch
}): Promise<{
  readonly workspaceId: string
  readonly conversation: CodevalancheWorkspaceConversationSummary
}> {
  const fetchImpl = input.fetchImpl ?? ((route: string | URL | Request, init?: RequestInit) =>
    requestCodevalancheRoute(String(route), { ...init, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS }))
  const title = input.title.trim() || "New task"

  const workspaceResponse = await fetchImpl(codevalancheRoutePath("/api/codevalanche/workspaces"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      // The conversation id is not known yet, so the name is seeded from the
      // title alone; the durable identity is the workspace id, not this string.
      name: buildCodevalancheProjectlessTaskWorkspaceName({ title, conversationId: "" }),
      templateId: "general_code_project",
      fidelityMode: "close",
      primarySource: "src_prompt",
      brief: "A standalone task that belongs to no project.",
      // No `rootDir`. That absence IS the "no prompt for a location" decision.
      //
      // The role is what makes the SECOND write legal: the conversations route
      // refuses `projectlessTask` against a workspace that is not Codevalanche's
      // own task storage, so this workspace has to say what it is before a
      // conversation in it may claim to be a task.
      reservedRole: "projectless_task",
    }),
  })
  const workspacePayload = await workspaceResponse.json().catch(() => ({})) as {
    ok?: boolean
    workspace?: { id?: string }
    error?: string
  }
  const workspaceId = workspacePayload.workspace?.id
  if (!workspaceResponse.ok || workspacePayload.ok === false || !workspaceId) {
    throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.projectlessTaskPrepareSpaceFailed, workspacePayload.error || studioT("studio.task.prepareSpaceFailed"))
  }

  const conversationResponse = await fetchImpl(
    codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations", workspaceId),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // "New task" is the placeholder shown in the person's language, not a
      // name: the first prompt, then the harness, may still name the task.
      body: JSON.stringify({ title, titleIsPlaceholder: true, projectlessTask: true }),
    },
  )
  const conversationPayload = await conversationResponse.json().catch(() => ({})) as {
    ok?: boolean
    conversation?: CodevalancheWorkspaceConversationSummary
    error?: string
  }
  if (!conversationResponse.ok || conversationPayload.ok !== true || !conversationPayload.conversation) {
    throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.projectlessTaskCreateFailed, conversationPayload.error || studioT("studio.task.createFailed"))
  }
  return { workspaceId, conversation: conversationPayload.conversation }
}

/**
 * A workspace created as task storage BEFORE the role was written on the
 * manifest, recognised from what it actually holds.
 *
 * THE COUNTING IS THE POINT. The previous rule was "some conversation in here
 * carries a binding", and one flagged conversation among 32 was enough to
 * remove a real project from Projects (2026-09-03, D-2). A workspace that
 * Codevalanche created for one task holds THAT TASK and nothing else, so the
 * rule is every loaded conversation, not any. A project with a stray binding
 * fails it on the other 31 rows.
 *
 * Two further guards, each closing a way to be wrong:
 *
 *  - APP-MANAGED ONLY. A workspace in a folder the user chose is theirs, and no
 *    conversation inside it may say otherwise. This is the guard that makes the
 *    rule safe rather than merely narrow.
 *  - AT LEAST ONE LOADED CONVERSATION. An empty map means the sidebar has not
 *    read this workspace yet; classifying "nothing read" as "nothing bound"
 *    would move a project into Tasks for the duration of a load.
 *
 * New installs never reach this: their task workspaces carry the role.
 */
function isLegacyCodevalancheStudioTaskWorkspace(
  workspace: CodevalancheWorkspaceSummary,
  conversations: readonly CodevalancheWorkspaceConversationSummary[] | undefined,
): boolean {
  if (!isCodevalancheAppManagedWorkspace(workspace)) return false
  if (!conversations || conversations.length === 0) return false
  return conversations.every((conversation) =>
    normalizeCodevalancheProjectlessTaskBinding(conversation.projectlessTaskBinding)?.workspaceId
      === workspace.id)
}

/**
 * The workspaces the Tasks section covers.
 *
 * Answered from the workspace's own reserved role, which the manifest carries
 * and the summary brings to the client. Every reserved workspace is covered,
 * including the second half of a bootstrap race — that is what merges a
 * duplicate "Tasks" into the one section instead of leaving it to render as a
 * user project, and it costs no conversation its place.
 *
 * The remembered tasks-home id is honoured so a rename cannot lose the section,
 * and the legacy shape above keeps pre-role installs whole. Nothing is
 * migrated here: moving conversations between workspaces to tidy up the model
 * would be moving the user's work to satisfy an internal preference.
 */
export function listCodevalancheStudioTaskWorkspaces(input: {
  readonly workspaces: readonly CodevalancheWorkspaceSummary[]
  readonly conversationsByWorkspace: Readonly<Record<string, readonly CodevalancheWorkspaceConversationSummary[]>>
  readonly legacyTasksHomeWorkspaceId: string | null
}): readonly CodevalancheWorkspaceSummary[] {
  return input.workspaces.filter((workspace) =>
    isCodevalancheReservedWorkspace(workspace)
    || workspace.id === input.legacyTasksHomeWorkspaceId
    || isLegacyCodevalancheStudioTaskWorkspace(workspace, input.conversationsByWorkspace[workspace.id]))
}

/**
 * One standalone task's own workspace (the `projectless_task` role), as
 * opposed to the shared Tasks home and to the person's projects.
 */
export function isCodevalancheStudioIndividualTaskWorkspace(
  workspace: Pick<CodevalancheWorkspaceSummary, "reservedRole">,
): boolean {
  return normalizeCodevalancheWorkspaceReservedRole(workspace.reservedRole) === "projectless_task"
}

/**
 * The name a person sees for a workspace (exploratory QA, 20 Oct 2026). A
 * task's own workspace is named "Task: <title> (<id>)" for the folder on disk;
 * that name is never shown: it reads "Individual task", as the composer's
 * project chip does.
 */
export function describeCodevalancheStudioWorkspaceName(
  workspace: Pick<CodevalancheWorkspaceSummary, "name" | "reservedRole">,
): string {
  return isCodevalancheStudioIndividualTaskWorkspace(workspace) ? studioT("studio.core.individualTask") : workspace.name
}
