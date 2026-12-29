"use client"

// f44b (pas 2, noaptea 20 nov 2026): the History tab of the Git pane. The last
// commits on this branch; open one to see its files, open a file to read its diff.
import { requestCodevalancheRoute, type CodevalancheRouteRequestInit } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { requestGitView, readGitPage, readGitCommit, readGitPatch } from "../../../lib/codevalanche/workspace/git/readGitViews.ts"
import { ArrowLeft } from "@/components/ui/icons"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"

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
  shortCodevalancheStudioGitSha,
  type CodevalancheStudioGitCommitFiles,
  type CodevalancheStudioGitHistoryCommit,
} from "./codevalancheStudioGitHistoryModel"
import { CodevalancheStudioDiff } from "./CodevalancheStudioDiff"

const QUIET = "px-3 py-3 text-platform-caption text-[var(--cv-fg-muted)]"
const META = "text-platform-caption tabular-nums text-[var(--cv-fg-muted)]"
/** The commits shown, and whether one among them could not be read. */
type ShownHistory = { readonly commits: readonly CodevalancheStudioGitHistoryCommit[]; readonly incomplete: boolean }
type Loaded<T> = { readonly state: "loading" } | { readonly state: "ready"; readonly value: T } | { readonly state: "failed" }

function CommitMeta({ commit }: { readonly commit: CodevalancheStudioGitHistoryCommit }) {
  const parts = studioT("studio.git.changes.historyMeta", { author: "{author}", when: "{when}" }).split(/(\{author\}|\{when\})/u)
  return <><bdi dir="ltr">{shortCodevalancheStudioGitSha(commit.sha)}</bdi> · {parts.map((part, index) =>
    part === "{author}" ? <bdi key={index}>{commit.author}</bdi>
      : part === "{when}" ? <bdi key={index}>{formatCodevalancheStudioDateTime(commit.createdAt)}</bdi>
        : part)}</>
}

function CommitPath({ path }: { readonly path: string }) {
  const start = path.lastIndexOf("/") + 1
  return <bdi dir="ltr" className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{path.slice(0, start)}<wbr />{path.slice(start)}</bdi>
}

