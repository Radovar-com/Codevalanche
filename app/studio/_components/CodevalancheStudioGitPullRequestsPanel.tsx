"use client"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"

import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useRouter } from "next/navigation"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Banner } from "@/components/ui/banner"
import { StatusPill } from "@/components/ui/status"
import { Textarea } from "@/components/ui/textarea"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

import {
  buildCodevalancheStudioPullRequestsView,
  describeCodevalancheStudioPullRequestChecks,
  describeCodevalancheStudioPullRequestMergeability,
  describeCodevalancheStudioPullRequestReview,
  canAskAgentToResolveCodevalancheStudioPullRequest,
  readCodevalancheStudioPullRequestFixInput,
  type CodevalancheStudioPullRequestsResponse,
} from "@/app/studio/_components/codevalancheStudioGitPullRequestsModel"
import {
  buildCodevalancheStudioActivityPullRequestFixPrompt,
  CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT,
  codevalancheStudioIgnoredFilesNotice,
} from "@/app/studio/_components/codevalancheStudioActivityGitModel"
import { pullRequestFormLeft, useCodevalancheStudioKeptGitText, type KeptPullRequestForm } from "./useCodevalancheStudioKeptGitText.ts"
import { buildStudioConversationHref } from "@/app/studio/_components/codevalancheStudioConversationData"
import type { CodevalanchePullRequestDetail } from "@/lib/codevalanche/workspace/git/prReadModel"
import { readCodevalancheStudioPullRequestListResponse } from "./codevalancheStudioPullRequestReadClient.ts"
import { prefillCodevalancheStudioPullRequestTitle } from "./codevalancheStudioPullRequestTitlePrefill.ts"
import { CodevalancheStudioPullRequestDiffStatsSummary } from "./CodevalancheStudioPullRequestDiffStatsSummary.tsx"
import { CodevalancheStudioPullRequestCreatingStatus, CodevalancheStudioPullRequestFixRequestedStatus } from "./CodevalancheStudioPullRequestPendingStates.tsx"
import { CODEVALANCHE_PR_DIFF_STATS_CLIENT_READ_BUDGET_MS } from "./useCodevalancheStudioPullRequestDiffStats.ts"
import { CodevalancheStudioPullRequestReviewActions } from "./CodevalancheStudioPullRequestReviewActions.tsx"
import { CodevalancheStudioPullRequestLineComment, CodevalancheStudioPullRequestMergeAction } from "./CodevalancheStudioPullRequestMergeAndComment.tsx"
import { canMergeCodevalancheStudioPullRequest } from "./codevalancheStudioPullRequestActionsModel.ts"
import { describeCodevalancheStudioPullRequestWatch, type CodevalancheStudioPullRequestWatch as WatchStatus } from "./codevalancheStudioPullRequestWatch.ts"
import { deliverPullRequestFixToConversation } from "./codevalancheStudioPullRequestFixDelivery.ts"
import { buildShortPullRequestFormDefaults } from "./codevalancheStudioPullRequestFormDefaults.ts"
import { requestCodevalancheWorkspace } from "./codevalancheStudioWorkspaceRequest.ts"
import { subscribeToCodevalancheWake } from "@/lib/ui/codevalancheWakeSignal"

type PanelGitSettings = {
  createDraftPullRequests: boolean
  branchPrefix: string
  watchAndFixPullRequests: boolean
  autoMergeWhenReady: boolean
  pullRequestMergeMethod: string
}

const WATCH_POLL_MS = 15_000

const PR_ERROR_KEYS = {
  list: "studio.git.prError.list", detail: "studio.git.prError.detail", create: "studio.git.prError.create",
  review: "studio.git.prError.review", watch: "studio.git.prError.watch", conversation: "studio.git.prError.conversation",
  warning: "studio.git.prError.warning", rollback: "studio.git.prError.restorePartial",
} as const
type PrErrorOperation = keyof typeof PR_ERROR_KEYS

/** Only closed codes and owned copy reach this panel. */
export function describeCodevalancheStudioPrError(operation: PrErrorOperation, cause?: unknown, status?: number): string {
  const record = cause && typeof cause === "object" ? cause as { code?: unknown; error?: unknown; message?: unknown; httpStatus?: unknown; files?: readonly string[] } : {}
  const code = typeof record.code === "string" ? record.code
    : typeof cause === "string" ? cause : typeof record.error === "string" ? record.error : typeof record.message === "string" ? record.message : ""
  switch (code) {
    case "provider_unauthenticated":
      return `${studioT("studio.git.pr.action.signInGh")} ${studioT("studio.git.pr.summary.signedOut")} (CV-PR-101)`
    case "provider_unavailable": return studioT("studio.git.prError.providerUnavailable")
    case "repository_not_on_forge":
      return `${studioT("studio.git.pr.action.addGithubRemote")} ${studioT("studio.git.pr.summary.noRemote")} (CV-PR-102)`
    case "git_not_installed":
      return `${studioT("studio.git.notInstalledNextStep")} ${studioT("studio.git.notInstalled")} (CV-PR-103)`
    case "repository_not_initialized":
      return `${studioT("studio.git.initializeGit")}. ${studioT("studio.git.notARepositoryYet")} (CV-PR-104)`
    case "inside_another_repository":
      return `${studioT("studio.git.openContainingRepository")} ${studioT("studio.git.insideAnotherRepository")} (CV-PR-107)`
    case "watch_disabled": return `${studioT("studio.git.watchDisabledHint")} (CV-PR-105)`
    case "watch_fix_changed": return studioT("studio.git.watchConversationOpenFailed")
    case "watch_stop_not_saved": return studioT("studio.git.prError.stopNotSaved")
    case "watch_not_found":
    case "pull_request_not_found": return studioT("studio.git.prError.missing")
    case "pull_request_template_unreadable": return studioT("studio.git.prTemplate.unreadable")
    case "ignored_files_in_the_way": return codevalancheStudioIgnoredFilesNotice(record.files) ?? studioT(PR_ERROR_KEYS[operation])
    case "status_stale":
    case "remote_conflict":
    case "repository_mismatch": return studioT("studio.git.prError.reviewChanged")
  }
  if (code === studioT("studio.git.pr.reviewStagedFirst") || code === studioT("studio.git.pr.chooseWorkspace")) return `${code} (CV-PR-015)`
  if (status === 401 || record.httpStatus === 401) return `${studioT("studio.account.restoreFailedAction")}. ${studioT("studio.account.error.sessionExpired")} (CV-PR-106)`
  if (operation === "warning" && code.split(":", 1)[0] === "github_credential_disposal_failed") return studioT("studio.git.prError.cleanup")
  return studioT(PR_ERROR_KEYS[operation])
}

