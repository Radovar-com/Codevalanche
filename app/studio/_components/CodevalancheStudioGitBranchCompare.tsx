"use client"

// f29 (pas 2, lot 5, 20 Nov 2026): the Compare tab of the Git pane. Pick a branch,
// see every file this branch changed since it left that branch, open one to read its diff.
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute, type CodevalancheRouteRequestInit } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useCallback, useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/screen-states"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  formatCodevalancheStudioNumber,
  translateCodevalancheStudio as studioT,
} from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheGitBranchReadModel } from "@/lib/codevalanche/workspace/git/gitStatusWorktrees"
import {
  buildCodevalancheStudioGitCompareUrl,
  listCodevalancheStudioGitCompareBases,
  pickCodevalancheStudioGitCompareBase,
  type CodevalancheStudioGitCompareResult,
} from "./codevalancheStudioGitBranchCompareModel"
import { CodevalancheStudioDiff } from "./CodevalancheStudioDiff"
import { scopeCodevalancheAgentCopyUrl } from "./codevalancheStudioAgentCopyScope.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const QUIET = "px-3 py-3 text-platform-caption text-[var(--cv-fg-muted)]"
type Loaded<T> = { readonly state: "loading" } | { readonly state: "ready"; readonly value: T } | { readonly state: "failed" }

export function CodevalancheStudioGitBranchCompare({ workspaceId, readKey = 0, fetchImpl = requestCodevalancheRoute }: {
  readonly workspaceId: string
  /** Moves when the person asks for the comparison again. */
  readonly readKey?: number
  readonly fetchImpl?: (route: string, init?: CodevalancheRouteRequestInit) => Promise<Response>
}) {
  const [branches, setBranches] = useState<Loaded<CodevalancheGitBranchReadModel>>({ state: "loading" })
  const [base, setBase] = useState<string | null>(null)
  const [compare, setCompare] = useState<Loaded<CodevalancheStudioGitCompareResult> | null>(null)
  const [open, setOpen] = useState<{ path: string; patch: string | null; failed?: boolean } | null>(null)
  const seq = useRef(0)
  const [branchRead, setBranchRead] = useState(0)

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const response = await fetchImpl(scopeCodevalancheAgentCopyUrl(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId)}?view=branches`), { cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
        const body = await response.json() as { ok?: boolean; branches?: CodevalancheGitBranchReadModel }
        if (!live) return
        if (!response.ok || !body.ok || !body.branches) { setBranches({ state: "failed" }); return }
        setBranches({ state: "ready", value: body.branches })
        setBase((current) => current ?? pickCodevalancheStudioGitCompareBase(body.branches!))
      } catch {
        if (live) setBranches({ state: "failed" })
      }
    })()
    return () => { live = false }
  }, [workspaceId, fetchImpl, readKey, branchRead])

  const load = useCallback(async (chosen: string) => {
    const mine = ++seq.current
    setCompare({ state: "loading" })
    setOpen(null)
    try {
      const response = await fetchImpl(buildCodevalancheStudioGitCompareUrl(workspaceId, chosen), { cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
      const body = await response.json() as { ok?: boolean; compare?: CodevalancheStudioGitCompareResult }
      if (mine !== seq.current) return
      setCompare(response.ok && body.ok && body.compare ? { state: "ready", value: body.compare } : { state: "failed" })
    } catch {
      if (mine === seq.current) setCompare({ state: "failed" })
    }
  }, [workspaceId, fetchImpl])

  useEffect(() => { if (base) void load(base) }, [base, load, readKey])

  const openFile = async (path: string) => {
    if (!base) return
    const mine = ++seq.current
    setOpen({ path, patch: null })
    try {
      const response = await fetchImpl(buildCodevalancheStudioGitCompareUrl(workspaceId, base, path), { cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
      const body = await response.json() as { ok?: boolean; diff?: { patch: string } }
      if (mine !== seq.current) return
      setOpen(response.ok && body.ok && body.diff ? { path, patch: body.diff.patch } : { path, patch: null, failed: true })
    } catch {
      if (mine === seq.current) setOpen({ path, patch: null, failed: true })
    }
  }

  if (branches.state === "loading") return <LoadingState label={studioT("studio.git.branches.reading")} />
  const bases = branches.state === "ready" ? listCodevalancheStudioGitCompareBases(branches.value) : []
  if (branches.state === "failed") {
    return <ErrorState presentation="panel" testId="git-compare-error" message={studioT("studio.git.changes.compareFailed")} retryLabel={studioT("studio.core.retry")} onRetry={() => { setBranches({ state: "loading" }); setBranchRead((count) => count + 1) }} />
  }
  if (!bases.length || !base) {
    return <EmptyState message={studioT("studio.git.changes.compareNoBase")} testId="git-compare-no-base" variant="inline" className={QUIET} />
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="git-compare">
      <div className="flex flex-col gap-2 px-3 pt-3 pb-2">
        <Select value={base} onValueChange={setBase}>
          <SelectTrigger aria-label={studioT("studio.git.changes.compareBase")} className="min-w-0" data-testid="git-compare-base">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {bases.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
          </SelectContent>
        </Select>
        {compare?.state === "ready" && compare.value.files.length ? (
          <p className="text-platform-caption text-[var(--cv-fg-muted)] tabular-nums" data-testid="git-compare-summary">
            {studioT("studio.git.changes.compareSummary", {
              count: formatCodevalancheStudioNumber(compare.value.filesChanged),
              added: formatCodevalancheStudioNumber(compare.value.linesAdded),
              deleted: formatCodevalancheStudioNumber(compare.value.linesDeleted),
              base: compare.value.base,
            })}
          </p>
        ) : null}
      </div>
      {compare === null || compare.state === "loading" ? <LoadingState label={studioT("studio.remaining.loadingChanges")} /> : null}
      {compare?.state === "failed" ? <ErrorState presentation="panel" testId="git-compare-error" message={studioT("studio.git.changes.compareFailed")} retryLabel={studioT("studio.core.retry")} onRetry={() => void load(base)} /> : null}
      {compare?.state === "ready" && !compare.value.files.length
        ? <EmptyState message={studioT("studio.git.changes.compareEmpty", { base: compare.value.base })} testId="git-compare-empty" variant="inline" className={QUIET} /> : null}
      {compare?.state === "ready" && compare.value.files.length ? (
        <ul className="min-h-0 overflow-y-auto" data-testid="git-compare-files">
          {compare.value.files.map((file) => (
            <li key={file.path}>
              <Button variant="native" size="unstyled" type="button" data-testid="git-compare-file" data-path={file.path}
                aria-pressed={open?.path === file.path}
                className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left ui-hover-surface aria-pressed:bg-[var(--cv-surface-hover)]"
                onClick={() => void openFile(file.path)}>
                <span className="min-w-0 flex-1 truncate">{file.path}</span>
                {file.added !== null ? <span className="shrink-0 text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">+{formatCodevalancheStudioNumber(file.added)}</span> : null}
                {file.deleted !== null ? <span className="shrink-0 text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">−{formatCodevalancheStudioNumber(file.deleted)}</span> : null}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {open?.failed ? <ErrorState presentation="panel" testId="git-compare-file-error" message={studioT("studio.git.readDiffFailed")} retryLabel={studioT("studio.core.retry")} onRetry={() => void openFile(open.path)} /> : open ? (open.patch === null
        ? <LoadingState label={studioT("studio.remaining.loadingChanges")} />
        : <CodevalancheStudioDiff patch={open.patch} path={open.path} viewportTestId="git-compare-diff" />) : null}
    </div>
  )
}
