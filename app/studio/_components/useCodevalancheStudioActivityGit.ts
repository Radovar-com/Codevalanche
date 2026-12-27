"use client"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS, CODEVALANCHE_ROUTE_NO_LIMIT, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useCallback, useEffect, useReducer, useRef, useState } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts" // #155 (b)
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { useOptionalCodevalancheStudioActivitySnapshot } from "./codevalancheStudioActivitySnapshot.tsx"
import { requestCodevalancheWorkspaceBranchRead } from "./codevalancheStudioWorkspaceBranchEvent.ts"
import { scopeCodevalancheAgentCopyUrl, useCodevalancheStudioAgentCopyConversation } from "./codevalancheStudioAgentCopyScope.ts"
import type { CodevalancheWorkspaceActivityPullRequestReadModel } from "@/lib/codevalanche/workspace/workspaceActivityPullRequest.ts"

import {
  codevalancheStudioIgnoredFilesNotice,
  createCodevalancheStudioActivityGitClientState,
  reduceCodevalancheStudioActivityGitClientState,
  startCodevalancheStudioActivityGitPoll,
  type CodevalancheStudioActivityGitActionName,
} from "./codevalancheStudioActivityGitModel.ts"
import { readGitActivity, readGitActivityResult } from "../../../lib/codevalanche/workspace/git/readGitActivity.ts"
import { readActivityPullRequest } from "../../../lib/codevalanche/workspace/git/readActivitySnapshot.ts"
import { gitReadMethod, gitViews } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export type CodevalancheStudioActivityGitMutationInput =
  | { action: "init"; defaultBranch?: string }
  | { action: "commit"; message: string; confirmDefaultBranch?: boolean }
  | { action: "push"; remote?: string; setUpstream?: boolean; confirmDefaultBranch?: boolean }
  | { action: "pull"; remote?: string; confirmDefaultBranch?: boolean }
  | { action: "commit_and_push"; message: string; remote?: string; setUpstream?: boolean; confirmDefaultBranch?: boolean }
  | { action: "fetch"; remote?: string }
  | { action: "create_branch"; name: string; checkout?: boolean }
  | { action: "checkout_branch"; name: string }

export type CodevalancheStudioActivityPullRequestReadModel = CodevalancheWorkspaceActivityPullRequestReadModel

/** The read or action URL for `endpoint` (`…/git#<conversation>`), scoped to the open agent's copy. */
function activityGitUrl(endpoint: string, query?: string) {
  const base = endpoint.slice(0, endpoint.indexOf("#"))
  return scopeCodevalancheAgentCopyUrl(query ? `${base}?${query}` : base)
}