function createCodevalancheStudioPrError(operation: PrErrorOperation, payload: unknown, status?: number): Error & { code?: string; httpStatus?: number } {
  const code = payload && typeof payload === "object" && "code" in payload && typeof payload.code === "string" ? payload.code : undefined
  const files = payload && typeof payload === "object" && "files" in payload ? payload.files : undefined
  return Object.assign(new Error(describeCodevalancheStudioPrError(operation, payload, status)), { code, files, httpStatus: status })
}

/**
 * The pull request view of the Changes workbench.
 *
 * It renders what the route says and nothing else: it runs no `gh`, holds no
 * token, and has no code path that turns a failed read into an empty list. All
 * of its wording decisions live in `codevalancheStudioGitPullRequestsModel`, which is
 * where they are tested.
 */
export function CodevalancheStudioGitPullRequestsPanel(input: {
  readonly workspaceId: string | null
  /** The conversation on screen: only its composer takes "Ask agent to resolve". */
  readonly conversationId?: string | null
}) {
  return <CodevalancheStudioGitPullRequestsWorkspacePanel key={JSON.stringify([input.workspaceId, input.conversationId])} workspaceId={input.workspaceId} conversationId={input.conversationId} />
}

function CodevalancheStudioGitPullRequestsWorkspacePanel(input: { readonly workspaceId: string | null; readonly conversationId?: string | null }) {
  const workspaceId = input.workspaceId
  const requestSeq = useRef(0)
  const detailRequestSeq = useRef(0)
  const [response, setResponse] = useState<CodevalancheStudioPullRequestsResponse | null>(null)
  const [readError, setReadError] = useState<CodevalancheStudioPullRequestsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [detail, setDetail] = useState<CodevalanchePullRequestDetail | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [detailReadVersion, setDetailReadVersion] = useState(0)
  const detailReadSequence = useRef(0)
  const detailReadController = useRef<AbortController | null>(null)
  /** The pull request the person opened last: an action that ends later on another one does not bring that one back. */
  const openNumber = useRef<number | null>(null)
  const detailOwnerActive = useRef(true)
  useEffect(() => {
    detailOwnerActive.current = true
    return () => { detailOwnerActive.current = false; detailReadSequence.current += 1; detailReadController.current?.abort() }
  }, [])
  /** The effective Git settings for this workspace (draft default, prefix, watch). */
  const [gitSettings, setGitSettings] = useState<PanelGitSettings | null>(null)
  /** `undefined` until the engine has answered: an unread watch is not a stopped one. */
  const [watch, setWatch] = useState<WatchStatus | null | undefined>(undefined)
  const [watchReadState, setWatchReadState] = useState<"read" | "unread">("read")
  const [watchError, setWatchError] = useState<string | null>(null)
  const [watchStopNotSavedFor, setWatchStopNotSavedFor] = useState<string | null>(null)
  const [watchBusy, setWatchBusy] = useState(false)
  const [watchHandover, setWatchHandover] = useState<"draft_not_empty" | null>(null)
  const watchRead = useRef(0)
  const proposalInFlight = useRef<{ headSha: string; fixKey: string } | null>(null)
  const router = useRouter()
  const [resolution, setResolution] = useState<{
    workspace: string; number: number; headSha: string; prompt: string; conversation: string; state: "waiting" | "accepted" | "failed"
  } | null>(null)
  const resolveState = resolution && resolution.workspace === workspaceId && resolution.number === detail?.number
    && resolution.conversation === (watch?.conversationId || input.conversationId) ? resolution.state : null
  const resolveRequested = resolveState === "accepted"
  const [isCreateOpen, setIsCreateOpen] = useState(false)
  const { text: typed, keep: keepTyped, sending: creating, track: trackCreate } = useCodevalancheStudioKeptGitText<KeptPullRequestForm>(workspaceId, "pull-request")
  // The states hold what the form fills in by itself; typed text stands in front of it.
  const [filledTitle, setCreateTitle] = useState("")
  const createTitle = typed?.title ?? filledTitle
  const formRead = useRef<AbortController | null>(null)
  const edited = useRef({ options: false })
  const [closedDraft, setClosedDraft] = useState(false)
  const [template, setTemplate] = useState<{ body: string; canGenerate: boolean } | null>(null)
  const [branches, setBranches] = useState({ head: "", base: "" })
  const [generating, setGenerating] = useState(false)
  useEffect(() => () => formRead.current?.abort(), [])
  const openCreate = useCallback(() => {
    if (!workspaceId || isCreateOpen) return
    formRead.current?.abort()
    formRead.current = new AbortController()
    const { signal } = formRead.current
    setClosedDraft(false)
    setCreateError(null)
    setTemplate(null)
    setBranches({ head: "", base: "" })
    setIsCreateOpen(true)
    void prefillCodevalancheStudioPullRequestTitle(workspaceId, (subject) => {
      if (!signal.aborted) setCreateTitle(subject)
    })
    void (async () => {
      try {
        const response = await requestCodevalancheWorkspace(workspaceId, "/pull-requests?view=template", { cache: "no-store", signal })
        const draft = await response.json()
        if (signal.aborted) return
        if (!response.ok || !draft?.ok || typeof draft.body !== "string") {
          setCreateError(describeCodevalancheStudioPrError("create", draft, response.status))
          return
        }
        setTemplate(draft)
        setCreateBody(draft.body)
      } catch {
        if (!signal.aborted) setCreateError(studioT("studio.git.prTemplate.unreadable"))
      }
    })()
    void (async () => {
      try {
        const [gitRes, changesRes] = await Promise.all([
          requestCodevalancheWorkspace(workspaceId, `/git?view=activity-git`, { cache: "no-store" }),
          requestCodevalancheWorkspace(workspaceId, `/git?view=changes`, { cache: "no-store" }),
        ])
        const gitPayload = await gitRes.json().catch(() => null) as { state?: { currentBranch?: string; defaultBranch?: string } } | null
        const changesPayload = await changesRes.json().catch(() => null) as {
          ok?: boolean
          changes?: { statusToken?: string; staged?: readonly { path?: string }[]; unstaged?: readonly { path?: string }[]; untracked?: readonly { path?: string }[] }
        } | null
        const stagedPaths = (changesPayload?.changes?.staged ?? []).map((e) => e.path?.trim() || "").filter(Boolean)
        const allChangedPaths = [
          ...stagedPaths,
          ...(changesPayload?.changes?.unstaged ?? []).map((e) => e.path?.trim() || "").filter(Boolean),
          ...(changesPayload?.changes?.untracked ?? []).map((e) => e.path?.trim() || "").filter(Boolean),
        ]
        if (signal.aborted) return
        setBranches({ head: gitPayload?.state?.currentBranch || "", base: gitPayload?.state?.defaultBranch || "main" })
        if (edited.current.options) return
        if (changesPayload?.ok && changesPayload.changes?.statusToken && stagedPaths.length > 0) setPublishStaged(true)
        const defaults = buildShortPullRequestFormDefaults({
          currentBranch: gitPayload?.state?.currentBranch ?? null,
          defaultBranch: gitPayload?.state?.defaultBranch ?? null,
          branchPrefix: gitSettings?.branchPrefix ?? null,
          changedPaths: allChangedPaths,
        })
        setBranchMode(defaults.branchMode)
        setBranchName((current) => current === "" ? defaults.branchName : current)
        setCommitMessage((current) => current === "" ? defaults.commitMessage : current)
        setCreateTitle((current) => current === "" ? defaults.title : current)
      } catch {
        // Best-effort prefill: the fields keep what they show, and the user can still edit manually.
        return
      }
    })()
  }, [gitSettings?.branchPrefix, isCreateOpen, workspaceId])
  const [filledBody, setCreateBody] = useState("")
  const createBody = typed?.body ?? filledBody
  const createBase = typed?.base ?? ""
  const [filledDraft, setCreateDraft] = useState(false)
  const createDraft = typed?.draft ?? filledDraft
  const [publishStaged, setPublishStaged] = useState(false)
  const [branchMode, setBranchMode] = useState<"create" | "attach">("create")
  const [branchName, setBranchName] = useState("")
  const [commitMessage, setCommitMessage] = useState("")
  const [reviewedStaged, setReviewedStaged] = useState<{
    readonly statusToken: string
    readonly paths: readonly string[]
  } | null>(null)
  const [stagedReviewError, setStagedReviewError] = useState<string | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)
  const [createdUrl, setCreatedUrl] = useState<string | null>(null)
  const [lifecycleReceipt, setLifecycleReceipt] = useState<{
    warnings?: readonly string[]
    authority?: {
      scope?: string
      approved?: boolean
      tenantId?: string
      userId?: string
      requestId?: string
      workspaceId?: string
      reviewed?: { statusToken?: string; stagedDigest?: string } | null
    }
    branch?: { name?: string }
    commit?: { sha?: string }
    push?: { oid?: string; confirmation?: string }
    pullRequest?: { url?: string }
    repository?: { nameWithOwner?: string; visibility?: string }
    rollback?: {
      status?: string
      localRestoration?: string
      remoteDisposition?: string
      errors?: readonly string[]
    }
  } | null>(null)

  const view = useMemo(
    () => buildCodevalancheStudioPullRequestsView({ response, loading }),
    [response, loading],
  )

  const refresh = useCallback(async () => {
    if (!workspaceId) return
    // Only the list is read again: the open pull request keeps its own reads and actions.
    const seq = ++requestSeq.current
    setLoading(true)
    setReadError(null)
    try {
      const res = await readCodevalancheStudioPullRequestListResponse(workspaceId)
      const body = await res.json() as CodevalancheStudioPullRequestsResponse
      if (seq !== requestSeq.current) return
      if (body.ok) setResponse(body)
      else setReadError(body)
    } catch {
      if (seq === requestSeq.current) setReadError({ ok: false, code: "pull_request_unavailable", error: describeCodevalancheStudioPrError("list") })
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [workspaceId])

  useEffect(() => {
    setResponse(null)
    setDetail(null)
    setReadError(null)
    void refresh()
    return () => {
      ++requestSeq.current
      ++detailRequestSeq.current
    }
  }, [refresh])

  const failure = readError ? buildCodevalancheStudioPullRequestsView({ response: readError, loading: false }) : null

  // Settings decide the form's defaults; the same resolver the server uses
  // answers here, so "Draft" starts ticked exactly when a create without an
  // explicit draft flag would produce a draft.
  useEffect(() => {
    if (!workspaceId) return
    let cancelled = false
    void requestCodevalancheWorkspace(workspaceId, `/git?view=settings`, { cache: "no-store" })
      .then((res) => res.json().catch(() => null))
      .then((payload: { settings?: { effective?: PanelGitSettings } } | null) => {
        if (cancelled || !payload?.settings?.effective) return
        setGitSettings(payload.settings.effective)
        setCreateDraft(payload.settings.effective.createDraftPullRequests === true)
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [workspaceId])

  const readWatch = useCallback(async (number: number) => {
    if (!workspaceId) return null
    const res = await requestCodevalancheWorkspace(workspaceId, `/pull-requests/${number}/watch`, { cache: "no-store" })
    const payload = await res.json().catch(() => ({})) as { ok?: boolean; watch?: WatchStatus | null; code?: string; error?: string }
    if (!res.ok || !payload.ok) throw createCodevalancheStudioPrError("watch", payload, res.status)
    return payload.watch ?? null
  }, [workspaceId])

  const postWatch = useCallback(async (number: number, body: Record<string, unknown>) => {
    if (!workspaceId) return null
    const res = await requestCodevalancheWorkspace(workspaceId, `/pull-requests/${number}/watch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(body),
    })
    const payload = await res.json().catch(() => ({})) as { ok?: boolean; watch?: WatchStatus | null; code?: string; error?: string }
    if (!res.ok || !payload.ok) {
      throw createCodevalancheStudioPrError("watch", payload, res.status)
    }
    return payload.watch ?? null
  }, [workspaceId])

  const toggleWatch = useCallback(async () => {
    if (!detail || watchBusy) return
    const seq = detailRequestSeq.current
    const watchKey = `${workspaceId}:${detail.number}`
    const action = watch?.active || watchStopNotSavedFor === watchKey ? "stop" : "start"
    setWatchBusy(true)
    setWatchError(null)
    try {
      const next = await postWatch(detail.number, { action })
      ++watchRead.current
      if (seq !== detailRequestSeq.current) return
      setWatch(next)
      setWatchReadState("read")
      if (action === "stop") setWatchStopNotSavedFor((current) => current === watchKey ? null : current)
    } catch (error) {
      // Persistence failures remain attached to their PR even after selection
      // changes: returning to it must still offer a retry of Stop.
      if (action === "stop" && (error as Error & { code?: string }).code === "watch_stop_not_saved") {
        setWatchStopNotSavedFor(watchKey)
      }
      if (seq !== detailRequestSeq.current) return
      setWatchError(describeCodevalancheStudioPrError("watch", error))
    } finally {
      if (seq === detailRequestSeq.current) setWatchBusy(false)
    }
  }, [detail, postWatch, watch?.active, watchBusy, watchStopNotSavedFor, workspaceId])

  // Reads never navigate, create conversations, paste or submit. Only a
  // deliberate paste may seek a receipt, once the draft has reached disk.
  useEffect(() => {
    if (!detail || !workspaceId) return
    let cancelled = false
    const number = detail.number
    const tick = async () => {
      const reading = ++watchRead.current
      const current = () => !cancelled && reading === watchRead.current
      try {
        const status = await readWatch(number)
        if (!current()) return
        const proposal = proposalInFlight.current
        if (proposal && (!status?.active || status.lastError || status.pendingFix?.fixKey !== proposal.fixKey || status.pendingFix.acknowledgedAt)) {
          proposalInFlight.current = null
          setWatchBusy(false)
        }
        setWatch(status)
        setWatchReadState("read")
      } catch {
        // The last status read stays: a failed read does not stop a watch.
        if (current()) setWatchReadState("unread")
      }
    }
    // Ș3: the watch is read while the window is in front; hidden, the clock
    // asks nothing and the watch is read once on return (the coalesced wake).
    const hidden = () => document.visibilityState === "hidden"
    void tick()
    const handle = window.setInterval(() => { if (!hidden()) void tick() }, WATCH_POLL_MS)
    const stopWake = subscribeToCodevalancheWake(() => { void tick() })
    return () => {
      cancelled = true
      window.clearInterval(handle)
      stopWake()
    }
  }, [detail, readWatch, workspaceId])

  const takeProposal = async () => {
    const conversationId = input.conversationId
    const pending = watch?.pendingFix
    if (!detail || !workspaceId || !conversationId || watchBusy || !pending || pending.acknowledgedAt) return
    const seq = detailRequestSeq.current
    const proposal = { headSha: detail.headSha, fixKey: pending.fixKey }
    proposalInFlight.current = proposal
    const current = () => detailOwnerActive.current && seq === detailRequestSeq.current && proposalInFlight.current === proposal
    setWatchBusy(true)
    setWatchError(null)
    try {
      const checked = await postWatch(detail.number, { action: "review_fix", fixKey: pending.fixKey,
        conversationId, headSha: detail.headSha, headRefName: detail.headRefName, url: detail.url })
      if (!current()) return
      ++watchRead.current
      setWatch(checked)
      const fix = checked?.pendingFix
      if (!checked?.active || checked.lastError || checked.conversationId !== conversationId ||
          !fix || fix.fixKey !== pending.fixKey || fix.acknowledgedAt) return
      const paste = { workspaceId, conversationId, prompt: fix.prompt, proposalOnly: true,
        saved: undefined as Promise<boolean> | undefined, outcome: undefined as "accepted" | "draft_not_empty" | undefined }
      window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, { detail: paste }))
      if (paste.outcome === "accepted") {
        setWatchHandover(null)
        const confirmed = await paste.saved
        if (!current()) return
        if (!confirmed) {
          setWatchError(studioT("studio.git.watchConversationOpenFailed"))
          return
        }
        const receipt = await postWatch(detail.number, { action: "acknowledge_fix", fixKey: fix.fixKey })
        if (current()) {
          ++watchRead.current
          setWatch(receipt)
        }
      } else if (paste.outcome) setWatchHandover(paste.outcome)
      else setWatchError(studioT("studio.git.watchConversationOpenFailed"))
    } catch (error) {
      if (current()) setWatchError(describeCodevalancheStudioPrError("watch", error))
    } finally {
      if (current()) {
        proposalInFlight.current = null
        setWatchBusy(false)
      }
    }
  }

  const askAgentToResolve = useCallback(() => {
    if (!detail || !workspaceId) return
    const prompt = buildCodevalancheStudioActivityPullRequestFixPrompt(readCodevalancheStudioPullRequestFixInput(detail))
    const targetConversationId = watch?.conversationId || input.conversationId || null
    if (targetConversationId) {
      const request = { workspace: workspaceId, number: detail.number, headSha: detail.headSha, prompt, conversation: targetConversationId, state: "waiting" } as const
      const busy = studioT("studio.queue.conversationBusy")
      const clearBusy = () => setWatchError(current => current === busy ? null : current)
      const result = deliverPullRequestFixToConversation({
        pendingNotice: { owner: setWatchError, clear: clearBusy },
        workspaceId,
        conversationId: targetConversationId,
        pullRequestNumber: detail.number,
        prompt,
        onSubmission: state => setResolution(current => current !== request ? current
          : state === "stopped" ? null : { ...request, state }),
        navigate: (wsId, convId) => router.push(buildStudioConversationHref(wsId, convId)),
      })
      if (!result.delivered) {
        if (result.reason === "pending") setWatchError(current => current ?? busy)
        else setWatchError(studioT("studio.start.couldNotStartTask"))
        return
      }
      clearBusy()
      // Navigation only puts the request in an inbox. The open chat can confirm its submission.
      setResolution(result.mode === "immediate" ? request : null)
      return
    }
    setWatchError(studioT("studio.git.watchConversationOpenFailed"))
  }, [detail, input.conversationId, router, watch?.conversationId, workspaceId])

  const readReviewedStagedChanges = useCallback(async () => {
    if (!workspaceId) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prChooseWorkspace, studioT("studio.git.pr.chooseWorkspace"))
    setReviewedStaged(null)
    setStagedReviewError(null)
    const statusResponse = await requestCodevalancheWorkspace(workspaceId, `/git?view=changes`,
      { method: "GET", cache: "no-store" },
    )
    const statusPayload = await statusResponse.json().catch(() => ({})) as {
      ok?: boolean
      code?: string
      error?: string
      changes?: { statusToken?: string; staged?: readonly { path?: string }[] }
    }
    if (!statusResponse.ok || !statusPayload.ok || !statusPayload.changes?.statusToken) {
      throw createCodevalancheStudioPrError("review", statusPayload, statusResponse.status)
    }
    const paths = (statusPayload.changes.staged ?? [])
      .map((entry) => entry.path?.trim() || "")
      .filter(Boolean)
    const snapshot = { statusToken: statusPayload.changes.statusToken, paths }
    setReviewedStaged(snapshot)
    setStagedReviewError(paths.length === 0 ? studioT("studio.git.pr.noStagedFiles") : null)
    return snapshot
  }, [workspaceId])

  useEffect(() => {
    setReviewedStaged(null)
    setStagedReviewError(null)
  }, [publishStaged, workspaceId])

  const base = createBase.trim() || branches.base
  const canGenerate = template?.canGenerate && !publishStaged && !creating && branches.head && branches.head !== base
    && (!createBody || createBody === template.body)
  const generateDescription = async () => {
    const signal = formRead.current?.signal
    if (!workspaceId || !canGenerate || !signal || signal.aborted || generating) return
    const revision = edited.current
    setGenerating(true)
    setCreateError(null)
    try {
      const response = await requestCodevalancheWorkspace(workspaceId, "/pull-requests", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal,
        body: JSON.stringify({ generate: "description", base }),
      })
      const data = await response.json()
      if (signal.aborted || revision !== edited.current) return
      if (data?.code === "pull_request_template_unreadable") {
        setTemplate(null)
        setCreateError(studioT("studio.git.prTemplate.unreadable"))
      } else if (response.ok && data?.ok && typeof data.suggestion?.body === "string" && data.suggestion.body.trim()) {
        keepTyped((current) => ({ ...current, body: data.suggestion.body }))
      } else setCreateError(studioT("studio.git.prTemplate.generationFailed"))
    } catch {
      if (!signal.aborted) setCreateError(studioT("studio.git.prTemplate.generationFailed"))
    } finally {
      if (!signal.aborted) setGenerating(false)
    }
  }

  const createPullRequest = useCallback(async () => {
    if (!workspaceId || generating || !template || formRead.current?.signal.aborted) return
    setCreateError(null)
    setCreatedUrl(null)
    setLifecycleReceipt(null)
    try {
      let lifecycle: {
        branchMode: "create" | "attach"
        branchName: string
        commitMessage: string
        statusToken: string
      } | undefined
      if (publishStaged) {
        if (!reviewedStaged || reviewedStaged.paths.length === 0) {
          throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prReviewStagedFirst, studioT("studio.git.pr.reviewStagedFirst"))
        }
        lifecycle = {
          branchMode,
          branchName: branchName.trim(),
          commitMessage: commitMessage.trim(),
          statusToken: reviewedStaged.statusToken,
        }
      }
      const response = await requestCodevalancheWorkspace(workspaceId, `/pull-requests`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: createTitle,
            ...(createBody ? { body: createBody } : {}),
            ...(createBase.trim() ? { base: createBase.trim() } : {}),
            // The checkbox is a BINARY choice the user made, so both answers go
            // on the wire. Omitting `false` let the route fall back to the
            // saved `createDraftPullRequests` default and publish a draft the
            // user had explicitly unticked (18.6). Unread settings and an
            // untouched box say nothing, so the route uses the saved default.
            ...(gitSettings || typed?.draft !== undefined ? { draft: createDraft } : {}),
            ...(lifecycle ? { lifecycle } : {}),
          }),
        },
      )
      const payload = await response.json().catch(() => ({})) as {
        ok?: boolean
        code?: string
        error?: string
        pullRequest?: { url?: string }
        receipt?: {
          warnings?: readonly string[]
          authority?: {
            scope?: string
            approved?: boolean
            tenantId?: string
            userId?: string
            requestId?: string
            workspaceId?: string
            reviewed?: { statusToken?: string; stagedDigest?: string } | null
          }
          branch?: { name?: string }
          commit?: { sha?: string }
          push?: { oid?: string; confirmation?: string }
          pullRequest?: { url?: string }
          repository?: { nameWithOwner?: string; visibility?: string }
          rollback?: {
            status?: string
            localRestoration?: string
            remoteDisposition?: string
            errors?: readonly string[]
          }
        }
      }
      if (payload.receipt) setLifecycleReceipt(payload.receipt)
      if (payload.code === "pull_request_template_unreadable") setTemplate(null)
      if (!response.ok || !payload.ok || !payload.pullRequest?.url) {
        throw createCodevalancheStudioPrError("create", payload, response.status)
      }
      formRead.current?.abort()
      edited.current = { options: false }
      setCreateBody("")
      setCreateTitle("")
      keepTyped((current) => pullRequestFormLeft(current, typed))
      setBranchName("")
      setCommitMessage("")
      setPublishStaged(false)
      setCreateDraft(gitSettings?.createDraftPullRequests === true)
      setCreatedUrl(payload.pullRequest.url)
      setIsCreateOpen(false)
      void refresh()
    } catch (error) {
      setCreateError(describeCodevalancheStudioPrError("create", error))
    }
  }, [
    branchMode,
    branchName,
    commitMessage,
    createBase,
    createBody,
    createDraft,
    createTitle,
    generating,
    gitSettings,
    template,
    typed,
    keepTyped,
    publishStaged,
    reviewedStaged,
    refresh,
    workspaceId,
  ])

  const readDetail = useCallback(async (number: number, clearCurrent: boolean) => {
    if (!workspaceId) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prChooseWorkspace, studioT("studio.git.pr.chooseWorkspace"))
    if (clearCurrent) openNumber.current = number
    else if (openNumber.current !== number) return
    const sequence = ++detailReadSequence.current
    // Opening a pull request fences the watch and conversation actions of the
    // previous one; re-reading the same one does not.
    if (clearCurrent) {
      ++detailRequestSeq.current
      proposalInFlight.current = null
      setWatch(undefined)
      setWatchReadState("read")
      setWatchBusy(false)
    }
    detailReadController.current?.abort()
    const controller = new AbortController()
    detailReadController.current = controller
    let timeout: ReturnType<typeof setTimeout> | null = null
    if (clearCurrent) setDetail(null)
    setDetailError(null)
    setWatchError(null)
    setWatchHandover(null)
    if (clearCurrent) setResolution(null)
    try {
      const { res, body } = await Promise.race([
        (async () => {
          const res = await requestCodevalancheWorkspace(workspaceId, `/pull-requests/${number}`,
            { method: "GET", cache: "no-store", signal: controller.signal },
          )
          const body = await res.json() as { ok?: boolean; pullRequest?: CodevalanchePullRequestDetail; code?: string; error?: string }
          return { res, body }
        })(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            controller.abort()
            reject(new Error(studioT("studio.git.pr.readUnreachable")))
          }, CODEVALANCHE_PR_DIFF_STATS_CLIENT_READ_BUDGET_MS)
        }),
      ])
      if (!detailOwnerActive.current || sequence !== detailReadSequence.current) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prReadFailed, studioT("studio.git.pr.readFailed"))
      if (!res.ok || !body.ok || !body.pullRequest || body.pullRequest.number !== number) {
        setDetailError(describeCodevalancheStudioPrError("detail", body, res.status))
        throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.prReadFailed, studioT("studio.git.pr.readFailed"))
      }
      const next = body.pullRequest
      // Only a proposal is tied to a revision. A watch start or stop still belongs to the pull request.
      if (proposalInFlight.current && (proposalInFlight.current.headSha !== next.headSha || next.state !== "open")) {
        proposalInFlight.current = null
        ++watchRead.current
        setWatch(undefined)
        setWatchBusy(false)
      }
      // Refreshing unchanged details keeps the receipt. A new review can change the request even on the same commit.
      setResolution(current => current && current.headSha === next.headSha
        && current.prompt === buildCodevalancheStudioActivityPullRequestFixPrompt(readCodevalancheStudioPullRequestFixInput(next))
        ? current : null)
      setDetail(next)
      setDetailReadVersion(current => current + 1)
    } catch (error) {
      if (detailOwnerActive.current && sequence === detailReadSequence.current) {
        setDetailError(current => current ?? describeCodevalancheStudioPrError("detail"))
      }
      throw error
    } finally {
      if (timeout) clearTimeout(timeout)
      if (detailReadController.current === controller) detailReadController.current = null
    }
  }, [workspaceId])

  const openDetail = useCallback(async (number: number) => {
    try { await readDetail(number, true) } catch { /* The current read owns its translated refusal. */ }
  }, [readDetail])

  return (
    <section data-testid="git-pull-requests" className="flex min-h-0 flex-col">
      {/* A narrow pane (900 px window) wrapped "Create pull request" onto two
          lines and cut it off: the buttons keep their one line and the
          summary is the part that gives way. A refusal's sentence is drawn
          once, in the refusal box below, not here as well. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-2">
        <h3 className="shrink-0 whitespace-nowrap text-xs uppercase">{studioT("studio.remaining.pullRequests")}</h3>
        <span data-testid="git-pull-requests-summary" className="min-w-0 max-w-full flex-1 truncate text-xs" title={view.kind === "unavailable" ? undefined : view.summary}>{view.kind === "ready" && !view.empty ? view.summary : null}</span>
        <Button variant="native" size="unstyled" className="cv-text-target" type="button" data-testid="git-pull-requests-refresh" onClick={() => void refresh()}>
          {studioT("studio.core.refresh")}
        </Button>
        <Button variant="native" size="unstyled" className="cv-text-target" type="button" data-testid="git-pull-request-create-open" onClick={openCreate}>
          {studioT("studio.remaining.createPullRequest")}
        </Button>
      </div>

      {isCreateOpen ? (
        <form
          data-testid="git-pull-request-create"
          className="space-y-2 border-b px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (!creating) void trackCreate(createPullRequest())
          }}
        >
          <Input
            aria-label={studioT("studio.remaining.pullRequestTitle")}
            maxLength={256}
            value={createTitle}
            onChange={(event) => { keepTyped((current) => ({ ...current, title: event.target.value })) }}
            placeholder={studioT("studio.remaining.pullRequestTitle")}
            required
          />
          <Textarea
            aria-label={studioT("studio.remaining.pullRequestDescription")}
            maxLength={20000}
            value={createBody}
            onChange={(event) => { edited.current = { ...edited.current }; keepTyped((current) => ({ ...current, body: event.target.value })) }}
            placeholder={studioT("studio.remaining.leaveBlankToUseTheRepositoryPullRequestTemplate")}
          />
          {generating || (!template && !createError) ? <span role="status">{studioT("studio.core.loading")}</span>
            : canGenerate ? <Button variant="native" size="unstyled" className="cv-text-target" type="button" data-testid="git-pull-request-generate" onClick={() => void generateDescription()}>{studioT("studio.git.prTemplate.generate")}</Button> : null}
          <Input
            aria-label={studioT("studio.remaining.baseBranch")}
            value={createBase}
            onChange={(event) => { edited.current = { ...edited.current }; keepTyped((current) => ({ ...current, base: event.target.value })) }}
            placeholder={studioT("studio.remaining.baseBranchOptional")}
          />
          <label className="block" data-testid="git-pull-request-draft-row">
            <Checkbox data-testid="git-pull-request-draft" checked={createDraft} onChange={(event) => { keepTyped((current) => ({ ...current, draft: event.target.checked })) }} /> {gitSettings?.createDraftPullRequests ? studioT("studio.git.draftDefaultFromSettings") : studioT("studio.remaining.draft")}
          </label>
          <label className="block">
            <Checkbox
              data-testid="git-pull-request-publish-staged"
              checked={publishStaged}
              onChange={(event) => { edited.current = { ...edited.current, options: true }; setPublishStaged(event.target.checked) }}
            /> {studioT("studio.remaining.publishReviewedStagedChangesFirst")}
          </label>
          {publishStaged ? (
            <fieldset className="space-y-2" data-testid="git-pull-request-lifecycle">
              <Select
                value={branchMode}
                onValueChange={(value) => setBranchMode(value as "create" | "attach")}
              >
                <SelectTrigger aria-label={studioT("studio.remaining.branchAction")} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="create">{studioT("studio.remaining.createBranch")}</SelectItem>
                  <SelectItem value="attach">{studioT("studio.remaining.attachExistingBranch")}</SelectItem>
                </SelectContent>
              </Select>
              <Input
                aria-label={studioT("studio.remaining.branchName")}
                value={branchName}
                onChange={(event) => setBranchName(event.target.value)}
                placeholder={studioT("studio.remaining.featureMyChange")}
                required
              />
              <Input
                aria-label={studioT("studio.remaining.commitMessage")}
                value={commitMessage}
                onChange={(event) => setCommitMessage(event.target.value)}
                placeholder={studioT("studio.remaining.commitMessage")}
                required
              />
              <div data-testid="git-pull-request-reviewed-staged">
                {!(creating) ? <Button variant="native" size="unstyled" className="cv-text-target"
                  type="button"
                  data-testid="git-pull-request-review-staged"

                  onClick={() => {
                    void readReviewedStagedChanges().catch((error) => {
                      setReviewedStaged(null)
                      setStagedReviewError(describeCodevalancheStudioPrError("review", error))
                    })
                  }}
                >
                  {studioT("studio.remaining.reviewStagedChanges")}
                </Button> : null}
                <p>{studioT("studio.remaining.reviewedStagedFiles")}{reviewedStaged?.paths.length ?? 0}{studioT("studio.remaining.copy")}</p>
                {reviewedStaged && reviewedStaged.paths.length > 0 ? (
                  <ul>{reviewedStaged.paths.map((filePath) => <li key={filePath}>{filePath}</li>)}</ul>
                ) : null}
                {stagedReviewError ? <Banner tone="danger">{stagedReviewError}</Banner> : null}
              </div>
            </fieldset>
          ) : null}
          <div className="space-x-4" data-testid="git-pull-request-create-actions">
            {creating ? <CodevalancheStudioPullRequestCreatingStatus /> : !(!template || generating || !createTitle.trim()
                || (publishStaged && (!branchName.trim() || !commitMessage.trim()))
                || (publishStaged && !reviewedStaged)) ? <Button variant="native" size="unstyled" className="cv-text-target" type="submit">
              {publishStaged ? studioT("studio.remaining.publishAndCreatePullRequest") : studioT("studio.remaining.createPullRequest")}
            </Button> : null}
            {!(creating) ? <Button variant="native" size="unstyled" className="cv-text-target" type="button" data-testid="git-pull-request-close-form" onClick={() => {
              formRead.current?.abort()
              setGenerating(false)
              setClosedDraft(true)
              setIsCreateOpen(false)
            }}>{studioT("studio.core.cancel")}</Button> : null}
          </div>
        </form>
      ) : null}

      {closedDraft ? <p role="status" data-testid="git-pull-request-local-form">{studioT("studio.git.prTemplate.closed")}</p> : null}
      {createError ? <Banner tone="danger" data-testid="git-pull-request-create-error">{createError}</Banner> : null}
      {createdUrl ? <a data-testid="git-pull-request-created" className="px-3 py-2" href={createdUrl}>{studioT("studio.remaining.openCreatedPullRequest")}</a> : null}
      {lifecycleReceipt ? (
        <p
          className="px-3 py-2 text-xs"
          data-testid="git-pull-request-lifecycle-receipt"
          data-commit-sha={lifecycleReceipt.commit?.sha ?? ""}
          data-branch={lifecycleReceipt.branch?.name ?? ""}
          data-repository-visibility={lifecycleReceipt.repository?.visibility ?? ""}
          data-repository={lifecycleReceipt.repository?.nameWithOwner ?? ""}
          data-authority-scope={lifecycleReceipt.authority?.scope ?? ""}
          data-authority-approved={String(lifecycleReceipt.authority?.approved === true)}
          data-authority-tenant-id={lifecycleReceipt.authority?.tenantId ?? ""}
          data-authority-user-id={lifecycleReceipt.authority?.userId ?? ""}
          data-authority-request-id={lifecycleReceipt.authority?.requestId ?? ""}
          data-authority-workspace-id={lifecycleReceipt.authority?.workspaceId ?? ""}
          data-reviewed-status-token={lifecycleReceipt.authority?.reviewed?.statusToken ?? ""}
          data-reviewed-staged-digest={lifecycleReceipt.authority?.reviewed?.stagedDigest ?? ""}
          data-pushed-oid={lifecycleReceipt.push?.oid ?? ""}
          data-push-confirmation={lifecycleReceipt.push?.confirmation ?? ""}
          data-lifecycle-warnings={lifecycleReceipt.warnings?.join(" | ") ?? ""}
          data-rollback={lifecycleReceipt.rollback?.status ?? ""}
          data-local-restoration={lifecycleReceipt.rollback?.localRestoration ?? ""}
          data-remote-disposition={lifecycleReceipt.rollback?.remoteDisposition ?? ""}
        >
          {lifecycleReceipt.rollback?.localRestoration === "partial"
            ? describeCodevalancheStudioPrError("rollback")
            : lifecycleReceipt.rollback?.localRestoration === "complete" && lifecycleReceipt.rollback?.remoteDisposition === "not_published"
            ? studioT("studio.git.prTemplate.restored")
            : lifecycleReceipt.rollback?.remoteDisposition === "published_retained"
            ? studioT("studio.git.publish.outcomeUnknown", { branch: lifecycleReceipt.branch?.name ?? "" })
            : lifecycleReceipt.rollback?.remoteDisposition === "unknown_retained"
            ? studioT("studio.git.publish.remoteUnconfirmed", { branch: lifecycleReceipt.branch?.name ?? "" })
            : lifecycleReceipt.rollback?.remoteDisposition === "concurrent_update_retained"
              ? studioT("studio.git.publish.remoteAdvanced", { branch: lifecycleReceipt.branch?.name ?? "" })
              : lifecycleReceipt.rollback?.status === "complete" && lifecycleReceipt.rollback?.remoteDisposition === "deleted"
                ? studioT("studio.git.publish.remoteDeleted", { branch: lifecycleReceipt.branch?.name ?? "" })
                : lifecycleReceipt.rollback?.status === "complete"
                  ? studioT("studio.git.publish.remoteRetained", { branch: lifecycleReceipt.branch?.name ?? "" })
              : lifecycleReceipt.rollback?.status === "partial"
                ? describeCodevalancheStudioPrError("rollback")
                : lifecycleReceipt.pullRequest?.url
                  ? studioT("studio.git.publish.published", { branch: lifecycleReceipt.branch?.name ?? "", sha: lifecycleReceipt.commit?.sha?.slice(0, 12) ?? "" })
                  : lifecycleReceipt.rollback?.status === "not_needed" && !lifecycleReceipt.commit && !lifecycleReceipt.push
                    ? studioT("studio.git.publish.notStarted", { branch: lifecycleReceipt.branch?.name ?? "" })
                    : studioT("studio.git.publish.needsInspection", { branch: lifecycleReceipt.branch?.name ?? "" })}
          {lifecycleReceipt.warnings?.length
            ? ` ${lifecycleReceipt.warnings.map((warning) => describeCodevalancheStudioPrError("warning", warning)).filter((message, index, messages) => messages.indexOf(message) === index).join(" ")}`
            : null}
        </p>
      ) : null}

      {view.kind === "loading" && !readError ? <LoadingState label={view.summary} /> : null}
      {failure?.kind === "unavailable" ? (
        <div data-testid="git-pull-requests-refusal" data-error-code={failure.code}>
          <ErrorState presentation="panel" message={describeCodevalancheStudioPrError("list", readError)} retryLabel={studioT("studio.core.retry")} onRetry={() => void refresh()} />
        </div>
      ) : null}
      {view.kind === "ready" && view.empty && !readError ? <EmptyState message={view.summary} actionLabel={studioT("studio.remaining.createPullRequest")} onAction={openCreate} /> : null}

      {view.kind === "ready" ? (
        <ul className="min-h-0 flex-1 overflow-auto">
          {view.rows.map((row) => (
            <li key={row.rowKey} data-testid={`git-pull-request-${row.number}`}>
              <Button variant="native" size="unstyled" type="button" className="w-full text-start px-3 py-1" onClick={() => void openDetail(row.number)}>
                <span>{row.draft ? studioT("studio.componentCopy.draft", { title: row.title }) : row.title}</span>
                <span className="block text-xs">{row.detail}</span>
              </Button>
            </li>
          ))}
          {view.limitNote ? <li data-testid="git-pull-requests-older" className="px-3 py-1 text-xs">{view.limitNote}</li> : null}
        </ul>
      ) : null}

      {detailError ? (
        <Banner tone="danger" data-testid="git-pull-request-detail-error">{detailError}</Banner>
      ) : null}

      {detail ? (
        <Card variant="inset" padding="sm" className="space-y-2" data-testid="git-pull-request-detail" data-pr-number={detail.number}>
          <StatusPill tone={describeCodevalancheStudioPullRequestChecks(detail).tone === "passing" ? "success" : describeCodevalancheStudioPullRequestChecks(detail).tone === "failing" ? "danger" : describeCodevalancheStudioPullRequestChecks(detail).tone === "pending" ? "warning" : "neutral"} data-testid="git-pull-request-checks" data-tone={describeCodevalancheStudioPullRequestChecks(detail).tone}>
            {describeCodevalancheStudioPullRequestChecks(detail).label}
          </StatusPill>
          <StatusPill data-testid="git-pull-request-mergeability">
            {describeCodevalancheStudioPullRequestMergeability(detail)}
          </StatusPill>
          <StatusPill data-testid="git-pull-request-review">{describeCodevalancheStudioPullRequestReview(detail)}</StatusPill>
          <CodevalancheStudioPullRequestDiffStatsSummary workspaceId={workspaceId!} detail={detail} detailReadVersion={detailReadVersion} onRefreshDetail={() => readDetail(detail.number, false)} />
          {canAskAgentToResolveCodevalancheStudioPullRequest(detail) ? (
            (resolveRequested ? <CodevalancheStudioPullRequestFixRequestedStatus /> : <Button variant="native" size="unstyled" className="cv-text-target"
              type="button"
              data-testid="git-pull-request-ask-agent"
              disabled={resolveState === "waiting"}
              onClick={askAgentToResolve}
            >
              {studioT("studio.git.askAgentToResolve")}
            </Button>)
          ) : null}
          {resolveState === "failed" && !watchError ? <Banner tone="danger">{studioT("studio.start.couldNotStartTask")}</Banner> : null}
          {detail.state === "open" ? <CodevalancheStudioPullRequestLineComment key={`${workspaceId}:${detail.number}`} workspaceId={workspaceId!} number={detail.number}
            baseSha={detail.baseSha} headSha={detail.headSha} onCommented={() => readDetail(detail.number, false)} /> : null}
          {detail.state === "open" ? <CodevalancheStudioPullRequestReviewActions workspaceId={workspaceId!} number={detail.number} onReviewed={() => readDetail(detail.number, false)} /> : null}
          {canMergeCodevalancheStudioPullRequest(detail) ? <CodevalancheStudioPullRequestMergeAction key={`merge:${workspaceId}:${detail.number}:${gitSettings?.pullRequestMergeMethod ?? ""}`}
            workspaceId={workspaceId!} number={detail.number} headSha={detail.headSha} settingsMethod={gitSettings?.pullRequestMergeMethod ?? null}
            onRefused={() => { void Promise.allSettled([readDetail(detail.number, false)]) }}
            onMerged={() => { void Promise.allSettled([readDetail(detail.number, false), refresh()]) }} /> : null}
          <div className="mt-1 text-xs" data-testid="git-pull-request-watch" data-watch-active={watch?.active ? "true" : "false"}>
            {!(watchBusy || detail.state !== "open") && (watch !== undefined || watchStopNotSavedFor === `${workspaceId}:${detail.number}`) ? <Button variant="native" size="unstyled" className="cv-text-target"
              type="button"
              data-testid="git-pull-request-watch-toggle"

              onClick={() => void toggleWatch()}
            >
              {watch?.active || watchStopNotSavedFor === `${workspaceId}:${detail.number}`
                ? studioT("studio.git.stopWatching")
                : studioT("studio.git.watchPullRequest")}
            </Button> : null}
            {watch !== undefined ? <StatusPill tone={watch?.active ? "accent" : "neutral"} data-testid="git-pull-request-watch-status">
              {describeCodevalancheStudioPullRequestWatch(watch)}
            </StatusPill> : null}
            {watch?.active ? <p data-testid="git-pull-request-watch-lifetime">{studioT("studio.git.watchContinuesAfterRestart")}</p> : null}
            {watch?.active && watch.lastPlan?.action === "wait" && watch.lastPlan.reason ? (
              <p>{describeWatchReason(watch.lastPlan.reason)}</p>
            ) : null}
            {watch?.pendingFix?.acknowledgedAt ? <p>{studioT("studio.git.watchFixPending")}</p> : null}
            {watch?.active && !watch.lastError && watch.pendingFix && !watch.pendingFix.acknowledgedAt ? (
              <div data-testid="git-pull-request-watch-handover" data-handover={watchHandover ?? "available"}>
                <p>{studioT(watchHandover === "draft_not_empty" ? "studio.git.watchFixBlockedByDraft"
                  : "studio.git.watchFixWaitingConversation")}</p>
                {watch.conversationId && watch.conversationId !== input.conversationId && workspaceId ? (
                  <Button variant="native" size="unstyled" className="cv-text-target" type="button"
                    onClick={() => router.push(buildStudioConversationHref(workspaceId, watch.conversationId!))}>
                    {studioT("studio.git.watchConversationTitle", { number: detail.number })}
                  </Button>
                ) : null}
                {!watchBusy && !watchStopNotSavedFor && input.conversationId &&
                  (!watch.conversationId || watch.conversationId === input.conversationId) ? (
                  <Button variant="native" size="unstyled" className="cv-text-target" type="button"
                    data-testid="git-pull-request-watch-open-conversation" onClick={() => void takeProposal()}>
                    {studioT("studio.git.openFixConversation")}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {watch?.lastError ? <Banner tone="danger">{describeCodevalancheStudioPrError("watch", watch.lastError)}</Banner> : null}
            {watchReadState === "unread" && !watchError ? <Banner tone="danger">{studioT("studio.git.prError.watch")}</Banner> : null}
            {watchError ? <Banner tone="danger" data-testid="git-pull-request-watch-error">{watchError}</Banner> : null}
            {!watch?.active && gitSettings && !gitSettings.watchAndFixPullRequests ? <p>{studioT("studio.git.watchDisabledHint")}</p> : null}
          </div>
        </Card>
      ) : null}
    </section>
  )
}

const WATCH_REASON_KEYS = {
  checks_pending: "studio.git.watchReason.checks_pending",
  fix_already_requested: "studio.git.watchReason.fix_already_requested",
  draft: "studio.git.watchReason.draft",
  no_checks: "studio.git.watchReason.no_checks",
  review_changes_requested: "studio.git.watchReason.review_changes_requested",
  mergeability_unknown: "studio.git.watchReason.mergeability_unknown",
  auto_merge_off: "studio.git.watchReason.auto_merge_off",
  merge_already_attempted: "studio.git.watchReason.merge_already_attempted",
} as const

function describeWatchReason(reason: string): string {
  const key = (WATCH_REASON_KEYS as Record<string, (typeof WATCH_REASON_KEYS)[keyof typeof WATCH_REASON_KEYS]>)[reason]
  return key ? studioT(key) : studioT("studio.git.prError.waiting")
}