export function CodevalancheStudioGitHistory({ workspaceId, readKey = 0, fetchImpl = requestCodevalancheRoute }: {
  readonly workspaceId: string
  /** Moves when the person asks for the list again. */
  readonly readKey?: number
  readonly fetchImpl?: (route: string, init?: CodevalancheRouteRequestInit) => Promise<Response>
}) {
  const [history, setHistory] = useState<Loaded<ShownHistory>>({ state: "loading" })
  const [commit, setCommit] = useState<CodevalancheStudioGitHistoryCommit | null>(null)
  const [files, setFiles] = useState<Loaded<CodevalancheStudioGitCommitFiles> | null>(null)
  const [open, setOpen] = useState<{ path: string; patch: string | null; failed?: boolean } | null>(null)
  const seq = useRef(0)
  /** Older commits than the list shows: none, some to ask for, being read, or not read. */
  const [older, setOlder] = useState<"none" | "more" | "loading" | "failed">("none")
  const consumed = useRef(0)
  const listSeq = useRef(0)
  const listRef = useRef<HTMLUListElement>(null)
  const olderButton = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<{ sha: string; top: number } | null>(null)

  useLayoutEffect(() => {
    if (older === "failed" && olderButton.current === document.activeElement) {
      olderButton.current?.scrollIntoView({ block: "nearest", inline: "nearest" })
    }
    if (commit || history.state === "loading" || !returnTo.current) return
    const { sha, top } = returnTo.current
    returnTo.current = null
    const list = listRef.current
    if (!list || (document.activeElement !== document.body && document.activeElement !== olderButton.current)) return
    const row = list.querySelector<HTMLButtonElement>(`button[data-sha="${sha}"]`)
    if (!row) return
    list.scrollTop = top
    row.focus({ preventScroll: true })
    row.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [commit, history, older])

  const loadHistory = useCallback(async () => {
    const mine = ++listSeq.current
    setHistory({ state: "loading" })
    try {
      const body = await requestGitView(fetchImpl, buildCodevalancheStudioGitHistoryUrl(workspaceId), readGitPage)
      if (mine !== listSeq.current) return
      setOlder(body.more === true ? "more" : "none")
      consumed.current = body.consumed
      setHistory({ state: "ready", value: { commits: body.history, incomplete: body.incomplete } })
    } catch {
      if (mine === listSeq.current) setHistory({ state: "failed" })
    }
  }, [workspaceId, fetchImpl])

  const showOlder = async (shown: ShownHistory) => {
    if (older === "loading") return
    const mine = listSeq.current
    setOlder("loading")
    try {
      const body = await requestGitView(fetchImpl, buildCodevalancheStudioGitOlderHistoryUrl(workspaceId, consumed.current), readGitPage)
      if (mine !== listSeq.current) return
      consumed.current += body.consumed
      const commits = appendCodevalancheStudioGitHistory(shown.commits, body.history)
      // Only carry on from the paging control if the reader is still there.
      if (olderButton.current && document.activeElement === olderButton.current && listRef.current) {
        const next = commits[shown.commits.length] ?? (body.more === true ? null : shown.commits.at(-1))
        if (next) returnTo.current = { sha: next.sha, top: listRef.current.scrollTop }
      }
      setHistory({ state: "ready", value: { commits, incomplete: shown.incomplete || body.incomplete } })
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
      const body = await requestGitView(fetchImpl, buildCodevalancheStudioGitHistoryUrl(workspaceId, chosen.sha), readGitCommit)
      if (mine !== seq.current) return
      setFiles({ state: "ready", value: body })
    } catch {
      if (mine === seq.current) setFiles({ state: "failed" })
    }
  }

  const openFile = async (path: string) => {
    if (!commit) return
    const mine = ++seq.current
    setOpen({ path, patch: null })
    try {
      const body = await requestGitView(fetchImpl, buildCodevalancheStudioGitHistoryUrl(workspaceId, commit.sha, path), readGitPatch)
      if (mine !== seq.current) return
      setOpen({ path, patch: body })
    } catch {
      if (mine === seq.current) setOpen({ path, patch: null, failed: true })
    }
  }

  const back = () => { seq.current += 1; setCommit(null); setFiles(null); setOpen(null) }

  if (commit) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="git-history-commit" data-sha={commit.sha}>
        <div className="flex flex-col gap-1 px-3 pt-3 pb-2">
          <Button autoFocus variant="ghost" size="sm" type="button" className="self-start" data-testid="git-history-back" onClick={back}>
            <ArrowLeft aria-hidden className="size-[var(--cv-icon)]" />
            {studioT("studio.git.changes.historyBack")}
          </Button>
          <p className="min-w-0 break-words font-medium text-[var(--cv-fg)]">{commit.subject}</p>
          <p className={META}><CommitMeta commit={commit} /></p>
          {files?.state === "ready" && !files.value.incomplete ? (
            <p className={META} data-testid="git-history-summary">
              {studioT("studio.git.changes.historySummary", {
                count: formatCodevalancheStudioNumber(files.value.filesChanged),
                added: formatCodevalancheStudioNumber(files.value.linesAdded),
                deleted: formatCodevalancheStudioNumber(files.value.linesDeleted),
              }).split(/([+−]\p{Nd}+(?:[\p{P}\p{Zs}]\p{Nd}+)*)/u).map((part, index) =>
                index % 2 ? <bdi key={index} dir="ltr">{part}</bdi> : part)}
            </p>
          ) : null}
        </div>
        {files === null || files.state === "loading" ? <LoadingState label={studioT("studio.remaining.loadingChanges")} /> : null}
        {files?.state === "failed" || (files?.state === "ready" && files.value.incomplete) ? <ErrorState presentation="panel" testId="git-history-error" message={studioT("studio.git.changes.historyFailed")} retryLabel={studioT("studio.core.retry")} onRetry={() => void openCommit(commit)} /> : null}
        {files?.state === "ready" ? (
          <ul className="min-h-0 overflow-y-auto" data-testid="git-history-files">
            {files.value.files.map((file) => (
              <li key={file.path}>
                <Button variant="native" size="unstyled" type="button" data-testid="git-history-file" data-path={file.path}
                  aria-pressed={open?.path === file.path}
                  className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left ui-hover-surface aria-pressed:bg-[var(--cv-surface-hover)]"
                  onClick={() => void openFile(file.path)}>
                  <CommitPath path={file.path} />
                  {file.added !== null ? <bdi dir="ltr" className={`shrink-0 ${META}`}>+{formatCodevalancheStudioNumber(file.added)}</bdi> : null}
                  {file.deleted !== null ? <bdi dir="ltr" className={`shrink-0 ${META}`}>−{formatCodevalancheStudioNumber(file.deleted)}</bdi> : null}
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
  if (!history.value.commits.length && !history.value.incomplete) return <EmptyState message={studioT("studio.git.changes.historyEmpty")} testId="git-history-empty" variant="inline" className={QUIET} />
  return (
    <ul ref={listRef} className="min-h-0 overflow-y-auto py-1" data-testid="git-history">
      {history.value.incomplete ? <li role="alert" className={META}>{studioT("studio.git.changes.historyFailed")}</li> : null}
      {history.value.commits.map((entry) => (
        <li key={entry.sha}>
          <Button variant="native" size="unstyled" type="button" data-testid="git-history-row" data-sha={entry.sha}
            className="flex w-full min-w-0 flex-col items-start gap-0.5 px-3 py-1.5 text-left ui-hover-surface"
            onClick={() => {
              returnTo.current = { sha: entry.sha, top: listRef.current?.scrollTop ?? 0 }
              void openCommit(entry)
            }}>
            <span className="w-full min-w-0 truncate text-[var(--cv-fg)]">{entry.subject}</span>
            <span className={`w-full min-w-0 truncate ${META}`}><CommitMeta commit={entry} /></span>
          </Button>
        </li>
      ))}
      {older === "none" ? null : (
        <li className="flex flex-col items-start gap-1 px-3 py-1.5">
          {older === "failed" ? <p role="alert" className={META}>{studioT("studio.git.changes.historyFailed")}</p> : null}
          <Button ref={olderButton} variant="ghost" size="sm" type="button" data-testid="git-history-older" aria-disabled={older === "loading"} onClick={() => void showOlder(history.value)}>
            {studioT(older === "failed" ? "studio.core.retry" : "studio.core.showMore")}
          </Button>
        </li>
      )}
    </ul>
  )
}