export function useCodevalancheStudioActivityGit(input: {
  workspaceId: string
  enabled?: boolean
  readGit?: boolean
  readPullRequest?: boolean
}) {
  const shared = useOptionalCodevalancheStudioActivitySnapshot()
  const [client, dispatch] = useReducer(
    reduceCodevalancheStudioActivityGitClientState,
    undefined,
    createCodevalancheStudioActivityGitClientState,
  )
  const [pullRequest, setPullRequest] = useState<CodevalancheStudioActivityPullRequestReadModel | null>(null)
  const [pullRequestPhase, setPullRequestPhase] = useState<"idle" | "loading" | "ready" | "failed">("idle")
  const [pullRequestError, setPullRequestError] = useState<string | null>(null)
  const enabled = input.enabled !== false && Boolean(input.workspaceId)
  const gitEnabled = enabled && input.readGit !== false
  const pullRequestEnabled = enabled && input.readPullRequest !== false
  const separatePullRequest = !shared || shared.nativePullRequest === true
  // SOL-24n 0010: in an agent's conversation the reads and actions are its copy's.
  const copyConversation = useCodevalancheStudioAgentCopyConversation(input.workspaceId)
  const endpoint = `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", input.workspaceId)}#${copyConversation ?? ""}`
  const currentEndpoint = useRef(endpoint)
  currentEndpoint.current = endpoint

  const latestRead = useRef(0)
  const refresh = useCallback(async (options: { silent?: boolean } = {}) => {
    if (!gitEnabled) return
    if (shared) return shared.refresh({ refreshPullRequest: true })
    const sequence = ++latestRead.current
    if (!options.silent) dispatch({ type: "loading" })
    try {
      const response = await requestCodevalancheRoute(activityGitUrl(endpoint, "view=" + gitViews.activity), {
        method: gitReadMethod,
        cache: "no-store",
        timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
        headers: { accept: "application/json" },
      })
      const payload: unknown = await response.json().catch(() => null)
      if (currentEndpoint.current !== endpoint || sequence !== latestRead.current) return
      const state = readGitActivity(payload, response.ok)
      if (!state) throw createCodevalancheStudioRequestError(payload, studioT("studio.git.loadStateFailed"))
      dispatch({ type: "loaded", state })
    } catch (error) {
      if (currentEndpoint.current !== endpoint || sequence !== latestRead.current) return
      dispatch({ type: "load_failed", message: error instanceof Error ? error.message : studioT("studio.git.loadStateFailed") })
    }
  }, [endpoint, gitEnabled, shared])

  const pullRequestScopeRef = useRef(input.workspaceId)
  const pullRequestReadSeq = useRef(0)
  pullRequestScopeRef.current = input.workspaceId
  useEffect(() => { setPullRequest(null); setPullRequestPhase("idle") }, [input.workspaceId])

  const refreshPullRequest = useCallback(async () => {
    if (!pullRequestEnabled) return
    if (!separatePullRequest) return shared?.refresh({ refreshPullRequest: true })
    const scope = pullRequestScopeRef.current
    const seq = ++pullRequestReadSeq.current
    setPullRequestPhase("loading")
    setPullRequestError(null)
    try {
      const response = await requestCodevalancheRoute(activityGitUrl(endpoint, "view=" + gitViews.pullRequest), {
        method: gitReadMethod, cache: "no-store",
        timeoutMs: CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS,
        headers: { accept: "application/json" },
      })
      const model = readActivityPullRequest(await response.json().catch(() => null), scope, response.ok)
      if (!model) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.gitLoadPullRequestStateFailed, studioT("studio.git.loadPullRequestStateFailed"))
      if (scope !== pullRequestScopeRef.current || seq !== pullRequestReadSeq.current) return
      setPullRequest(model)
      setPullRequestPhase("ready")
    } catch {
      if (scope !== pullRequestScopeRef.current || seq !== pullRequestReadSeq.current) return
      setPullRequestPhase("failed")
      setPullRequestError(studioT("studio.git.loadPullRequestStateFailed"))
    }
  }, [endpoint, pullRequestEnabled, separatePullRequest, shared?.refresh])

  useEffect(() => {
    if (!gitEnabled || shared) return
    let firstRead = true
    return startCodevalancheStudioActivityGitPoll(() => {
      const silent = !firstRead
      firstRead = false
      return refresh({ silent })
    })
  }, [gitEnabled, refresh, shared])

  useEffect(() => {
    if (!separatePullRequest) return
    void refreshPullRequest()
  }, [refreshPullRequest, separatePullRequest])

  const mutate = useCallback(async (mutation: CodevalancheStudioActivityGitMutationInput): Promise<boolean | "committed"> => {
    if (!gitEnabled) return false
    latestRead.current++
    dispatch({ type: "mutation_started", action: mutation.action })
    try {
      const response = await requestCodevalancheRoute(activityGitUrl(endpoint), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ surface: "activity_git", ...mutation }),
        // The engine ends a transfer that has gone silent; one that moves data has no other limit.
        ...(["fetch", "pull", "push", "commit_and_push"].includes(mutation.action) ? CODEVALANCHE_ROUTE_NO_LIMIT : {}),
      })
      const payload = readGitActivityResult(await response.json().catch(() => null), response.ok)
      if (currentEndpoint.current !== endpoint) return false
      latestRead.current++
      if (!payload.ok) {
        const code = payload.result?.code ?? payload.code
        const committed = payload.result?.progress?.some((step) => step.phase === "committed") === true
        const reason = code === "status_stale" ? studioT("studio.projects.errors.changed")
          : code === "private_page_staged" ? studioT("studio.git.privatePageStaged")
          : code === "git_remote_refused" ? studioT("studio.git.requestRefused")
          : code === "git_ssh_command_refused" ? studioT("studio.git.sshCommandRefused")
          : code === "commits_on_no_branch" ? studioT("studio.git.commitsOnNoBranch")
          : (code === "ignored_files_in_the_way" && codevalancheStudioIgnoredFilesNotice(payload.result?.files))
          || payload.result?.message || payload.error || studioT("studio.git.actionFailed")
        dispatch({
          type: "mutation_failed",
          state: payload.result?.state,
          message: committed ? `${studioT("studio.git.committedNotPushed")} ${reason}` : reason,
          detail: payload.result?.detail ?? null,
        })
        if (!committed) return false
        // The commit is there although the push is not: the next action starts from it.
        if (shared) void shared.refresh({ force: true, refreshPullRequest: true })
        return "committed"
      }
      dispatch({
        type: "mutation_succeeded",
        state: payload.result.state,
        message: payload.result.push?.lease
          ? `${payload.result.message || studioT("studio.git.actionCompleted")} ${studioT("studio.git.lastPushLeased")}`
          : payload.result.message || studioT("studio.git.actionCompleted"),
      })
      if (mutation.action === "create_branch" || mutation.action === "checkout_branch") requestCodevalancheWorkspaceBranchRead(input.workspaceId)
      if (shared) void shared.refresh({ force: true, refreshPullRequest: true })
      else void refreshPullRequest()
      return true
    } catch (error) {
      if (currentEndpoint.current !== endpoint) return false
      // Ș3: a commit, push or PR the engine never answered says so in the person's language.
      const timedOut = (error as { code?: unknown } | null)?.code === "native_request_timeout"
      dispatch({ type: "mutation_failed", message: timedOut ? studioT("studio.failure.appBusy") : error instanceof Error ? error.message : studioT("studio.git.actionFailed") })
      return false
    }
  }, [endpoint, gitEnabled, input.workspaceId, refreshPullRequest, shared])

  const sharedRepository = shared?.snapshot?.git ?? null
  const projectedClient = shared ? {
    ...client,
    repository: sharedRepository,
    selectedBranch: sharedRepository?.branches.some((branch) => branch.name === client.selectedBranch)
      ? client.selectedBranch : sharedRepository?.currentBranch ?? null,
    phase: client.phase === "running" || client.phase === "succeeded" || (client.phase === "failed" && client.errorMessage)
      ? client.phase : shared.freshness === "loading" ? "loading" as const : sharedRepository ? "ready" as const : "failed" as const,
    readFailed: shared.freshness === "stale" || shared.freshness === "unavailable",
  } : client
  const projectedPullRequestPhase = shared && !separatePullRequest
    ? shared.snapshot ? "ready" as const : shared.freshness === "loading" ? "loading" as const : "failed" as const
    : pullRequestPhase

  return {
    client: projectedClient,
    pullRequest: separatePullRequest ? pullRequest : shared?.snapshot?.pullRequest ?? null,
    pullRequestPhase: projectedPullRequestPhase,
    pullRequestError: separatePullRequest ? pullRequestError : shared?.freshness === "unavailable" ? studioT("studio.git.loadPullRequestStateFailed") : null,
    pullRequestStale: Boolean(shared && (shared.snapshot?.pullRequestRead?.freshness === "stale"
      || (shared.freshness === "stale" && shared.snapshot?.pullRequest.available))),
    pullRequestReadAt: shared?.snapshot?.pullRequestRead?.generatedAt ?? null,
    pullRequestReadReason: shared?.snapshot?.pullRequestRead?.reason ?? null,
    refreshPullRequest,
    refresh,
    mutate,
    selectBranch: (branch: string) => dispatch({ type: "branch_selected", branch }),
    requestConfirmation: (action: CodevalancheStudioActivityGitActionName) => dispatch({ type: "confirmation_requested", action }),
    cancelConfirmation: () => dispatch({ type: "confirmation_cancelled" }),
    dismissResult: () => dispatch({ type: "result_dismissed" }),
  }
}
