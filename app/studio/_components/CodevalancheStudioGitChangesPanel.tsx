"use client"

import { replyJson } from "./replyJson.ts"
import { readGitChangesResult, readGitFileDiff, type GitCommitReceipt as CommitReceipt, type ReviewedHunk } from "../../../lib/codevalanche/workspace/git/readGitActions.ts"
import { readGitActivityResult } from "../../../lib/codevalanche/workspace/git/readGitActivity.ts"
import { readGitStatus } from "../../../lib/codevalanche/workspace/git/readGitStatus.ts"
import { gitReadMethod, gitViews } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { AlertDialogSurface } from "@/components/ui/dialog"
import { BusyIndicator, LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import {
  formatCodevalancheStudioNumber,
  translateCodevalancheStudio as studioT,
} from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { joinCodevalancheFailureDetail } from "@/lib/agent/codevalancheUserFacingFailure.ts"
import { CodevalancheStudioFailureText } from "@/app/studio/_components/CodevalancheStudioFailureText"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { TooltipProvider } from "@/components/ui/tooltip"

import {
  openCodevalancheDesktopExternalWithBrowserFallback,
  resolveCodevalancheDesktopExternalHost,
} from "@/lib/desktop/codevalancheDesktopHostContract"
import {
  CODEVALANCHE_STUDIO_GIT_INSTALL_URL,
  buildCodevalancheStudioGitChangesView,
  buildCodevalancheStudioGitChangesDiffStats,
  buildCodevalancheStudioGitInitializeRequest,
  describeCodevalancheStudioGitCommitResult,
  buildCodevalancheStudioGitSelectedCommit,
  resolveCodevalancheStudioGitCommitGate,
  isCodevalancheStudioGitRepositoryAbsent,
  resolveCodevalancheStudioGitChangesPanelState,
  type CodevalancheStudioGitChangeGroup,
  type CodevalancheStudioGitChangesSnapshot,
} from "@/app/studio/_components/codevalancheStudioGitChangesModel"
import {
  buildCodevalancheStudioGitDiscardHunkRequest,
  buildCodevalancheStudioGitDiscardRequest,
  isCodevalancheStudioGitDiscardPromptCurrent,
  openCodevalancheStudioGitDiscardPrompt,
  type CodevalancheStudioGitDiscardHunkPrompt,
  type CodevalancheStudioGitDiscardPrompt,
} from "@/app/studio/_components/codevalancheStudioGitDiscardConfirmation"
import { CodevalancheStudioGitBranchPicker } from "@/app/studio/_components/CodevalancheStudioGitBranchPicker"
import { CodevalancheStudioGitPullRequestsPanel } from "@/app/studio/_components/CodevalancheStudioGitPullRequestsPanel"
import { CodevalancheStudioGitBranchCompare } from "@/app/studio/_components/CodevalancheStudioGitBranchCompare"
import { CodevalancheStudioGitHistory } from "@/app/studio/_components/CodevalancheStudioGitHistory"
import { CodevalancheStudioDiff, type CodevalancheStudioDiffProps } from "./CodevalancheStudioDiff"
import {
  CodevalancheStudioEditableGitChangesDiff,
  CodevalancheStudioGitChangesRefreshButton,
} from "./CodevalancheStudioDiffFragmentEditor"
import { CodevalancheStudioGitChangesDiffStatsSummary } from "./CodevalancheStudioGitChangesDiffStatsSummary"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTabs } from "./CodevalancheStudioPaneChrome.tsx"
import {
  codevalancheStudioGitStatusLetter,
  deriveCodevalancheStudioGitSelectionControls,
  layoutCodevalancheStudioGitChanges,
  shownCodevalancheStudioGitSelection,
  splitCodevalancheStudioGitPath,
  summarizeCodevalancheStudioGitChanges,
  type CodevalancheStudioGitChangesScope,
} from "./codevalancheStudioGitChangesLayout"
import { useCodevalancheStudioConversationTouchedFiles, useCodevalancheStudioConversationTouchedOlderRemaining } from "./codevalancheStudioConversationTouchedFiles"
import { useCodevalancheStudioGitLineComment } from "./useCodevalancheStudioGitLineComment.ts"
import { useCodevalancheStudioGitBranchSwitch } from "./useCodevalancheStudioGitBranchSwitch.ts"
import { useCodevalancheStudioGitChangesAnnounced, useCodevalancheStudioGitChangesFollow } from "./useCodevalancheStudioGitChangesFollow.ts"
import { useCodevalancheStudioKeptGitText } from "./useCodevalancheStudioKeptGitText.ts"
import type {
  CodevalancheDiffWhitespaceControl,
  CodevalancheDiffWhitespaceOverride,
} from "@/lib/desktop/git/index.ts"
import { scopeCodevalancheAgentCopyUrl, useCodevalancheStudioAgentCopyConversation } from "./codevalancheStudioAgentCopyScope.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a read the engine never answers ends at 35 s. A commit
// or a discard keeps the door's own limit for changes: the engine goes on with it after we stop waiting.
const requestRouteWithin: typeof fetch = (route, init) =>
  requestCodevalancheRoute(route, init?.method === "POST" ? init : { ...init, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })

