"use client"
import { readEffectiveGitSettings, type GitPreferenceValues } from "../../../lib/codevalanche/workspace/git/readGitPreferences.ts"

import { readGitReviewBranches, readGitConversation, type ConversationGitActivity } from "../../../lib/codevalanche/workspace/git/readGitActivity.ts"

import { readGitPaths, readGitReview, readGitStage } from "../../../lib/codevalanche/workspace/git/readGitStatus.ts"
import { gitViews, gitReadMethod, readPrCommit, readPrCreated, readPrMerge, readBranchPr, readBranchPrDetail, readPrTemplateReply } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"

import { PR_TITLE_UTF16, PR_BODY_UTF16 } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { GitMerge, GitPullRequest, Warning, Check } from "@/components/ui/icons"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Button } from "@/components/ui/button"
import { BusyIndicator } from "@/components/ui/screen-states"
import { CodevalancheStudioActivityRow } from "./CodevalancheStudioActivityRow"
import { openCodevalancheStudioExternalUrl } from "./codevalancheStudioExternalLinkOpen"
import { showToast } from "@/components/ui/toast"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { StudioConversationTransientState } from "./containers/studioConversationProjectionState"
import {
  buildCodevalancheStudioPullRequestMergeRequest,
  readCodevalancheStudioPullRequestMergeRefusal,
  resolveCodevalancheStudioPullRequestMergeMethod,
} from "./codevalancheStudioPullRequestActionsModel"
import {
  COMMIT_AND_PR_REFUSAL_LOCALE_KEYS,
  COMMIT_AND_PR_STEP_LOCALE_KEYS,
  buildConversationPrCreateBranchBody,
  conversationPrCreateBranchFailure,
  projectConversationPullRequestBar,
  runCommitAndPrPipeline,
  type CommitAndPrRefusalCode,
  type CommitAndPrResumeState,
  type CommitAndPrStep,
  type ConversationGitSnapshot,
  type ConversationPrSnapshot,
} from "./codevalancheStudioConversationPullRequestBarModel"
import { useOptionalCodevalancheStudioActivitySnapshot } from "./codevalancheStudioActivitySnapshot.tsx"
import { requestCodevalancheStudioChangedFileCountRead } from "./useCodevalancheStudioChangedFileCount.ts"
import { requestCodevalancheWorkspaceBranchRead } from "./codevalancheStudioWorkspaceBranchEvent.ts"
import { requestCodevalancheWorkspace } from "./codevalancheStudioWorkspaceRequest.ts"
import { CODEVALANCHE_ROUTE_NO_LIMIT, requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"

const POLL_INTERVAL_MS = 12_000

export function CodevalancheStudioConversationPullRequestBar(input: {
  readonly workspaceId: string
  readonly conversationId: string
  readonly conversationTitle: string
  readonly transientState?: StudioConversationTransientState | null
  /** True while the Activity panel is open: Git is polled only then. */
  readonly enabled: boolean
}) {
  const [git, setGit] = useState<ConversationGitSnapshot | null>(null)
  const [pr, setPr] = useState<ConversationPrSnapshot | null>(null)
  const [gitSettings, setGitSettings] = useState<GitPreferenceValues | null>(null)
  const [mergedInfo, setMergedInfo] = useState<{ number: number; url: string; headBranch: string; syncedDefaultBranch: string | null } | null>(null)
  const [confirmFiles, setConfirmFiles] = useState<readonly string[] | null>(null)
  const [loadingConfirmFiles, setLoadingConfirmFiles] = useState(false)
  const [activeStep, setActiveStep] = useState<CommitAndPrStep | null>(null)
  const [pipelineFailure, setPipelineFailure] = useState<{
    step: CommitAndPrStep
    reason: string
    reasonCode?: CommitAndPrRefusalCode
    resumeState: CommitAndPrResumeState
    confirmedPaths?: readonly string[]
  } | null>(null)
  const [merging, setMerging] = useState(false)
  const [closedReview, setClosedReview] = useState<CommitAndPrResumeState | null>(null)
  const [preview, setPreview] = useState<{title:string; body:string; head:string; base:string; draft:boolean; commitSha?:string} | null>(null)
  const pendingReview = useRef<((result: {title:string; body:string; cancelled?:boolean} | null) => void) | null>(null)
  const owner = useRef<object | null>(null)
  const pullRequestRead = useRef(0)
  const lookup = useRef<{ repository: string; key: string; until: number } | null>(null)
  useEffect(() => {
    owner.current = {}
    lookup.current = null
    setGit(null)
    setPr(null)
    setMergedInfo(null)
    setMerging(false)
    setClosedReview(null)
    setLoadingConfirmFiles(false)
    setPreview(null)
    setActiveStep(null)
    setPipelineFailure(null)
    setConfirmFiles(null)
    return () => {
      owner.current = null
      pendingReview.current?.(null)
      pendingReview.current = null
    }
  }, [input.workspaceId, input.conversationId])
  function decide(value: {title:string; body:string} | null) {
    pendingReview.current?.(value ?? (preview && { ...preview, cancelled:true }))
    pendingReview.current = null
    setPreview(null)
  }
  const previousTransientStateRef = useRef<StudioConversationTransientState | null | undefined>(input.transientState)

  const readGitSettings = useCallback(async () => {
    const response = await requestCodevalancheWorkspace(input.workspaceId, `/git?view=${gitViews.settings}`, { method: gitReadMethod, cache: "no-store" })
    return readEffectiveGitSettings(await response.json().catch(() => null), response.ok)
  }, [input.workspaceId])

  useEffect(() => {
    if (!input.workspaceId) return
    let cancelled = false
    void readGitSettings()
      .then((settings) => { if (!cancelled && settings) setGitSettings(settings) })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [input.workspaceId, readGitSettings])

  const shared = useOptionalCodevalancheStudioActivitySnapshot()
  const sharedGit = shared?.snapshot?.workspaceId === input.workspaceId ? shared.snapshot.git : undefined

  /** The answer to a read, or null when it failed: the row then keeps what it last showed. */
  const readAnswer = useCallback(async (path: string): Promise<Response | null> => {
    const answer = await requestCodevalancheWorkspace(input.workspaceId, path, { cache: "no-store" }).catch(() => null)
    return answer
  }, [input.workspaceId])

  /** From the Git state to the row: the open pull request of this branch, if any. */
  const applyGitState = useCallback(async (
    st: ConversationGitActivity | null | undefined, scope = owner.current,
    poll?: { repository: string; key: string; interval: number },
  ) => {
    if (!scope || scope !== owner.current) return
    if (!st || st.initialized !== true) {
      ++pullRequestRead.current
      lookup.current = null
      setGit(null)
      setPr(null)
      return
    }
    const nextGit: ConversationGitSnapshot = {
      initialized: true,
      currentBranch: st.currentBranch ?? null,
      defaultBranch: st.defaultBranch ?? null,
      upstream: st.upstream ?? null,
      ahead: typeof st.ahead === "number" ? st.ahead : 0,
      stagedCount: typeof st.staged === "number" ? st.staged : 0,
      unstagedCount: typeof st.unstaged === "number" ? st.unstaged : 0,
      untrackedCount: typeof st.untracked === "number" ? st.untracked : 0,
      hasRemote: Array.isArray(st.remotes) && st.remotes.length > 0,
      isWorktree: Boolean(st.worktreePath),
    }
    setGit(nextGit)
    if (!nextGit.hasRemote || !nextGit.currentBranch || nextGit.currentBranch === (nextGit.defaultBranch || "main")) {
      ++pullRequestRead.current
      lookup.current = null
      setPr(null)
      return
    }
    // Local file counts can change while the branch lookup is in flight.
    const previous = lookup.current
    if (poll && previous?.key === poll.key && Date.now() < previous.until) return
    const read = ++pullRequestRead.current
    const superseded = () => scope !== owner.current || read !== pullRequestRead.current
    const entry = poll ? { ...poll, until: Infinity } : null
    lookup.current = entry
    const sameRepository = !poll || previous?.repository === poll.repository
    setPr(known => sameRepository && known?.headBranch === nextGit.currentBranch ? known : null)
    const branch = nextGit.currentBranch
    const settle = (response: Response | null) => {
      if (!entry || superseded()) return
      const retry = response?.headers?.get("retry-after")
      const seconds = retry && /^\d+$/u.test(retry) ? Number(retry) : 0
      const retryAt = retry && !/^\d+$/u.test(retry) ? Date.parse(retry) : 0
      entry.until = Math.max(Date.now() + Math.max(entry.interval, seconds * 1000), retryAt || 0)
    }
    const page = await readAnswer(`/pull-requests?state=open&headRefName=${encodeURIComponent(branch)}&limit=1`)
    const list = await readBranchPr(page, branch)
    if (superseded()) return
    if (!list?.match) settle(page)
    if (!list) return
    if (!list.match) {
      setPr(null)
      return
    }
    const number = list.match.number
    const detail = await readAnswer(`/pull-requests/${number}`)
    const d = await readBranchPrDetail(detail, branch, number)
    settle(detail)
    if (superseded() || !d) return
    const failedNames = (d.checks?.checks ?? [])
      .filter((c) => c.bucket === "failing")
      .map((c) => c.name)
    const checkState = d.checks?.rollup === "failing"
      ? "failing"
      : d.checks?.rollup === "pending"
        ? "pending"
        : d.checks?.rollup === "passing"
          ? "passing"
          : "none"
    const comments = (d.reviewComments ?? [])
      .filter((c) => typeof c.body === "string" && c.body.trim().length > 0)
      .map((c) => ({ path: c.path ?? null, line: c.line ?? null, body: c.body }))
    const normalizedState = d.state === "merged" ? "merged" : d.state === "closed" ? "closed" : "open"
    const reviewDecision = d.reviewDecision === "approved"
      ? "APPROVED"
      : d.reviewDecision === "changes_requested"
        ? "CHANGES_REQUESTED"
        : d.reviewDecision === "review_required"
          ? "REVIEW_REQUIRED"
          : null
    setPr({
      number: d.number,
      title: d.title || `PR #${d.number}`,
      url: d.url || "",
      state: normalizedState,
      draft: d.draft === true,
      headBranch: d.headRefName || nextGit.currentBranch,
      headSha: d.headSha || "",
      baseBranch: d.baseRefName || nextGit.defaultBranch || "main",
      mergeable: d.mergeability === "mergeable",
      reviewDecision,
      reviewCommentCount: comments.length,
      reviewComments: comments,
      checks: { state: checkState, total: d.checks?.checks?.length ?? 0, failedNames },
    })
  }, [readAnswer])

  // Audit 23 Nov 2026 (perf): inside Activity the panel's own snapshot already
  // reads view=activity-git; the row follows it instead of reading Git again.
  const refresh = useCallback(async () => {
    if (!input.workspaceId) return
    if (shared) return shared.refresh({ force: true })
    const scope = owner.current
    const answer = await requestCodevalancheWorkspace(input.workspaceId, `/git?view=${gitViews.activity}`, { method: gitReadMethod, cache: "no-store" }).catch(() => null)
    if (!answer) return
    const state = readGitConversation(await answer.json().catch(() => null), answer.ok)
    if (state) await applyGitState(state, scope)
  }, [applyGitState, input.workspaceId, shared])

  const sharedScope = shared?.workspaceKey
  const revision = shared?.pullRequestRevision
  const interval = shared?.pullRequestIntervalMs
  const hasShared = !!shared
  useEffect(() => {
    if (!hasShared || !input.enabled) {
      ++pullRequestRead.current
      lookup.current = null
      return
    }
    const state = readGitConversation({ state: sharedGit }, true)
    if (!state && sharedGit != null) return
    const repository = JSON.stringify([sharedScope, sharedGit && "repositoryRoot" in sharedGit && sharedGit.repositoryRoot,
      state?.worktreePath, state?.remotes, state?.upstream, state?.currentBranch, state?.defaultBranch])
    const key = JSON.stringify([repository, revision, sharedGit && "headSha" in sharedGit && sharedGit.headSha, state?.ahead])
    const poll = interval && revision !== undefined ? { repository, key, interval } : undefined
    void applyGitState(state, owner.current, poll)
  }, [applyGitState, input.conversationId, input.enabled, hasShared, sharedScope, revision, interval, sharedGit])

  // Audit 23 Nov 2026: Git is read only while Activity is open; opening it reads at once.
  useEffect(() => {
    if (!input.enabled || shared) return
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh()
    }, POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [input.enabled, refresh, shared])

  // Refresh immediately as soon as the agent finishes a turn.
  useEffect(() => {
    const prev = previousTransientStateRef.current
    previousTransientStateRef.current = input.transientState
    if (input.enabled && prev === "running" && input.transientState !== "running") {
      void refresh()
    }
  }, [input.enabled, input.transientState, refresh])

  const openConfirmCommitAndPr = useCallback(async () => {
    if (loadingConfirmFiles || activeStep) return
    const scope = owner.current
    setLoadingConfirmFiles(true)
    setPipelineFailure(null)
    try {
      const res = await requestCodevalancheWorkspace(input.workspaceId, `/git?view=${gitViews.changes}`,
        { method: gitReadMethod, cache: "no-store" },
      )
      const body = readGitPaths(await res.json().catch(() => null))
      if (!res.ok || !body.ok) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prReviewFailed, studioT("studio.git.readChangesFailed"))
      const files = Array.from(new Set([
        ...body.changes.staged.map(e => e.path),
        ...body.changes.unstaged.map(e => e.path),
        ...body.changes.untracked.map(e => e.path),
      ].filter(Boolean)))
      if (scope === owner.current) setConfirmFiles(files)
    } catch {
      if (scope === owner.current) showToast({ kind: "error", message: studioT("studio.git.readChangesFailed") })
    } finally {
      if (scope === owner.current) setLoadingConfirmFiles(false)
    }
  }, [activeStep, input.workspaceId, loadingConfirmFiles])

  const startCommitAndPr = useCallback(async (resume?: { step: CommitAndPrStep; state: CommitAndPrResumeState }, confirmedPaths?: readonly string[]) => {
    if (activeStep) return
    const scope = owner.current
    // DRUM-ZI: new work on an open pull request's branch goes to that PR.
    const openPullRequest = pr?.state === "open" && pr.url && git?.currentBranch === pr.headBranch ? { url: pr.url } : undefined
    setConfirmFiles(null)
    setPipelineFailure(null)
    setClosedReview(null)
    const assertOwner = () => {
      if (!scope || scope !== owner.current) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prReviewFailed, studioT("studio.git.prError.review"))
    }
    const result = await runCommitAndPrPipeline(
      {
        conversationTitle: input.conversationTitle,
        branchPrefix: gitSettings?.branchPrefix ?? null,
        // Unread settings are not a "no": left out, the engine applies the saved default.
        createDraft: gitSettings?.createDraftPullRequests,
        onStepStart: (step) => { if (owner.current === scope) setActiveStep(step) },
        reviewPullRequest: details => new Promise(resolve => {
          if (!scope || scope !== owner.current || pendingReview.current) return resolve(null)
          pendingReview.current = resolve
          setPreview(details)
        }),
        readGitChanges: async () => {
          assertOwner()
          const [gitRes, changesRes] = await Promise.all([
            requestCodevalancheWorkspace(input.workspaceId, `/git?view=${gitViews.activity}`, { method: gitReadMethod, cache: "no-store" }),
            requestCodevalancheWorkspace(input.workspaceId, `/git?view=${gitViews.changes}`, { method: gitReadMethod, cache: "no-store" }),
          ])
          const branches = readGitReviewBranches(await gitRes.json().catch(() => null), gitRes.ok)
          const changesBody = readGitReview(await changesRes.json().catch(() => null))
          assertOwner()
          if (!branches || !changesRes.ok || !changesBody.ok || !changesBody.changes?.statusToken) {
            throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prReviewFailed, changesBody.error || studioT("studio.git.prError.review"))
          }
          return {
            currentBranch: branches.currentBranch ?? null,
            defaultBranch: branches.defaultBranch ?? null,
            statusToken: changesBody.changes.statusToken,
            stagedPaths: changesBody.changes.staged.map(e => e.path).filter(Boolean),
            unstagedPaths: changesBody.changes.unstaged.map(e => e.path).filter(Boolean),
            untrackedPaths: changesBody.changes.untracked.map(e => e.path).filter(Boolean),
          }
        },
        stagePaths: async (paths, statusToken) => {
          assertOwner()
          const res = await requestCodevalancheWorkspace(input.workspaceId, `/git`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "stage", paths, statusToken }),
          })
          const body = readGitStage(await res.json().catch(() => null))
          if (!res.ok || !body.ok || !body.changes?.statusToken) {
            throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prReviewFailed, body.error || studioT("studio.git.prError.review"))
          }
          return { statusToken: body.changes.statusToken }
        },
        createAndSwitchBranch: async (branchName) => {
          assertOwner()
          const res = await requestCodevalancheWorkspace(input.workspaceId, `/git`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(buildConversationPrCreateBranchBody(branchName)),
          })
          const failure = conversationPrCreateBranchFailure(await res.json().catch(() => ({})))
          if (!res.ok || failure !== null) {
            throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prCreateFailed, failure || studioT("studio.git.prError.create"))
          }
          requestCodevalancheWorkspaceBranchRead(input.workspaceId)
        },
        // A commit confirmation is not a request for AI generation.
        suggestCommitMessage: async () => null,
        commitStaged: async (message, statusToken) => {
          assertOwner()
          const res = await requestCodevalancheWorkspace(input.workspaceId, `/git`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "commit", message, statusToken }),
          })
          const body = await readPrCommit(res)
          if (!body.ok) {
            if (body.code === "private_page_staged") throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prCreateFailed, studioT("studio.git.privatePageStaged"))
            throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prCreateFailed, body.error || studioT("studio.git.prError.create"))
          }
          return { sha: body.commit.sha }
        },
        readPrTemplate: async () => {
          assertOwner()
          const res = await requestCodevalancheWorkspace(input.workspaceId, "/pull-requests?view=template", { cache: "no-store" }).catch(() => null)
          const data = await readPrTemplateReply(res)
          assertOwner()
          if (!data.ok) {
            throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prCreateFailed, studioT("studio.git.prTemplate.unreadable"))
          }
          return data.template ? data.body : null
        },
        createPullRequest: async ({ title, body, base, draft }) => {
          if (!scope || owner.current !== scope) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prCreateFailed, studioT("studio.git.prError.review"))
          const res = await requestCodevalancheWorkspace(input.workspaceId, `/pull-requests`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title, body, ...(base ? { base } : {}), draft }),
          })
          const payload = await readPrCreated(res)
          if (!payload.ok) {
            throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prCreateFailed, payload.code === "pull_request_template_unreadable" ? studioT("studio.git.prTemplate.unreadable") : studioT("studio.git.prError.create"))
          }
          return { url: payload.pullRequest.url }
        },
        pushBranch: async () => {
          assertOwner()
          const res = await requestCodevalancheWorkspace(input.workspaceId, `/git`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ surface: "activity_git", action: "push", setUpstream: !git?.upstream }),
            ...CODEVALANCHE_ROUTE_NO_LIMIT,
          })
          const failure = conversationPrCreateBranchFailure(await res.json().catch(() => ({})))
          if (!res.ok || failure !== null) {
            throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prCreateFailed, failure || studioT("studio.git.actionFailed"))
          }
        },
      },
      resume ? { resumeFrom: resume.step, resumeState: resume.state, confirmedPaths, openPullRequest } : { confirmedPaths, openPullRequest },
    )
    if (owner.current !== scope) return
    setActiveStep(null)
    if (!result.ok && result.cancelled) {
      setClosedReview(result.resumeState)
      requestCodevalancheStudioChangedFileCountRead()
      await refresh()
      return
    }
    if (result.ok) {
      showToast({ kind: "success", message: openPullRequest ? studioT("studio.git.actionCompleted") : studioT("studio.git.convPr.openedToast", { branch: result.branchName }) })
      requestCodevalancheStudioChangedFileCountRead()
      await refresh()
    } else {
      setPipelineFailure({
        step: result.failedStep,
        reason: result.reason,
        ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
        resumeState: result.resumeState,
        ...(confirmedPaths ? { confirmedPaths } : {}),
      })
    }
  }, [activeStep, git?.currentBranch, git?.upstream, gitSettings?.branchPrefix, gitSettings?.createDraftPullRequests, input.conversationTitle, input.workspaceId, pr, refresh])

  const handleMerge = useCallback(async (currentPr: ConversationPrSnapshot) => {
    if (merging) return
    const scope = owner.current
    const read = pullRequestRead.current
    setMerging(true)
    try {
      // A merge cannot be taken back: ask for the saved method now, and never guess it.
      let settings: GitPreferenceValues | null
      try { settings = await readGitSettings() } catch { settings = null }
      if (!settings?.pullRequestMergeMethod) {
        showToast({ kind: "error", message: studioT("studio.git.merge.failed") })
        return
      }
      if (!scope || scope !== owner.current || read !== pullRequestRead.current) return
      const current = await readBranchPrDetail(await readAnswer(`/pull-requests/${currentPr.number}`), currentPr.headBranch, currentPr.number)
      if (scope !== owner.current) return
      if (read !== pullRequestRead.current || !current || current.state !== "open" || current.draft
          || !currentPr.headSha || current.headSha !== currentPr.headSha || current.mergeability !== "mergeable") {
        showToast({ kind: "error", message: studioT("studio.git.merge.failed") })
        await refresh()
        return
      }
      const mergeMethod = resolveCodevalancheStudioPullRequestMergeMethod(settings.pullRequestMergeMethod)
      const req = buildCodevalancheStudioPullRequestMergeRequest(input.workspaceId, currentPr.number, mergeMethod, currentPr.headSha)
      const res = await requestCodevalancheRoute(req.url, req.init)
      const payload = await readPrMerge(res)
      if (!payload.ok) {
        showToast({ kind: "error", message: studioT(await readCodevalancheStudioPullRequestMergeRefusal(input.workspaceId, currentPr.number, currentPr.headSha)) })
        if (scope === owner.current) await refresh()
        return
      }
      const { syncedDefaultBranch } = payload
      if (scope === owner.current) setMergedInfo({ number: currentPr.number, url: currentPr.url, headBranch: currentPr.headBranch, syncedDefaultBranch })
      requestCodevalancheStudioChangedFileCountRead()
      showToast({
        kind: "success",
        message: syncedDefaultBranch
          ? `${studioT("studio.git.merge.done", { number: currentPr.number })} (${studioT("studio.git.convPr.branchUpdated", { branch: syncedDefaultBranch })})`
          : studioT("studio.git.merge.done", { number: currentPr.number }),
      })
      if (scope === owner.current) await refresh()
    } finally {
      if (scope === owner.current) setMerging(false)
    }
  }, [input.workspaceId, merging, readAnswer, readGitSettings, refresh])

  const view = projectConversationPullRequestBar({ git, pr, mergedInfo })
  if (view.kind === "hidden" && !closedReview && !activeStep && !pipelineFailure && confirmFiles === null) return null

  const confirmBlock = confirmFiles !== null && !activeStep ? (
    <div
      data-testid="conversation-pr-confirm"
      className="mx-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1.5 text-platform-caption text-[var(--cv-fg-secondary)]"
    >
      <p className="font-medium">
        {studioT("studio.git.convPr.confirmTitle", { count: confirmFiles.length })}
      </p>
      {confirmFiles.length > 0 ? (
        <ul className="mt-1 max-h-28 overflow-auto font-mono text-[11px] text-[var(--cv-fg-muted)]">
          {confirmFiles.map((filePath) => (
            <li key={filePath}>{filePath}</li>
          ))}
        </ul>
      ) : null}
      {gitSettings?.createDraftPullRequests && view.kind !== "open_pr" ? (
        <p className="mt-1 text-[var(--cv-fg-muted)]">{studioT("studio.git.convPr.confirmDraft")}</p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="default"
          data-testid="conversation-pr-confirm-submit"
          onClick={() => void startCommitAndPr(undefined, confirmFiles)}
        >
          {view.kind === "open_pr" && view.publish ? studioT("studio.controls.git.commitAndPush") : studioT("studio.git.convPr.confirmAction")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="conversation-pr-confirm-cancel"
          onClick={() => setConfirmFiles(null)}
        >
          {studioT("studio.core.cancel")}
        </Button>
      </div>
    </div>
  ) : null

  const localCommit = closedReview ?? pipelineFailure?.resumeState
  const resume = pipelineFailure ? () => pipelineFailure.reasonCode === "files_changed_since_confirm"
    ? void openConfirmCommitAndPr()
    : void startCommitAndPr({ step: pipelineFailure.step, state: pipelineFailure.resumeState }, pipelineFailure.confirmedPaths) : null
  return (
    <div className="grid min-w-0 gap-1" data-testid="conversation-pr-bar" data-placement="activity">
      {localCommit?.commitSha ? <p className="text-platform-caption" data-testid="conversation-pr-local-commit">
        {studioT("studio.git.prTemplate.localCommit", { sha: localCommit.commitSha.slice(0, 12), branch: localCommit.branchName ?? "" })}
      </p> : null}
      {closedReview && !confirmFiles ? <div role="status" className="text-platform-caption" data-testid="conversation-pr-cancelled">
        {studioT("studio.git.prTemplate.closed")}
        {closedReview.branchName === git?.currentBranch && view.kind !== "open_pr" ? (
          <Button type="button" size="sm" variant="outline" onClick={() => void startCommitAndPr({ step:"create_pr", state:closedReview })}>
            {studioT("studio.git.convPr.resume")}
          </Button>
        ) : null}
      </div> : null}
      {preview ? (
        <div className="grid min-w-0 gap-2 text-platform-caption" data-testid="conversation-pr-review">
          <div className="break-all" dir="ltr">{preview.head} → {preview.base}</div>
          {preview.draft ? <p>{studioT("studio.git.convPr.confirmDraft")}</p> : null}
          <Input aria-label={studioT("studio.remaining.pullRequestTitle")} maxLength={PR_TITLE_UTF16} value={preview.title}
            onChange={event => setPreview({ ...preview, title:event.target.value })} />
          <Textarea rows={7} aria-label={studioT("studio.remaining.pullRequestDescription")} maxLength={PR_BODY_UTF16} value={preview.body}
            onChange={event => setPreview({ ...preview, body:event.target.value })} />
          {preview.commitSha ? <p>{studioT("studio.git.localCommitNote")}</p> : null}
          <div className="flex flex-wrap gap-2">
            {preview.title.trim() ? <Button type="button" size="sm" onClick={() => decide(preview)}>
              {studioT("studio.remaining.createPullRequest")}
            </Button> : null}
            <Button type="button" size="sm" variant="outline" onClick={() => decide(null)}>{studioT("studio.core.cancel")}</Button>
          </div>
        </div>
      ) : activeStep ? (
        <div role="status" className="min-w-0" data-testid="conversation-pr-step">
          <CodevalancheStudioActivityRow icon={<BusyIndicator decorative />}
            label={studioT(COMMIT_AND_PR_STEP_LOCALE_KEYS[activeStep])} />
        </div>
      ) : pipelineFailure && resume ? (
        <div role="alert" className="min-w-0" data-testid="conversation-pr-error">
          <CodevalancheStudioActivityRow icon={<Warning aria-hidden className="size-[var(--cv-icon)]" />}
            className="text-[var(--cv-warning)]"
            label={studioT("studio.git.convPr.failedAt", {
              step: studioT(COMMIT_AND_PR_STEP_LOCALE_KEYS[pipelineFailure.step]),
              reason: pipelineFailure.reasonCode
                ? studioT(COMMIT_AND_PR_REFUSAL_LOCALE_KEYS[pipelineFailure.reasonCode])
                : pipelineFailure.reason,
            })}
            title={pipelineFailure.reason}
            action={<Button variant="native" size="unstyled" type="button" data-testid="conversation-pr-resume"
              className="cv-text-target text-platform-caption underline" onClick={resume}>{studioT("studio.git.convPr.resume")}</Button>} />
        </div>
      ) : view.kind === "commit_and_pr" ? (
        <CodevalancheStudioActivityRow
          data-testid="conversation-commit-and-pr-button"
          icon={<GitPullRequest aria-hidden className="size-[var(--cv-icon)]" />}
          label={studioT("studio.git.convPr.commitAndPr")}
          trailing={loadingConfirmFiles
            ? <span className="flex" data-testid="conversation-commit-and-pr-loading"><BusyIndicator decorative /></span>
            : `${view.changedCount > 0
              ? studioT("studio.git.convPr.changedFiles", { count: view.changedCount })
              : studioT("studio.git.convPr.commitsReady", { count: view.aheadCount })}${view.branch ? ` · ${view.branch}` : ""}`}
          onClick={() => void openConfirmCommitAndPr()}
        />
      ) : view.kind === "open_pr" && view.publish ? (
        // New work the open PR does not have yet: push it there before any Merge.
        <CodevalancheStudioActivityRow
          data-testid="conversation-commit-and-pr-button"
          icon={<GitPullRequest aria-hidden className="size-[var(--cv-icon)]" />}
          label={studioT("studio.controls.git.commitAndPush")}
          trailing={loadingConfirmFiles
            ? <span className="flex" data-testid="conversation-commit-and-pr-loading"><BusyIndicator decorative /></span>
            : `${view.publish.changedCount > 0
              ? studioT("studio.git.convPr.changedFiles", { count: view.publish.changedCount })
              : studioT("studio.git.convPr.commitsReady", { count: view.publish.aheadCount })} · ${studioT("studio.git.convPr.prRef", { number: view.pr.number })}`}
          onClick={() => void openConfirmCommitAndPr()}
        />
      ) : view.kind === "open_pr" && view.showMerge ? (
        <CodevalancheStudioActivityRow
          data-testid="conversation-pr-merge"
          icon={<GitMerge aria-hidden className="size-[var(--cv-icon)]" />}
          label={merging ? studioT("studio.git.merge.merging") : studioT("studio.git.merge.button", { number: view.pr.number })}
          onClick={merging ? undefined : () => void handleMerge(view.pr)}
          interactive={!merging}
        />
      ) : view.kind === "open_pr" ? (
        // A draft, or an open PR GitHub cannot merge yet, still shows in Activity (drum 11, 24 Nov 2026):
        // before, Commit & PR opened the draft and the row simply disappeared.
        <CodevalancheStudioActivityRow
          data-testid="conversation-pr-open"
          icon={<GitPullRequest aria-hidden className="size-[var(--cv-icon)]" />}
          label={studioT("studio.git.convPr.openPr", { number: view.pr.number })}
          trailing={view.pr.draft ? studioT("studio.git.convPr.draft") : undefined}
          external={Boolean(view.pr.url)}
          onClick={view.pr.url ? () => openCodevalancheStudioExternalUrl(view.pr.url) : undefined}
        />
      ) : view.kind === "merged_pr" ? (
        <div className="min-w-0" data-testid="conversation-pr-merged">
          <CodevalancheStudioActivityRow icon={<Check aria-hidden className="size-[var(--cv-icon)]" />}
            label={studioT("studio.git.convPr.merged", { number: view.prNumber })}
            trailing={view.syncedDefaultBranch ? studioT("studio.git.convPr.branchUpdated", { branch: view.syncedDefaultBranch }) : undefined} />
        </div>
      ) : null}
      {confirmBlock}
    </div>
  )
}
