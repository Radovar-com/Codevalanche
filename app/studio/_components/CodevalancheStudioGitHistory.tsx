"use client"

// f44b (pas 2, noaptea 20 nov 2026): the History tab of the Git pane. The last
// commits on this branch; open one to see its files, open a file to read its diff.
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute, type CodevalancheRouteRequestInit } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { ArrowLeft } from "@/components/ui/icons"
import { useCallback, useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/screen-states"
import {
  formatCodevalancheStudioDateTime,
  formatCodevalancheStudioNumber,
  translateCodevalancheStudio as studioT,
} from "@/lib/localization/codevalancheStudioLocalization.ts"
import {
  appendCodevalancheStudioGitHistory,
  buildCodevalancheStudioGitHistoryUrl,
  buildCodevalancheStudioGitOlderHistoryUrl,
  readCodevalancheStudioGitHistory,
  shortCodevalancheStudioGitSha,
  type CodevalancheStudioGitCommitFiles,
  type CodevalancheStudioGitHistoryCommit,
} from "./codevalancheStudioGitHistoryModel"
import { CodevalancheStudioDiff } from "./CodevalancheStudioDiff"

const QUIET = "px-3 py-3 text-platform-caption text-[var(--cv-fg-muted)]"
const META = "text-platform-caption tabular-nums text-[var(--cv-fg-muted)]"
type Loaded<T> = { readonly state: "loading" } | { readonly state: "ready"; readonly value: T } | { readonly state: "failed" }

function CommitMeta({ commit }: { readonly commit: CodevalancheStudioGitHistoryCommit }) {
  return <>{shortCodevalancheStudioGitSha(commit.sha)} · {studioT("studio.git.changes.historyMeta", { author: commit.author, when: formatCodevalancheStudioDateTime(commit.createdAt) })}</>
}

export function CodevalancheStudioGitHistory({ workspaceId, readKey = 0, fetchImpl = requestCodevalancheRoute }: {
  readonly workspaceId: string
  /** Moves when the person asks for the list again. */
  readonly readKey?: number
  readonly fetchImpl?: (route: string, init?: CodevalancheRouteRequestInit) => Promise<Response>
}) {
  const [history, setHistory] = useState<Loaded<readonly CodevalancheStudioGitHistoryCommit[]>>({ state: "loading" })
  const [commit, setCommit] = useState<CodevalancheStudioGitHistoryCommit | null>(null)
  const [files, setFiles] = useState<Loaded<CodevalancheStudioGitCommitFiles> | null>(null)
  const [open, setOpen] = useState<{ path: string; patch: string | null; failed?: boolean } | null>(null)
  const seq = useRef(0)
  /** Older commits than the list shows: none, some to ask for, being read, or not read. */
  const [older, setOlder] = useState<"none" | "more" | "loading" | "failed">("none")
  const listSeq = useRef(0)

  const loadHistory = useCallback(async () => {
    const mine = ++listSeq.current
    setHistory({ state: "loading" })
    try {
      const response = await fetchImpl(buildCodevalancheStudioGitHistoryUrl(workspaceId), { cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
      const body = await response.json() as { ok?: boolean; history?: unknown; more?: unknown }
      if (mine !== listSeq.current) return
      setOlder(body.more === true ? "more" : "none")
      setHistory(response.ok && body.ok ? { state: "ready", value: readCodevalancheStudioGitHistory(body.history) } : { state: "failed" })
    } catch {
      if (mine === listSeq.current) setHistory({ state: "failed" })
    }
  }, [workspaceId, fetchImpl])

  const showOlder = async (shown: readonly CodevalancheStudioGitHistoryCommit[]) => {
    const mine = listSeq.current
    setOlder("loading")
    try {
      const response = await fetchImpl(buildCodevalancheStudioGitOlderHistoryUrl(workspaceId, shown.length), { cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
      const body = await response.json() as { ok?: boolean; history?: unknown; more?: unknown }
      if (mine !== listSeq.current) return
      if (!response.ok || !body.ok) { setOlder("failed"); return }
      setHistory({ state: "ready", value: appendCodevalancheStudioGitHistory(shown, readCodevalancheStudioGitHistory(body.history)) })
      setOlder(body.more === true ? "more" : "none")
    } catch {
      if (mine === listSeq.current) setOlder("failed")
    }
  }

  useEffect(() => { void loadHistory() }, [loadHistory, readKey])

  const openCommit = async (chosen: CodevalancheStudioGitHistoryCommit) => {
    const mine = ++seq.current
    setCommit(chosen)
    setFiles({ state: "loading" })
    setOpen(null)
    try {
      const response = await fetchImpl(buildCodevalancheStudioGitHistoryUrl(workspaceId, chosen.sha), { cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
      const body = await response.json() as { ok?: boolean; commit?: CodevalancheStudioGitCommitFiles }
      if (mine !== seq.current) return
      setFiles(response.ok && body.ok && body.commit ? { state: "ready", value: body.commit } : { state: "failed" })
    } catch {
      if (mine === seq.current) setFiles({ state: "failed" })
    }
  }

  const openFile = async (path: string) => {
    if (!commit) return
    const mine = ++seq.current
    setOpen({ path, patch: null })
    try {
      const response = await fetchImpl(buildCodevalancheStudioGitHistoryUrl(workspaceId, commit.sha, path), { cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
      const body = await response.json() as { ok?: boolean; diff?: { patch: string } }
      if (mine !== seq.current) return
      setOpen(response.ok && body.ok && body.diff ? { path, patch: body.diff.patch } : { path, patch: null, failed: true })
    } catch {
      if (mine === seq.current) setOpen({ path, patch: null, failed: true })
    }
  }

  const back = () => { seq.current += 1; setCommit(null); setFiles(null); setOpen(null) }

  if (commit) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="git-history-commit" data-sha={commit.sha}>
        <div className="flex flex-col gap-1 px-3 pt-3 pb-2">
          <Button variant="ghost" size="sm" type="button" className="self-start" data-testid="git-history-back" onClick={back}>
            <ArrowLeft aria-hidden className="size-[var(--cv-icon)]" />
            {studioT("studio.git.changes.historyBack")}
          </Button>
          <p className="min-w-0 break-words font-medium text-[var(--cv-fg)]">{commit.subject}</p>
          <p className={META}><CommitMeta commit={commit} /></p>
          {files?.state === "ready" ? (
            <p className={META} data-testid="git-history-summary">
              {studioT("studio.git.changes.historySummary", {
                count: formatCodevalancheStudioNumber(files.value.filesChanged),
                added: formatCodevalancheStudioNumber(files.value.linesAdded),
                deleted: formatCodevalancheStudioNumber(files.value.linesDeleted),
              })}
            </p>
          ) : null}
        </div>
        {files === null || files.state === "loading" ? <LoadingState label={studioT("studio.remaining.loadingChanges")} /> : null}
        {files?.state === "failed" ? <ErrorState presentation="panel" testId="git-history-error" message={studioT("studio.git.changes.historyFailed")} retryLabel={studioT("studio.core.retry")} onRetry={() => void openCommit(commit)} /> : null}
        {files?.state === "ready" ? (
          <ul className="min-h-0 overflow-y-auto" data-testid="git-history-files">
            {files.value.files.map((file) => (
              <li key={file.path}>
                <Button variant="native" size="unstyled" type="button" data-testid="git-history-file" data-path={file.path}
                  aria-pressed={open?.path === file.path}
                  className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left ui-hover-surface aria-pressed:bg-[var(--cv-surface-hover)]"
                  onClick={() => void openFile(file.path)}>
                  <span className="min-w-0 flex-1 truncate">{file.path}</span>
                  {file.added !== null ? <span className={`shrink-0 ${META}`}>+{formatCodevalancheStudioNumber(file.added)}</span> : null}
                  {file.deleted !== null ? <span className={`shrink-0 ${META}`}>−{formatCodevalancheStudioNumber(file.deleted)}</span> : null}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {open?.failed ? <ErrorState presentation="panel" testId="git-history-file-error" message={studioT("studio.git.readDiffFailed")} retryLabel={studioT("studio.core.retry")} onRetry={() => void openFile(open.path)} /> : open ? (open.patch === null
          ? <LoadingState label={studioT("studio.remaining.loadingChanges")} />
          : <CodevalancheStudioDiff patch={open.patch} path={open.path} viewportTestId="git-history-diff" />) : null}
      </div>
    )
  }

  if (history.state === "loading") return <LoadingState label={studioT("studio.remaining.loadingChanges")} />
  if (history.state === "failed") {
    return <ErrorState presentation="panel" testId="git-history-error" message={studioT("studio.git.changes.historyFailed")} retryLabel={studioT("studio.core.retry")} onRetry={() => void loadHistory()} />
  }
  if (!history.value.length) return <EmptyState message={studioT("studio.git.changes.historyEmpty")} testId="git-history-empty" variant="inline" className={QUIET} />
  return (
    <ul className="min-h-0 overflow-y-auto py-1" data-testid="git-history">
      {history.value.map((entry) => (
        <li key={entry.sha}>
          <Button variant="native" size="unstyled" type="button" data-testid="git-history-row" data-sha={entry.sha}
            className="flex w-full min-w-0 flex-col items-start gap-0.5 px-3 py-1.5 text-left ui-hover-surface"
            onClick={() => void openCommit(entry)}>
            <span className="w-full min-w-0 truncate text-[var(--cv-fg)]">{entry.subject}</span>
            <span className={`w-full min-w-0 truncate ${META}`}><CommitMeta commit={entry} /></span>
          </Button>
        </li>
      ))}
      {older === "none" ? null : (
        <li className="flex flex-col items-start gap-1 px-3 py-1.5">
          {older === "failed" ? <p role="alert" className={META}>{studioT("studio.git.changes.historyFailed")}</p> : null}
          <Button variant="ghost" size="sm" type="button" data-testid="git-history-older" disabled={older === "loading"} onClick={() => void showOlder(history.value)}>
            {studioT(older === "failed" ? "studio.core.retry" : "studio.core.showMore")}
          </Button>
        </li>
      )}
    </ul>
  )
}
