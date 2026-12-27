"use client"

import { CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useCallback, useEffect, useState } from "react"
import type { CodevalancheWorkspaceActivityPullRequestReadModel } from "@/lib/codevalanche/workspace/workspaceActivityPullRequest.ts"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer.ts"
import { scopeCodevalancheAgentCopyUrl } from "./codevalancheStudioAgentCopyScope.ts"
import { readActivityPullRequest } from "../../../lib/codevalanche/workspace/git/readActivitySnapshot.ts"
import { gitReadMethod, gitViews } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// An Activity PR read can make five GitHub requests without a signed-in account.
export const CODEVALANCHE_ACTIVITY_PR_POLL_MS = 6 * 60_000
const READ_BUDGET_MS = 9_000

type ActivityPullRequestPollingState = {
  phase: "loading" | "ready" | "failed"
  model: CodevalancheWorkspaceActivityPullRequestReadModel | null
  nextCheckAt: number | null
}

const initial: ActivityPullRequestPollingState = { phase: "loading", model: null, nextCheckAt: null }

export function useCodevalancheStudioNativeActivityPullRequest(workspaceId: string, scope: string, enabled: boolean) {
  const [state, setState] = useState<{ scope: string; read: ActivityPullRequestPollingState } | null>(null)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])

  useEffect(() => {
    if (!enabled || !workspaceId) return
    const lifetime = new AbortController()
    const stop = startVisibleCompletionScheduledBrowserPoll(async () => {
      setState(current => ({
        scope,
        read: { phase: "loading", model: current?.scope === scope ? current.read.model : null, nextCheckAt: null },
      }))
      let model: CodevalancheWorkspaceActivityPullRequestReadModel | null = null
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), READ_BUDGET_MS)
      const signal = AbortSignal.any([lifetime.signal, deadline.signal])
      try {
        const read = async () => {
          const response = await requestCodevalancheRoute(scopeCodevalancheAgentCopyUrl(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId)}?view=${gitViews.pullRequest}`), {
            method: gitReadMethod, cache: "no-store", signal, headers: { accept: "application/json" }, timeoutMs: CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS,
          })
          return readActivityPullRequest(await response.json(), workspaceId, response.ok)
        }
        // Some native bridge reads cannot cancel an already dispatched command.
        const aborted = new Promise<null>(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }))
        model = await Promise.race([read(), aborted])
      } catch {
        // A failed read replaces the previous facts, which may belong to a different branch.
        model = null
      } finally {
        clearTimeout(timer)
      }
      if (!lifetime.signal.aborted) {
        const nextCheckAt = Date.now() + CODEVALANCHE_ACTIVITY_PR_POLL_MS
        setState(current => {
          const repository = current?.scope === scope ? current.read.model?.repository : null
          // Keep the GitLab label after a bridge failure without showing old MR facts.
          const unavailableGitLab = repository?.provider === "gitlab"
            ? { available: false, reason: null, repository, pullRequest: null }
            : null
          return { scope, read: { phase: model ? "ready" : "failed", model: model ?? unavailableGitLab, nextCheckAt } }
        })
      }
    }, CODEVALANCHE_ACTIVITY_PR_POLL_MS)
    return () => {
      stop()
      lifetime.abort()
    }
  }, [enabled, revision, scope, workspaceId])

  return { ...(enabled && state?.scope === scope ? state.read : initial), refresh }
}
