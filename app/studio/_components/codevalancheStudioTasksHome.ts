"use client"
import { readCreatedProject } from "../../../lib/generated/contracts/workspace-routes/project-reads.ts"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts" // #155 (b)
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import {
  CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_NAME,
  readCodevalancheStudioSidebarOrganizerState,
  resolveTasksHomeWorkspace,
  writeCodevalancheStudioSidebarOrganizerState,
} from "./codevalancheStudioSidebarOrganizerModel.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * The single owner of the reserved "Tasks" workspace.
 *
 * A task that lives outside any project still has to run somewhere — every
 * agent run writes to a workspace root. So an individual task lives in one
 * reserved workspace which the sidebar renders as the Tasks section instead of
 * as a project row.
 *
 * Both callers (the sidebar's New task menu and the composer's project picker)
 * go through this function, so the reserved workspace has exactly one creation
 * site, one name, and one place where its id is remembered.
 *
 * THE WORKSPACE IS NOT CREATED HERE ANY MORE. A local "look, then create" is
 * not idempotent no matter where it lives: on one first run these two callers
 * raced and left two workspaces named "Tasks" 482 ms apart, and the loser
 * rendered as a user project (2026-09-03, D-3). The request now asks for the
 * RESERVED workspace by role, and the route serialises that ask against a
 * durable check, so "already exists" and "just created" are the same answer.
 *
 * The in-flight promise below is the local half of the same idea. It does not
 * make the operation safe — the route does that, and it also covers two
 * windows — but it stops this tab from issuing a second request while the
 * first is still open.
 */
let pendingTasksHomeBootstrap: Promise<string> | null = null

export async function ensureCodevalancheStudioTasksHomeWorkspaceId(input: {
  workspaces: readonly CodevalancheWorkspaceSummary[]
  rememberedWorkspaceId: string | null
}): Promise<string> {
  const existing = resolveTasksHomeWorkspace(input.workspaces, input.rememberedWorkspaceId)
  if (existing) {
    rememberCodevalancheStudioTasksHomeWorkspaceId(existing.id)
    return existing.id
  }
  pendingTasksHomeBootstrap ??= requestCodevalancheStudioTasksHomeWorkspace()
    .finally(() => { pendingTasksHomeBootstrap = null })
  return pendingTasksHomeBootstrap
}

async function requestCodevalancheStudioTasksHomeWorkspace(): Promise<string> {
  const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces"), {
    method: "POST",
    timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: CODEVALANCHE_STUDIO_TASKS_HOME_WORKSPACE_NAME,
      templateId: "general_code_project",
      fidelityMode: "close",
      primarySource: "src_prompt",
      brief: "Standalone tasks that live outside any project.",
      // The whole request. Everything above is what to use IF one has to be
      // created; this is what makes the route answer with the existing one
      // instead of a second.
      reservedRole: "tasks_home",
    }),
  })
  const payload = await readCreatedProject(response, { role: "tasks_home" })
  if (!payload.ok) {
    throw createCodevalancheStudioRequestError(payload, studioT("studio.controls.project.tasksHomeFailed"))
  }
  const createdId = payload.workspace.id
  rememberCodevalancheStudioTasksHomeWorkspaceId(createdId)
  return createdId
}

/**
 * Persists which workspace homes individual tasks. Remembering it by id is
 * what lets the user rename that workspace without the Tasks section falling
 * back to a project row.
 */
function rememberCodevalancheStudioTasksHomeWorkspaceId(workspaceId: string) {
  if (typeof window === "undefined") return
  const state = readCodevalancheStudioSidebarOrganizerState(window.localStorage)
  if (state.tasksHomeWorkspaceId === workspaceId) return
  writeCodevalancheStudioSidebarOrganizerState(window.localStorage, {
    ...state,
    tasksHomeWorkspaceId: workspaceId,
  })
}