// Keep the original zero-padding actions and inherited Git typography.
const gitUrl = (workspaceId: string) => scopeCodevalancheAgentCopyUrl(codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId))
const openPullRequestUrl = (workspaceId: string, branch: string) => scopeCodevalancheAgentCopyUrl(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/pull-requests", workspaceId)}?state=open&headRefName=${encodeURIComponent(branch)}&limit=1`)
const changesUrl = (workspaceId: string) => scopeCodevalancheAgentCopyUrl(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId)}?view=${gitViews.changes}`)
const GIT_ACTION_CLASS = "cv-text-target whitespace-normal rounded-[var(--cv-radius-control)] text-[length:inherit] leading-[inherit] font-normal ui-hover-surface focus-visible:ring-inset focus-visible:ring-offset-0 disabled:pointer-events-auto"

// #191: `message` is always Codevalanche's own sentence; the server's code and words (git's output)
// are `detail`, folded under Details.
type PanelError = { code: string | null; message: string; detail?: string | null; repositoryRoot?: string }

/** Each group's name and its empty line, as sentences rather than Git's raw group word. */
const CODEVALANCHE_STUDIO_GIT_GROUP_LABEL_KEYS: Record<CodevalancheStudioGitChangeGroup, CodevalancheStudioLocaleKey> = {
  staged: "studio.git.group.staged",
  unstaged: "studio.git.group.unstaged",
  untracked: "studio.git.group.untracked",
}

/**
 * The Changes workbench. It renders what the server says and asks the server to
 * act; it never runs Git, never reaches the filesystem, and never decides that
 * something was committed. Every mutation carries the status token the user was
 * actually looking at, so a stale panel is refused rather than obeyed.
 */
type GitChangesPanelInput = {
  readonly workspaceId: string | null
  readonly conversationId?: string | null
  /** The pane's own controls (maximize, close): the panel then draws the pane's header itself. */
  readonly headerControls?: ReactNode
  /** A request source supplied by a caller with an isolated working tree. */
  readonly fetchImpl?: typeof fetch
  /** The pull request panel has its own live publishing and watch transport. */
  readonly showPullRequests?: boolean
}

export function CodevalancheStudioGitChangesPanel(input: GitChangesPanelInput) {
  // The active worker pane can change the Git destination without changing the project or main chat.
  const copy = useCodevalancheStudioAgentCopyConversation(input.workspaceId ?? "")
  const [positions] = useState<NonNullable<CodevalancheStudioDiffProps["readingPlace"]>["positions"]>(() => new Map())
  const scope = JSON.stringify([input.workspaceId, copy])
  return <CodevalancheStudioGitChangesWorkspacePanel key={scope} {...input} readingPlace={{ positions, key: scope }}/>
}

type PanelTab = "changes" | "branches" | "compare" | "history"

function CodevalancheStudioGitChangesWorkspacePanel(input: GitChangesPanelInput & { readingPlace: NonNullable<CodevalancheStudioDiffProps["readingPlace"]> }) {
  const workspaceId = input.workspaceId
  const request = input.fetchImpl ?? requestRouteWithin
  const [snapshot, setSnapshot] = useState<CodevalancheStudioGitChangesSnapshot | null>(null)
  const [lastReadAt, setLastReadAt] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<PanelError | null>(null)
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set())
  const [activeRowKey, setActiveRowKey] = useState<string | null>(null)
  // Keep the server's whitespace decision with the patch that used it.
  const [diff, setDiff] = useState<{
    rowKey: string
    group: CodevalancheStudioGitChangeGroup
    path: string
    patch: string
    whitespaceControl: CodevalancheDiffWhitespaceControl | null
    defaultIgnoreWhitespace?: boolean
    hunks: ReviewedHunk[]
    hunksHidden: boolean
    binary: boolean
  } | null>(null)
  const { text: commitMessage = "", keep: keepCommitMessage, forget: forgetCommitMessage, sending: committing, track: trackCommit,
  } = useCodevalancheStudioKeptGitText<string>(workspaceId, "commit")
  /**
   * The discard question, bound to the version it was asked about.
   *
   * It used to be the paths alone, and the confirm read the token off whatever
   * snapshot the latest render happened to hold — so a refresh in between made
   * a review of the OLD bytes authorize the new ones (18.5).
   */
  const [discardPrompt, setDiscardPrompt] = useState<CodevalancheStudioGitDiscardPrompt | null>(null)
  const [hunkDiscardPrompt, setHunkDiscardPrompt] = useState<CodevalancheStudioGitDiscardHunkPrompt | null>(null)
  // `refresh` is memoised on the workspace, so the open question reaches it
  // through a ref rather than a closure that would be a render behind.
  const discardPromptRef = useRef<CodevalancheStudioGitDiscardPrompt | null>(null)
  discardPromptRef.current = discardPrompt
  const hunkDiscardPromptRef = useRef<CodevalancheStudioGitDiscardHunkPrompt | null>(null)
  hunkDiscardPromptRef.current = hunkDiscardPrompt
  const [receipt, setReceipt] = useState<CommitReceipt | null>(null)
  const [busy, setBusy] = useState(false)
  const [initializePhase, setInitializePhase] = useState<"idle" | "initializing" | "failed">("idle")
  const requestSeq = useRef(0)
  const diffRequestSeq = useRef(0)
  const activeOwner = useRef(true)
  const fragmentEditor = useRef<HTMLDivElement>(null)
  // The Branches, Compare and History tabs read for themselves; Refresh asks the open one too.
  const [tabRead, setTabRead] = useState(0)
  const announced = useCodevalancheStudioGitChangesAnnounced(!input.fetchImpl)

  const view = useMemo(
    () => buildCodevalancheStudioGitChangesView({ snapshot, commitMessage }),
    [snapshot, commitMessage],
  )
  const diffStats = useMemo(
    () => snapshot ? buildCodevalancheStudioGitChangesDiffStats(snapshot) : null,
    [snapshot],
  )
  // 1.1.36, bug 13: one header (tabs, one Refresh), the scope said once, one list.
  const [tab, setTab] = useState<PanelTab>("changes")
  const [scope, setScope] = useState<CodevalancheStudioGitChangesScope>("conversation")
  const touched = useCodevalancheStudioConversationTouchedFiles(workspaceId, input.conversationId)
  const olderRemaining = useCodevalancheStudioConversationTouchedOlderRemaining(workspaceId, input.conversationId)
  /** The conversation's own list goes only as far back as the messages that are loaded. */
  const partialScope = touched && scope === "conversation" && olderRemaining > 0
    ? studioT("studio.core.olderMessagesNotLoaded", { count: olderRemaining }) : null
  const sections = useMemo(() => layoutCodevalancheStudioGitChanges(view.rows, { scope, touched, repositoryRoot: snapshot?.repositoryRoot ?? "" }), [view.rows, scope, touched, snapshot?.repositoryRoot])
  const shownSelection = useMemo(() => shownCodevalancheStudioGitSelection(sections, selection), [sections, selection])
  const counts = summarizeCodevalancheStudioGitChanges(snapshot)
  const entryByRowKey = useMemo(() => new Map([
    ...(snapshot?.staged ?? []).map((entry) => [`staged:${entry.path}` as string, entry] as const),
    ...(snapshot?.unstaged ?? []).map((entry) => [`unstaged:${entry.path}` as string, entry] as const),
    ...(snapshot?.untracked ?? []).map((entry) => [`untracked:${entry.path}` as string, entry] as const),
  ]), [snapshot])

  const { activeOpenPr, addDiffLineComment } = useCodevalancheStudioGitLineComment({ workspaceId, request, openPullRequestUrl, snapshot })

  const refresh = useCallback(async () => {
    if (!workspaceId) return
    const seq = ++requestSeq.current
    setLoading(true)
    setError(null)
    try {
      const response = await request(
        changesUrl(workspaceId),
        { method: gitReadMethod, cache: "no-store" },
      )
      const body = readGitStatus(await replyJson(response), response.status)
      if (seq !== requestSeq.current) return
      if (!response.ok || !body.ok || !body.changes) {
        // A read that failed leaves the last one on screen, with any edit still open in it.
        if (isCodevalancheStudioGitRepositoryAbsent(body.code)) {
          ++diffRequestSeq.current
          setSnapshot(null); setDiff(null); setActiveRowKey(null)
        }
        setDiscardPrompt(null); setHunkDiscardPrompt(null)
        setError({ code: body.code ?? null, message: studioT("studio.git.readChangesFailed"), detail: joinCodevalancheFailureDetail(body.code, body.error), repositoryRoot: body.repositoryRoot })
        return
      }
      ++diffRequestSeq.current
      setSnapshot(body.changes)
      announced.listShown(body.changes)
      setLastReadAt(new Date().toISOString())
      setSelection(new Set())
      setDiff(null)
      setActiveRowKey(null)
      // 18.5: an open discard question describes the version it was asked
      // about. Once that version is gone, the question is gone with it — the
      // user must look at the new bytes before answering for them.
      const current = { workspaceId, repositoryRoot: body.changes.repositoryRoot, statusToken: body.changes.statusToken }
      const staleDiscard = discardPromptRef.current !== null
        && !isCodevalancheStudioGitDiscardPromptCurrent(discardPromptRef.current, current)
      const staleHunkDiscard = hunkDiscardPromptRef.current !== null
        && !isCodevalancheStudioGitDiscardPromptCurrent(hunkDiscardPromptRef.current, current)
      if (staleDiscard) setDiscardPrompt(null)
      if (staleHunkDiscard) setHunkDiscardPrompt(null)
      if (staleDiscard || staleHunkDiscard) {
        setError({ code: "status_stale", message: studioT("studio.projects.errors.changed") })
      }
    } catch {
      if (seq !== requestSeq.current) return
      setDiscardPrompt(null); setHunkDiscardPrompt(null)
      setError({ code: null, message: studioT("studio.git.readChangesUnreachable") })
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [announced, request, workspaceId])

  useEffect(() => {
    activeOwner.current = true
    setSnapshot(null)
    setDiff(null)
    void refresh()
    return () => {
      activeOwner.current = false
      ++requestSeq.current
      ++diffRequestSeq.current
    }
  }, [refresh])

  useCodevalancheStudioGitChangesFollow({
    workspaceId, request, url: changesUrl, announced, requestSeq, fragmentEditor,
    // A ticked file, an open diff, a question or a message being written.
    undisturbed: !busy && !loading && error === null && selection.size === 0 && activeRowKey === null && diff === null
      && discardPrompt === null && hunkDiscardPrompt === null && commitMessage === "",
    onNewer: (changes) => { setSnapshot(changes); setLastReadAt(new Date().toISOString()) },
  })

  const post = useCallback(async (payload: Record<string, unknown>) => {
    if (!workspaceId || busy) return null
    // A read started before this mutation cannot replace its newer snapshot.
    ++requestSeq.current
    ++diffRequestSeq.current
    setLoading(false)
    setBusy(true)
    setError(null)
    try {
      const response = await request(
        gitUrl(workspaceId),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          cache: "no-store",
          body: JSON.stringify({ expectedRepositoryRoot: snapshot?.repositoryRoot, ...payload }),
        },
      )
      const body = readGitChangesResult(await replyJson(response), payload, snapshot, response.status)
      // Before the owner check: the commit was made even if the pane has closed since.
      if (response.ok && body.ok && payload.action === "commit") forgetCommitMessage(commitMessage)
      if (!activeOwner.current) return null
      if (!response.ok || !body.ok) {
        const notice = body.code === "status_stale" ? "studio.projects.errors.changed"
          : body.code === "private_page_staged" ? "studio.git.privatePageStaged"
          : body.code === "selection_path_overlap" ? "studio.git.selectionPathOverlap"
          : body.code === "removed_file_on_disk" ? "studio.git.removedFileOnDisk"
          : body.code === "discard_conflict" ? "studio.git.discardConflict"
          : body.code === "discard_submodule" ? "studio.git.discardSubmodule" : null
        // Git may have done it, but the answer cannot be read: not a refusal.
        const unread = response.ok && !body.ok && body.kind === "invalid"
        const refusal: PanelError = {
          code: body.code ?? null,
          message: studioT(notice ?? (unread ? "studio.componentCopy.saveUnconfirmed" : "studio.git.requestRefused")),
          detail: notice ? null : joinCodevalancheFailureDetail(body.code, body.error),
        }
        // A stale refusal means the repository moved on, so re-read the truth
        // first — then restate the refusal. Setting it before the refresh would
        // let refresh() clear it, leaving the user with a panel that silently
        // changed under them and never said why.
        if (unread || body.code === "status_stale") await refresh()
        if (!activeOwner.current) return null
        setError(refusal)
        return null
      }
      if (body.changes) {
        ++diffRequestSeq.current
        setSnapshot({ ...body.changes, agentCopyReadOnly: body.changes.agentCopyReadOnly ?? snapshot?.agentCopyReadOnly })
        setLastReadAt(new Date().toISOString())
        setSelection(new Set())
        setDiff(null)
        setActiveRowKey(null)
      }
      announced.changed(body.changes)
      return body
    } catch {
      if (!activeOwner.current) return null
      setError({ code: null, message: studioT("studio.git.updateUnreachable") })
      return null
    } finally {
      if (activeOwner.current) setBusy(false)
    }
  }, [workspaceId, busy, commitMessage, forgetCommitMessage, refresh, request, snapshot, announced])

  const switchBranch = useCodevalancheStudioGitBranchSwitch({
    workspaceId, request, url: gitUrl, snapshot, busy,
    onStart: () => { ++requestSeq.current; ++diffRequestSeq.current; setLoading(false); setBusy(true); setError(null) },
    onSwitched: async () => { announced.branchSwitched(workspaceId!); setTabRead((read) => read + 1); await refresh() },
    onRefused: (message, detail) => { if (activeOwner.current) setError({ code: null, message, detail }) },
    onEnd: () => { if (activeOwner.current) setBusy(false) },
  })

  /**
   * Opens one file's diff.
   *
   * `whitespaceOverride` is the PER-DIFF override. Omitting it asks the server
   * for whatever the user saved in Settings; passing it changes this request
   * and nothing else — there is deliberately no write path from this control
   * back to the settings authority, so clicking it can never redefine the
   * global default behind the user's back.
   */
  const openDiff = useCallback(async (
    rowKey: string,
    group: CodevalancheStudioGitChangeGroup,
    filePath: string,
    whitespaceOverride?: CodevalancheDiffWhitespaceOverride,
  ) => {
    if (!workspaceId) return
    const seq = ++diffRequestSeq.current
    setActiveRowKey(rowKey)
    setDiff(null)
    const query = new URLSearchParams({ view: "diff", group, path: filePath })
    if (whitespaceOverride === "on") query.set("ignoreWhitespace", "1")
    if (whitespaceOverride === "off") query.set("ignoreWhitespace", "0")
    try {
      const response = await request(
        scopeCodevalancheAgentCopyUrl(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId)}?${query.toString()}`),
        { method: "GET", cache: "no-store" },
      )
      const body = readGitFileDiff(await replyJson(response), response.status)
      if (!activeOwner.current || seq !== diffRequestSeq.current) return
      if (!response.ok || !body.ok || !body.diff) {
        setError({ code: null, message: studioT("studio.git.readDiffFailed"), detail: joinCodevalancheFailureDetail(body.error) })
        return
      }
      setDiff({
        rowKey,
        group,
        path: filePath,
        patch: body.diff.patch,
        whitespaceControl: body.diff.whitespaceControl ?? null,
        defaultIgnoreWhitespace: body.diff.whitespace?.persistedDefault,
        // A part the shown diff leaves out may not be chosen by its number.
        hunks: body.diff.hunksShown === false ? [] : body.diff.hunks ?? [],
        hunksHidden: body.diff.hunksShown === false,
        binary: body.diff.binary === true,
      })
      setHunkDiscardPrompt(null)
    } catch {
      if (!activeOwner.current || seq !== diffRequestSeq.current) return
      setError({ code: null, message: studioT("studio.git.readDiffUnreachable") })
    }
  }, [request, workspaceId])

  const toggle = useCallback((rowKey: string) => {
    setSelection((current) => {
      const next = new Set(current)
      if (next.has(rowKey)) next.delete(rowKey)
      else next.add(rowKey)
      return next
    })
  }, [])

  // P1-8: ticked files are the whole commit; without a tick, the staged set.
  // Ticks the filter hides never turn into a commit of everything staged.
  const selectedCommit = buildCodevalancheStudioGitSelectedCommit({ rows: view.rows, selection: shownSelection })
  const onlyHiddenTicks = selection.size > 0 && shownSelection.size === 0
  const commitPaths = selectedCommit?.paths ?? (onlyHiddenTicks ? [] : view.stagedPaths)
  const commitGate = selectedCommit
    ? resolveCodevalancheStudioGitCommitGate({
        stagedCount: selectedCommit.paths.length,
        commitMessage,
        hasSnapshot: Boolean(snapshot),
      })
    : view.commitGate
  const { stageable, unstageable, discardable, stageReasonKey, unstageReasonKey, discardReasonKey } =
    deriveCodevalancheStudioGitSelectionControls({ rows: view.rows, selection: shownSelection, hasSnapshot: Boolean(snapshot) })
  const soleTarget = shownSelection.size === 1 ? (stageable[0] ?? unstageable[0])?.path : undefined
  const otherFile = diff && soleTarget !== diff.path ? soleTarget : undefined
  const stageReason = stageReasonKey ? studioT(stageReasonKey) : null
  const unstageReason = unstageReasonKey ? studioT(unstageReasonKey) : null
  const discardReason = discardReasonKey ? studioT(discardReasonKey) : null

  const panelState = resolveCodevalancheStudioGitChangesPanelState({
    loading,
    hasSnapshot: snapshot !== null,
    error,
  })

  /**
   * Q41: `git init` in the project root, through the Activity Git mutation
   * the server already owns (`surface: "activity_git"`, `action: "init"`).
   * Runs only on this click; the panel then re-reads the new repository.
   */
  const initializeRepository = useCallback(async () => {
    if (!workspaceId || initializePhase === "initializing") return
    setInitializePhase("initializing")
    try {
      const response = await request(
        scopeCodevalancheAgentCopyUrl(codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId)),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          cache: "no-store",
          body: JSON.stringify(buildCodevalancheStudioGitInitializeRequest()),
        },
      )
      const body = readGitActivityResult(await replyJson(response), response.ok)
      if (!activeOwner.current) return
      if (!body.ok || !body.result.state.initialized) {
        setInitializePhase("failed")
        return
      }
      await refresh()
      if (activeOwner.current) setInitializePhase("idle")
    } catch {
      if (activeOwner.current) setInitializePhase("failed")
    }
  }, [initializePhase, refresh, request, workspaceId])

  const refreshButton = (
    <CodevalancheStudioGitChangesRefreshButton
      busy={busy}
      loading={loading}
      fragmentEditorRef={fragmentEditor}
      onRefresh={() => { setTabRead((read) => read + 1); void refresh() }}
    />
  )
  const editablePatch = diff?.group === "unstaged" && !diff.binary && diff.whitespaceControl?.pressed === false
  const repositoryReady = panelState !== "git_missing" && panelState !== "inside_another_repository" && panelState !== "not_a_repository"
  const hasRepositoryTabs = repositoryReady
  const activeTab = hasRepositoryTabs ? tab : "changes"
  const header = (
    <CodevalancheStudioPaneHeader wrapTabs={hasRepositoryTabs} controls={<TooltipProvider><div className="flex shrink-0 items-center gap-1">{refreshButton}{input.headerControls}</div></TooltipProvider>}>
      <CodevalancheStudioPaneTabs
        testId="git-changes-tabs"
        compactWhenNarrow={hasRepositoryTabs}
        ariaLabel={studioT("studio.git.changes.tabsLabel")}
        tabs={hasRepositoryTabs
          ? [{ id: "changes", label: studioT("studio.git.changes.tabChanges") }, { id: "branches", label: studioT("studio.git.changes.tabBranches") }, { id: "compare", label: studioT("studio.git.changes.tabCompare") }, { id: "history", label: studioT("studio.git.changes.tabHistory") }]
          : [{ id: "changes", label: studioT("studio.git.changes.tabChanges") }]}
        activeId={activeTab}
        onSelect={(id) => setTab(id === "branches" || id === "compare" || id === "history" ? id : "changes")}
      />
    </CodevalancheStudioPaneHeader>
  )

  if (panelState === "git_missing") {
    // R3-14 (lane B4): no Git on this computer. Nothing here retries — the
    // loop this replaces offered "Initialize Git", which failed and said "Try
    // again". Installing Git is the fix, and a running Codevalanche only sees a
    // newly installed Git on its PATH after a restart, so the copy says both.
    return (<>{header}
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center text-sm"
        data-testid="git-changes-panel"
        data-panel-state="git-missing"
      >
        <p data-testid="git-changes-git-missing" className="text-[var(--cv-fg-secondary)]">
          {studioT("studio.git.notInstalled")}
        </p>
        <p className="text-platform-caption text-[var(--cv-fg-muted)]">
          {studioT("studio.git.notInstalledNextStep")}
        </p>
        <a
          href={CODEVALANCHE_STUDIO_GIT_INSTALL_URL}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="git-changes-install-git"
          onClick={(event) => {
            event.preventDefault()
            void openCodevalancheDesktopExternalWithBrowserFallback(
              resolveCodevalancheDesktopExternalHost(window),
              CODEVALANCHE_STUDIO_GIT_INSTALL_URL,
              (url, target, features) => window.open(url, target, features),
            )
          }}
          className="cv-interactive rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-3 py-2 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)] focus-visible:ring-inset"
        >
          {studioT("studio.git.installGit")}
        </a>
      </div>
    </>)
  }

  if (panelState === "inside_another_repository") {
    return (<>{header}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center text-sm" data-testid="git-changes-panel" data-panel-state="inside-another-repository">
        <p data-testid="git-changes-containing-repository" className="text-[var(--cv-fg-secondary)]">{studioT("studio.git.insideAnotherRepository")}</p>
        <code className="break-all text-platform-caption">{error?.repositoryRoot}</code>
        <p className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.git.openContainingRepository")}</p>
      </div>
    </>)
  }

  if (panelState === "not_a_repository") {
    // One sentence, one action. Nothing here can stage, commit, branch or
    // open a pull request, because there is no repository to do it in.
    return (<>{header}
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center text-sm"
        data-testid="git-changes-panel"
        data-panel-state="not-a-repository"
      >
        <p data-testid="git-changes-not-a-repository" className="text-[var(--cv-fg-secondary)]">
          {studioT("studio.git.notARepositoryYet")}
        </p>
        {initializePhase === "initializing" ? (
          <BusyIndicator size="sm" label={studioT("studio.git.initializingGit")} showLabel className="text-platform-caption text-[var(--cv-fg-secondary)]" />
        ) : <Button variant="unstyled" size="unstyled"
          type="button"
          data-testid="git-changes-initialize"

          onClick={() => void initializeRepository()}
          className="rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-3 py-2 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface focus-visible:ring-inset focus-visible:ring-offset-0 disabled:pointer-events-auto disabled:cursor-not-allowed disabled:opacity-60"
        >
          {studioT("studio.git.initializeGit")}
        </Button>}
        {initializePhase === "failed" ? (
          <p role="alert" data-testid="git-changes-initialize-failed" className="text-platform-caption text-[var(--cv-fg-secondary)]">
            {studioT("studio.git.initializeGitFailed")}
          </p>
        ) : null}
      </div>
    </>)
  }

  const otherTab = !workspaceId || activeTab === "changes" ? null : (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto text-sm" data-testid={`git-changes-${activeTab}`}>
      {activeTab === "history" ? <CodevalancheStudioGitHistory workspaceId={workspaceId} readKey={tabRead} fetchImpl={input.fetchImpl} /> : null}
      {activeTab === "compare" ? <CodevalancheStudioGitBranchCompare workspaceId={workspaceId} readKey={tabRead} fetchImpl={input.fetchImpl} /> : null}
      {activeTab === "branches" ? <>
        {error && snapshot ? <div className="px-3 py-3"><Banner tone="danger" data-testid="git-branch-switch-error">
          <CodevalancheStudioFailureText failure={{ sentence: error.message, code: null, detail: error.detail ?? null }} />
        </Banner></div> : null}
        <CodevalancheStudioGitBranchPicker
          workspaceId={workspaceId}
          currentWorktreePath={snapshot?.repositoryRoot ?? null}
          readKey={tabRead}
          onSelect={snapshot && !snapshot.agentCopyReadOnly ? (refName) => void switchBranch(refName) : undefined}
          fetchImpl={input.fetchImpl}
        />
        {input.showPullRequests !== false ? <CodevalancheStudioGitPullRequestsPanel workspaceId={workspaceId} conversationId={input.conversationId} /> : null}
      </> : null}
    </div>
  )

  // Changes stays mounted under another tab: a hunk being edited there keeps its text.
  return (<>{header}{otherTab}
    <div className={otherTab ? "hidden" : "flex min-h-0 flex-1 flex-col overflow-y-auto text-sm"} data-testid="git-changes-panel" data-panel-state={panelState}>
      {/* Scope follows the returned repository, independently of the conversation filter. */}
      <div className="flex flex-col gap-2 px-3 pt-3 pb-2" data-testid="git-changes-scope">
        <p className="flex flex-wrap gap-x-1 text-platform-caption text-[var(--cv-fg-muted)]">
          {snapshot ? <span>{snapshot.agentCopyReadOnly
            ? studioT("studio.git.changes.copyScope")
            : studioT("studio.git.changes.changesScope")}</span> : null}
          {panelState === "ready" && counts ? <>
            <span aria-hidden> · </span>
            <span data-testid="git-changes-summary" className="tabular-nums">{counts.lines
              ? studioT("studio.git.changes.changesCounts", { count: formatCodevalancheStudioNumber(counts.files), added: formatCodevalancheStudioNumber(counts.lines.added), deleted: formatCodevalancheStudioNumber(counts.lines.deleted) })
              : studioT("studio.count.files", { count: counts.files })}</span>
          </> : null}
        </p>
        {touched ? (
          <SegmentedControl
            role="radiogroup"
            className="self-start"
            ariaLabel={studioT("studio.git.changes.scopeLabel")}
            value={scope}
            onValueChange={(value) => setScope(value === "folder" ? "folder" : "conversation")}
            options={[
              { value: "conversation", label: studioT("studio.git.changes.scopeConversation"), testId: "git-changes-scope-conversation" },
              { value: "folder", label: studioT("studio.git.changes.scopeFolder"), testId: "git-changes-scope-folder" },
            ]}
          />
        ) : null}
      </div>

      {loading && !snapshot ? <LoadingState label={studioT("studio.remaining.loadingChanges")} /> : null}
      {error ? <ErrorState presentation="panel" testId="git-changes-error" message={<CodevalancheStudioFailureText failure={{ sentence: error.message, code: null, detail: error.detail ?? null }} />} retryLabel={studioT("studio.core.retry")} onRetry={() => void refresh()} /> : null}

      {snapshot?.trackedAppStateWarning ? (
        <Banner tone="warning" data-testid="git-tracked-app-state-warning">
          <p>{studioT("studio.git.trackedAppStateWarning")}</p>
          <code className="block whitespace-pre-wrap break-all">{snapshot.trackedAppStateWarning.cleanupCommand}</code>
        </Banner>
      ) : null}

      {receipt ? (
        <Banner tone="success" data-testid="git-commit-result" data-commit-sha={receipt.sha}>
          {describeCodevalancheStudioGitCommitResult(receipt)}
        </Banner>
      ) : null}

      <div className="min-h-24 flex-1 overflow-auto">
        {panelState === "ready" && sections.length === 0 && !error ? (
          view.clean
            // Audit 23 Nov 2026: the header already refreshes; no second Refresh here.
            ? <EmptyState variant="inline" message={studioT("studio.remaining.git.noLocalChanges")} testId="git-changes-empty"
              className="px-3 py-3 text-platform-caption text-[var(--cv-fg-muted)]" />
            // Nothing of this conversation's own: the way out is the whole folder.
            : <EmptyState message={partialScope ?? studioT("studio.git.changes.conversationEmpty")} actionLabel={studioT("studio.git.changes.scopeFolder")} onAction={() => setScope("folder")} testId="git-changes-conversation-empty" />
        ) : null}
        {sections.length > 0 && partialScope ? <p className="px-3 py-2 text-platform-caption text-[var(--cv-fg-muted)]">{partialScope}</p> : null}
        {sections.map(({ group, rows }) => {
          return (
            <section key={group ?? "all"} data-testid={`git-changes-group-${group ?? "all"}`}>
              {/* Headings only when something is staged: then they tell the
                  staged files from the rest. R3-14 (lane B4): the heading is a
                  sentence of the reader's language, never Git's raw word. */}
              {group ? (
                <div className="flex min-w-0 items-center justify-between gap-2 px-3 pt-3 pb-1">
                  <h3 className="text-platform-caption font-medium text-[var(--cv-fg-muted)]">
                    {`${studioT(CODEVALANCHE_STUDIO_GIT_GROUP_LABEL_KEYS[group])} (${formatCodevalancheStudioNumber(rows.length)})`}
                  </h3>
                  {snapshot && diffStats && group !== 'untracked' ? <CodevalancheStudioGitChangesDiffStatsSummary
                    snapshot={diffStats[group]} group={group} repositoryRoot={snapshot.repositoryRoot}
                    fileCount={diffStats[group].coverage.expectedFileCount ?? rows.length} loading={loading} lastReadAt={lastReadAt}
                  /> : null}
                </div>
              ) : null}
              {rows.map((row) => {
                const { folder, name } = splitCodevalancheStudioGitPath(row.path)
                const letter = codevalancheStudioGitStatusLetter(entryByRowKey.get(row.rowKey), row.group)
                return (
                <div
                  key={row.rowKey}
                  className="flex min-w-0 items-center gap-2 px-3 py-1 data-[active=true]:bg-[var(--cv-surface-hover)]"
                  data-testid={`git-change-row-${row.rowKey}`}
                  data-active={activeRowKey === row.rowKey ? "true" : "false"}
                  data-status={letter}
                >
                  <Checkbox
                    aria-label={studioT("studio.git.selectFile", { file: row.label })}
                    data-testid={`git-change-select-${row.rowKey}`}
                    checked={selection.has(row.rowKey)}
                    onChange={() => toggle(row.rowKey)}
                  />
                  <span
                    aria-label={row.detail}
                    title={row.detail}
                    data-testid={`git-change-status-${row.rowKey}`}
                    className="w-3 shrink-0 text-center font-mono text-platform-caption font-medium text-[var(--cv-fg-secondary)]"
                  >{letter}</span>
                  <Button variant="unstyled" size="unstyled"
                    type="button"
                    title={row.label}
                    className={GIT_ACTION_CLASS + " flex min-w-0 flex-1 shrink items-baseline justify-start text-start"}
                    data-testid={`git-change-open-${row.rowKey}`}
                    onClick={() => void openDiff(row.rowKey, row.group, row.path)}
                  >
                    {folder ? <span className="min-w-0 shrink truncate text-[var(--cv-fg-muted)]">{folder}</span> : null}
                    <span className="shrink-0 font-medium text-[var(--cv-fg)]">{name}</span>
                  </Button>
                  {row.totals ? (
                    <span className="shrink-0 text-xs tabular-nums text-[var(--cv-fg-muted)]" data-testid={`git-change-totals-${row.rowKey}`}>
                      {row.totals}
                    </span>
                  ) : null}
                </div>
                )
              })}
            </section>
          )
        })}
      </div>

      <div className="flex items-center gap-2 border-t px-3 py-2 empty:hidden">
        {!(busy || stageReason !== null) ? <Button variant="unstyled" size="unstyled" className={otherFile ? GIT_ACTION_CLASS + " min-w-0 shrink" : GIT_ACTION_CLASS}
          type="button"
          data-testid="git-changes-stage"

          title={stageReason ?? undefined}
          data-disabled-reason={stageReason ?? ""}
          onClick={() => void post({
            action: "stage",
            paths: stageable.map((row) => row.path),
            statusToken: snapshot?.statusToken,
          })}
        >
          {studioT("studio.remaining.stage")}
          {otherFile ? <bdi dir="ltr" className="min-w-0 text-start font-mono text-xs [overflow-wrap:anywhere]">{otherFile}</bdi> : null}
        </Button> : null}
        {!(busy || unstageReason !== null) ? <Button variant="unstyled" size="unstyled" className={otherFile ? GIT_ACTION_CLASS + " min-w-0 shrink" : GIT_ACTION_CLASS}
          type="button"
          data-testid="git-changes-unstage"

          title={unstageReason ?? undefined}
          data-disabled-reason={unstageReason ?? ""}
          onClick={() => void post({
            action: "unstage",
            paths: unstageable.map((row) => row.path),
            statusToken: snapshot?.statusToken,
          })}
        >
          {studioT("studio.remaining.unstage")}
          {otherFile ? <bdi dir="ltr" className="min-w-0 text-start font-mono text-xs [overflow-wrap:anywhere]">{otherFile}</bdi> : null}
        </Button> : null}
        {!(busy || discardReason !== null) ? <Button variant="unstyled" size="unstyled" className={GIT_ACTION_CLASS}
          type="button"
          data-testid="git-changes-discard"

          title={discardReason ?? undefined}
          data-disabled-reason={discardReason ?? ""}
          onClick={() => setDiscardPrompt(openCodevalancheStudioGitDiscardPrompt({
            workspaceId,
            repositoryRoot: snapshot?.repositoryRoot,
            statusToken: snapshot?.statusToken,
            paths: discardable.map((row) => row.path),
          }))}
        >
          {studioT("studio.git.discard")}
        </Button> : null}
      </div>

      {/* The discard question. The server refuses a discard that does not
          carry `confirm: true`, and this block is the only place that sets
          it, after listing exactly the files that will be thrown away. */}
      {discardPrompt ? (
        <AlertDialogSurface aria-label={studioT("studio.git.discardConfirmQuestion", { count: discardPrompt.paths.length })} onClose={() => { if (!busy) setDiscardPrompt(null) }}><div className="border-t px-3 py-2 text-xs" data-testid="git-changes-discard-confirm">
          <p>{studioT("studio.git.discardConfirmQuestion", { count: discardPrompt.paths.length })}</p>
          <p className="font-mono">{discardPrompt.paths.join(", ")}</p>
          <div className="mt-1 flex gap-2">
            {!(busy) ? <Button variant="unstyled" size="unstyled" className={GIT_ACTION_CLASS}
              type="button"
              data-testid="git-changes-discard-confirm-yes"

              onClick={() => {
                // The CAPTURED tuple, never the live snapshot: the server's own
                // stale-token refusal is what protects bytes the user never
                // reviewed, and it can only do that if it is handed the token
                // the question was asked about (18.5).
                const request = buildCodevalancheStudioGitDiscardRequest(discardPrompt, { workspaceId, repositoryRoot: snapshot?.repositoryRoot })
                setDiscardPrompt(null)
                if (!request) {
                  setError({ code: "status_stale", message: studioT("studio.projects.errors.changed") })
                  return
                }
                void post(request)
              }}
            >
              {studioT("studio.git.discardConfirm")}
            </Button> : null}
            <Button variant="unstyled" size="unstyled" className={GIT_ACTION_CLASS} type="button" data-testid="git-changes-discard-confirm-no" onClick={() => setDiscardPrompt(null)}>
              {studioT("studio.core.cancel")}
            </Button>
          </div>
        </div></AlertDialogSurface>
      ) : null}

      {/* Localize the control without parsing the server's English strings or overriding its state. */}
      {diff?.whitespaceControl ? (
        <div className="flex flex-wrap items-center gap-2 border-t px-3 py-1 text-xs">
          {!(busy) ? <Button variant="unstyled" size="unstyled" className={GIT_ACTION_CLASS + " aria-pressed:bg-[var(--ui-bg-surface-2)]"}
            type="button"
            aria-pressed={diff.whitespaceControl.pressed}
            data-testid="git-changes-ignore-whitespace"

            onClick={() => void openDiff(
              diff.rowKey,
              diff.group,
              diff.path,
              diff.whitespaceControl!.nextOverrideParam === "1" ? "on" : "off",
            )}
          >
            {studioT("studio.git.changes.ignoreWhitespace")}
          </Button> : null}
          {diff.whitespaceControl.overrideNotice ? (
            <span data-testid="git-changes-ignore-whitespace-notice">
              {studioT("studio.git.changes.thisDiffOnly")}
              {typeof diff.defaultIgnoreWhitespace === "boolean" && (diff.defaultIgnoreWhitespace
                ? " " + studioT("studio.git.changes.defaultIgnoreWhitespace")
                : " " + studioT("studio.git.changes.defaultShowWhitespace"))}
            </span>
          ) : null}
        </div>
      ) : null}

      {editablePatch && snapshot?.agentCopyReadOnly ?
        <p className="px-3 py-1 text-platform-caption">{studioT("studio.git.changes.copyEdit")}</p> : null}
      <CodevalancheStudioEditableGitChangesDiff
        key={JSON.stringify([snapshot?.repositoryRoot, snapshot?.agentCopyReadOnly])}
        editorRef={fragmentEditor}
        workingFile={workspaceId && editablePatch && !snapshot?.agentCopyReadOnly
          ? { workspaceId, path: diff.path, onSaved: () => void refresh() }
          : undefined}
        renderDiff={(onEditHunk) => !diff && sections.length === 0 ? null : (
          <GitChangesDiff
            patch={diff?.patch ?? null}
            path={diff?.path}
            readingPlace={diff && snapshot ? {
              positions: input.readingPlace.positions,
              key: JSON.stringify([input.readingPlace.key, input.conversationId, snapshot.repositoryRoot, diff.group, diff.path]),
            } : undefined}
            onEditHunk={onEditHunk}
            onAddLineComment={activeOpenPr ? addDiffLineComment : undefined}
          />
        )}
      />

      {/* Per-hunk controls for the open diff. Each action carries the hunk's
          index AND header, so a diff that moved under the panel is refused
          by the server instead of applying the neighbour. */}
      {diff && diff.group !== "untracked" ? (
        <div className="border-t px-3 py-1 text-xs" data-testid="git-changes-hunks">
          {diff.binary ? <p>{studioT("studio.git.hunkBinary")}</p> : null}
          {diff.hunksHidden ? <p data-testid="git-changes-hunks-hidden">{studioT("studio.git.hunksHidden")}</p> : null}
          {diff.hunks.map((hunk) => (
            <div key={hunk.header + hunk.index} className="flex flex-wrap items-center gap-2 py-0" data-testid={`git-changes-hunk-${hunk.index}`}>
              <span className="font-mono">{studioT("studio.git.hunkLabel", { index: hunk.index + 1, added: hunk.added, deleted: hunk.deleted })}</span>
              {diff.group === "unstaged" ? (
                (!(busy) ? <Button variant="unstyled" size="unstyled" className={GIT_ACTION_CLASS}
                  type="button"
                  data-testid={`git-changes-hunk-stage-${hunk.index}`}
                  aria-label={`${studioT("studio.git.stageHunk")} ${formatCodevalancheStudioNumber(hunk.index + 1)} · ${diff.path}`}
                  onClick={() => void post({ action: "stage-hunk", path: diff.path, group: diff.group, hunkIndex: hunk.index, hunkHeader: hunk.header, statusToken: snapshot?.statusToken })}
                >
                  {studioT("studio.git.stageHunk")}
                </Button> : null)
              ) : (
                (!(busy) ? <Button variant="unstyled" size="unstyled" className={GIT_ACTION_CLASS}
                  type="button"
                  data-testid={`git-changes-hunk-unstage-${hunk.index}`}
                  aria-label={`${studioT("studio.git.unstageHunk")} ${formatCodevalancheStudioNumber(hunk.index + 1)} · ${diff.path}`}
                  onClick={() => void post({ action: "unstage-hunk", path: diff.path, group: diff.group, hunkIndex: hunk.index, hunkHeader: hunk.header, statusToken: snapshot?.statusToken })}
                >
                  {studioT("studio.git.unstageHunk")}
                </Button> : null)
              )}
              {diff.group === "unstaged" ? (
                (!(busy) ? <Button variant="unstyled" size="unstyled" className={GIT_ACTION_CLASS}
                  type="button"
                  data-testid={`git-changes-hunk-discard-${hunk.index}`}
                  aria-label={`${studioT("studio.git.discardHunk")} ${formatCodevalancheStudioNumber(hunk.index + 1)} · ${diff.path}`}

                  onClick={() => {
                    const captured = openCodevalancheStudioGitDiscardPrompt({
                      workspaceId,
                      repositoryRoot: snapshot?.repositoryRoot,
                      statusToken: snapshot?.statusToken,
                      paths: [diff.path],
                    })
                    setHunkDiscardPrompt(captured && {
                      ...captured,
                      path: diff.path,
                      group: diff.group,
                      hunkIndex: hunk.index,
                      hunkHeader: hunk.header,
                    })
                  }}
                >
                  {studioT("studio.git.discardHunk")}
                </Button> : null)
              ) : null}
            </div>
          ))}
          {hunkDiscardPrompt ? (
            <AlertDialogSurface aria-label={studioT("studio.git.discardHunkConfirmQuestion")} onClose={() => { if (!busy) setHunkDiscardPrompt(null) }}><div data-testid="git-changes-hunk-discard-confirm" className="mt-1">
              <p>{studioT("studio.git.discardHunkConfirmQuestion")}</p>
              <div className="flex gap-2">
                {!(busy) ? <Button variant="unstyled" size="unstyled" className={GIT_ACTION_CLASS}
                  type="button"
                  data-testid="git-changes-hunk-discard-confirm-yes"

                  onClick={() => {
                    // Same rule as the file discard: the reviewed version, not
                    // the one the latest render happens to hold (18.5).
                    const request = buildCodevalancheStudioGitDiscardHunkRequest(hunkDiscardPrompt, { workspaceId, repositoryRoot: snapshot?.repositoryRoot })
                    setHunkDiscardPrompt(null)
                    if (!request) {
                      setError({ code: "status_stale", message: studioT("studio.projects.errors.changed") })
                      return
                    }
                    void post(request)
                  }}
                >
                  {studioT("studio.git.discardConfirm")}
                </Button> : null}
                <Button variant="unstyled" size="unstyled" className={GIT_ACTION_CLASS} type="button" onClick={() => setHunkDiscardPrompt(null)}>{studioT("studio.core.cancel")}</Button>
              </div>
            </div></AlertDialogSurface>
          ) : null}
        </div>
      ) : null}

      {commitPaths.length > 0 ? <div className="border-t px-3 py-2" data-testid="git-commit-review">
        <p data-testid="git-commit-review-summary" className="[overflow-wrap:anywhere]">
          {studioT("studio.count.committingFiles", { count: commitPaths.length, paths: commitPaths.join(", ") })}
        </p>
        {selectedCommit && selectedCommit.remainsStaged.length > 0 ? (
          <p data-testid="git-commit-review-remaining" className="[overflow-wrap:anywhere]">
            {studioT("studio.git.selective.remainsStaged", { paths: selectedCommit.remainsStaged.join(", ") })}
          </p>
        ) : null}
        <label className="mt-2 block">
          <span className="sr-only">{studioT("studio.remaining.commitMessage")}</span>
          <Input
            type="text"
            data-testid="git-commit-message"
            aria-label={studioT("studio.remaining.commitMessage")}
            value={commitMessage}
            onChange={(event) => keepCommitMessage(() => event.target.value)}
            placeholder={studioT("studio.remaining.commitMessage")}
          />
        </label>
        {!(busy || committing || !commitGate.ready) ? <Button variant="unstyled" size="unstyled"
          type="button"
          className={GIT_ACTION_CLASS + " mt-2"}
          data-testid="git-commit-submit"

          data-disabled-reason=""
          onClick={async () => {
            const result = await trackCommit(post({
              action: "commit",
              message: commitMessage,
              statusToken: snapshot?.statusToken,
              ...(selectedCommit ? { paths: selectedCommit.paths } : {}),
            }))
            // The receipt quotes the server's verified commit, never the input.
            if (result?.commit) setReceipt(result.commit)
          }}
        >
          {selectedCommit ? studioT("studio.git.selective.commitSelected") : studioT("studio.remaining.commit")}
        </Button> : null}
      </div> : null}
    </div>
  </>)
}

export function GitChangesDiff(input: {
  readonly patch: string | null
  readonly path?: string
  readonly readingPlace?: CodevalancheStudioDiffProps["readingPlace"]
  readonly onEditHunk?: CodevalancheStudioDiffProps["onEditHunk"]
  readonly onAddLineComment?: CodevalancheStudioDiffProps["onAddLineComment"]
}) {
  if (input.patch === null) return (
    <p className="border-t px-3 py-2 text-xs" data-testid="git-changes-diff-empty">
      {studioT("studio.remaining.selectAFileToSeeItsExactDiff")}
    </p>
  )
  return <CodevalancheStudioDiff
    patch={input.patch}
    path={input.path}
    readingPlace={input.readingPlace}
    viewportTestId="git-changes-diff"
    onEditHunk={input.onEditHunk}
    onAddLineComment={input.onAddLineComment}
  />
}

