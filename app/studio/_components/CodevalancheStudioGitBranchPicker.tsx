"use client"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"

import {
  buildCodevalancheStudioGitBranchesView,
  type CodevalancheStudioGitBranchesResponse,
} from "@/app/studio/_components/codevalancheStudioGitBranchesModel"
import { scopeCodevalancheAgentCopyUrl } from "./codevalancheStudioAgentCopyScope.ts"
import { watchGitPicker } from "../../../lib/codevalanche/workspace/git/readGitViews.ts"
import { gitViews } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

/**
 * Branch and worktree picker.
 *
 * Read-only, and structurally so: the only network call it can make is a GET,
 * and the sterile Git door underneath refuses every mutating `worktree`
 * subcommand by name. Selecting a branch reports the selection upward (the
 * Changes panel switches to it); this component never checks anything out itself.
 */
export function CodevalancheStudioGitBranchPicker(input: {
  readonly workspaceId: string | null
  readonly currentWorktreePath?: string | null
  /** Moves when the person asks for the list again. */
  readonly readKey?: number
  readonly onSelect?: (refName: string) => void
  readonly fetchImpl?: typeof fetch
}) {
  const workspaceId = input.workspaceId
  const request = input.fetchImpl ?? requestRouteWithin
  const { translator } = useCodevalancheStudioLocalization()
  const read = useMemo(() => ({ workspaceId, request, key: input.readKey }), [workspaceId, request, input.readKey])
  const [page, setPage] = useState<{ read: typeof read; response: CodevalancheStudioGitBranchesResponse } | null>(null)
  const response = page?.read === read ? page.response : null

  const incomplete = response?.ok && response.incomplete
  const view = useMemo(
    () => buildCodevalancheStudioGitBranchesView({
      response,
      currentWorktreePath: input.currentWorktreePath ?? null,
    }),
    [response, input.currentWorktreePath, translator],
  )

  useEffect(() => {
    if (!read.workspaceId) return
    const route = scopeCodevalancheAgentCopyUrl(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", read.workspaceId)}?view=${gitViews.branches}`)
    return watchGitPicker(read.request, route, result => {
      setPage({ read, response: result ?? {
        ok: false, code: "branches_unavailable", error: studioT("studio.remaining.couldNotReachCodevalancheToReadBranches"),
      } })
    })
  }, [read])

  return (
    <section data-testid="git-branch-picker" className="flex min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <h3 className="text-xs uppercase">{studioT("studio.remaining.branches")}</h3>
        <span data-testid="git-branch-picker-summary" className="text-xs">{view.summary}</span>
      </div>

      {view.kind === "unavailable" ? (
        <p className="px-3 py-2" role="alert" data-testid="git-branch-picker-refusal" data-error-code={view.code}>
          {view.summary}
        </p>
      ) : null}

      {view.kind === "ready" ? (
        <>
          {incomplete ? <p role="alert">{studioT("studio.git.branches.readFailed")}</p> : null}
          <ul className="min-h-0 flex-1 overflow-auto">
            {view.branches.map((branch) => (
              <li key={branch.rowKey} data-testid={`git-branch-${branch.shortName}`}>
                {/* Without somewhere to report the choice, a row is text and not a button that does nothing. */}
                {!input.onSelect || incomplete ? <div className="px-3 py-1 [overflow-wrap:anywhere]" title={branch.blockedReason ?? undefined}
                  data-is-head={branch.isHead ? "true" : "false"}>
                  <span>{branch.shortName}</span>
                  <span className="block text-xs">{branch.detail}</span>
                </div> : <Button
                  variant="unstyled"
                  size="unstyled"
                  type="button"
                  className="block w-full whitespace-normal rounded-none px-3 py-1 text-start text-[length:inherit] leading-[inherit] font-normal [overflow-wrap:anywhere] ui-hover-surface focus-visible:ring-inset focus-visible:ring-offset-0 disabled:pointer-events-auto"
                  disabled={!branch.selectable}
                  title={branch.blockedReason ?? undefined}
                  data-disabled-reason={branch.blockedReason ?? ""}
                  data-is-head={branch.isHead ? "true" : "false"}
                  onClick={() => input.onSelect?.(branch.refName)}
                >
                  <span>{branch.shortName}</span>
                  <span className="block text-xs">{branch.detail}</span>
                </Button>}
              </li>
            ))}
          </ul>
          <ul className="border-t" data-testid="git-worktree-list">
            {view.worktrees.map((worktree) => (
              <li key={worktree.rowKey} className="flex min-w-0 items-baseline gap-2 px-3 py-1 text-xs" data-testid={`git-worktree-${worktree.rowKey}`} title={worktree.path}>
                {/* 1.1.36, bug 13: the branch first; of the folder only its name (the full path on hover), never a raw absolute path as the text. */}
                <span className="shrink-0 font-medium text-[var(--cv-fg)]">{worktree.detail}</span>
                <span className="min-w-0 truncate text-[var(--cv-fg-muted)]">{worktree.path.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop()}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  )
}
