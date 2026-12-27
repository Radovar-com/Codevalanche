"use client"

import { readResponseBody } from "../../../../lib/client-runtime/codevalancheResponseBody.ts"
import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceSearchReplaceRequests } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { useCallback, useEffect, useReducer, useRef, useState } from "react"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { localizeCodevalancheFailure } from "../../../../lib/localization/codevalancheLocalizedFailure.ts"
import { CodevalancheStudioRequestError, createCodevalancheStudioRequestError } from "../codevalancheStudioFailureMessage.ts" // #155 (b)
import type { FormEvent } from "react"

import {
  buildCodevalancheStudioSearchReplaceSelections,
  countCodevalancheStudioSearchReplaceSelectedMatches,
  createInitialCodevalancheStudioSearchReplaceState,
  codevalancheStudioSearchReplaceReducer,
  parseCodevalancheStudioSearchReplacePatterns,
  type CodevalancheStudioSearchReplaceAction,
  type CodevalancheStudioSearchReplaceState,
} from "@/app/studio/_components/codevalancheStudioSearchReplaceModel"
import {
  type AppliedReplacement,
  type ReplacementRequest,
  readWorkspaceReplacement,
  readWorkspaceSearchReport,
} from "@/lib/codevalanche/workspace/workspaceSearchReplaceContract.ts"
import {
  CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD,
  isCodevalancheWorkspaceResponseCurrent,
} from "@/lib/codevalanche/workspace/codevalancheWorkspaceRequestAuthority.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()

type CodevalancheStudioSearchReplaceRevealTarget = {
  path: string
  lineNumber: number
  nonce: number
}

export type CodevalancheStudioSearchReplaceController = {
  state: CodevalancheStudioSearchReplaceState
  dispatch: (action: CodevalancheStudioSearchReplaceAction) => void
  selectedMatchCount: number
  dirtyPaths: string[]
  revealTarget: CodevalancheStudioSearchReplaceRevealTarget | null
  onSubmitSearch: (event: FormEvent<HTMLFormElement>) => Promise<void>
  onOpenMatch: (path: string, lineNumber: number) => Promise<void>
  onPreviewReplacement: () => Promise<void>
  onApplyReplacement: () => Promise<void>
  onUndoReplacement: (input?: { acknowledgeExternalChanges?: boolean }) => Promise<void>
  refreshError: string | null
  refreshing: boolean
  onRetryWorkspaceRead: () => Promise<void>
}

type ControllerInput = {
  workspaceId: string | null
  /** Paths whose editor buffer has unsaved changes; never replaced. */
  dirtyPaths: string[]
  onSelectPath: (path: string) => Promise<void>
  /** Re-reads the open file so clean buffers pick up the replacement. */
  onWorkspaceFilesChanged: () => Promise<void>
}

export function useCodevalancheStudioSearchReplaceController(
  input: ControllerInput,
): CodevalancheStudioSearchReplaceController {
  const [state, dispatch] = useReducer(
    codevalancheStudioSearchReplaceReducer,
    undefined,
    createInitialCodevalancheStudioSearchReplaceState,
  )
  const [revealTarget, setRevealTarget] = useState<CodevalancheStudioSearchReplaceRevealTarget | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const refreshTicketRef = useRef(0)
  const revealTicketRef = useRef(0)

  const workspaceId = input.workspaceId
  const dirtyPaths = input.dirtyPaths

  /**
   * Which workspace this panel is about.
   *
   * A workspace search over a large tree easily outlives a project switch,
   * and the reducer was never reset on one: project A's matches stayed in the
   * panel, selectable, and a Replace would then have been planned against
   * project B. The generation advances on every switch, the reducer is
   * cleared, and every in-flight request is aborted.
   */
  const workspaceGenerationRef = useRef(0)
  const workspaceIdRef = useRef(workspaceId)
  workspaceIdRef.current = workspaceId
  const workspaceAbortRef = useRef<AbortController | null>(null)
  // Only the GET belongs to the current query. Apply and Undo keep their
  // independent workspace lifetime even while the next search starts.
  const searchReadRef = useRef<AbortController | null>(null)
  const searchTicketRef = useRef(0)
  const searchKey = JSON.stringify([state.query, state.caseSensitive, state.wholeWord, state.includePatterns, state.excludePatterns])
  const searchKeyRef = useRef(searchKey)
  useEffect(() => () => {
    searchReadRef.current?.abort()
    searchReadRef.current = null
  }, [workspaceId, searchKey])
  if (searchKeyRef.current !== searchKey) {
    searchTicketRef.current += 1
    searchKeyRef.current = searchKey
  }
  const previewTicketRef = useRef(0)
  // Only unsaved files among the results change what a preview replaces.
  const dirtyResults = JSON.stringify((state.report?.files ?? []).map(file => file.path).filter(path => dirtyPaths.includes(path)))
  const previewKey = JSON.stringify([
    workspaceId, searchKey, state.replacement,
    state.deselectedMatchIds, state.deselectedPaths, dirtyResults,
  ])
  const previewKeyRef = useRef(previewKey)
  const previewReportRef = useRef(state.report)
  if (previewKeyRef.current !== previewKey || previewReportRef.current !== state.report) {
    previewTicketRef.current += 1
    previewKeyRef.current = previewKey
    previewReportRef.current = state.report
  }
  // The late answer of a retired preview is dropped, so the panel must not wait for it.
  useEffect(() => { dispatch({ type: "planOutdated" }) }, [dirtyResults])
  useEffect(() => {
    workspaceGenerationRef.current += 1
    workspaceAbortRef.current?.abort()
    const controller = new AbortController()
    workspaceAbortRef.current = controller
    dispatch({ type: "reset" })
    setRevealTarget(null)
    refreshTicketRef.current++
    setRefreshError(null); setRefreshing(false)
    return () => {
      controller.abort()
      if (workspaceAbortRef.current === controller) workspaceAbortRef.current = null
    }
  }, [workspaceId])

  /** Captured at request time; compared against the panel at response time. */
  const openRequest = () => {
    const generation = workspaceGenerationRef.current
    const requestWorkspaceId = workspaceIdRef.current
    return {
      signal: workspaceAbortRef.current?.signal,
      isCurrent: (payload?: Record<string, unknown>) =>
        isCodevalancheWorkspaceResponseCurrent({
          requestGeneration: generation,
          currentGeneration: workspaceGenerationRef.current,
          requestWorkspaceId: requestWorkspaceId ?? "",
          currentWorkspaceId: workspaceIdRef.current,
          payloadWorkspaceId: payload?.workspaceId,
        }),
    }
  }

  const onSubmitSearch = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!workspaceId) {
      dispatch({ type: "failed", error: studioT("studio.files.projectFirst") })
      return
    }
    const query = state.query
    if (!query) {
      dispatch({ type: "failed", error: studioT("studio.search.enterText") })
      return
    }

    const request = openRequest()
    const ticket = ++searchTicketRef.current
    searchReadRef.current?.abort()
    const read = new AbortController()
    searchReadRef.current = read
    const key = searchKey
    const isLatest = () => !read.signal.aborted && ticket === searchTicketRef.current && searchKeyRef.current === key
    dispatch({ type: "searchStarted" })
    try {
      const params = new URLSearchParams({ query })
      if (state.caseSensitive) params.set("caseSensitive", "1")
      if (state.wholeWord) params.set("wholeWord", "1")
      const include = parseCodevalancheStudioSearchReplacePatterns(state.includePatterns)
      const exclude = parseCodevalancheStudioSearchReplacePatterns(state.excludePatterns)
      if (include.length > 0) params.set("include", include.join(","))
      if (exclude.length > 0) params.set("exclude", exclude.join(","))

      params.set(CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD, workspaceId)
      const { path, method } = codevalancheWorkspaceSearchReplaceRequests.GET(workspaceId)
      const response = await requestRouteWithin(
        `${path}?${params.toString()}`,
        { method, cache: "no-store", signal: read.signal },
      )
      if (!isLatest() || !request.isCurrent()) return
      const payload: unknown = await readResponseBody(response)
      if (!isLatest() || !request.isCurrent()) return
      const report = response.ok && readWorkspaceSearchReport(payload, workspaceId, {
        query, caseSensitive: state.caseSensitive, wholeWord: state.wholeWord,
        includePatterns: include, excludePatterns: exclude,
      })
      if (!report) throw createCodevalancheStudioRequestError(payload, studioT("studio.search.workspaceFailed"))
      dispatch({ type: "searchSucceeded", report })
    } catch (error) {
      if (!request.isCurrent()) return
      if (!isLatest()) return
      dispatch({ type: "failed", error: readErrorMessage(error, studioT("studio.search.workspaceFailed")) })
    } finally {
      if (searchReadRef.current === read) searchReadRef.current = null
    }
  }, [
    state.caseSensitive,
    state.excludePatterns,
    state.includePatterns,
    state.query,
    state.wholeWord,
    workspaceId,
  ])

  const onOpenMatch = useCallback(async (path: string, lineNumber: number) => {
    const request = openRequest()
    const ticket = ++revealTicketRef.current
    await input.onSelectPath(path)
    if (ticket !== revealTicketRef.current || request.signal?.aborted || !request.isCurrent()) return
    setRevealTarget({ path, lineNumber, nonce: Date.now() })
  }, [input.onSelectPath])

  const onRetryWorkspaceRead = useCallback(async () => {
    const request = openRequest()
    const ticket = ++refreshTicketRef.current
    setRefreshing(true); setRefreshError(null)
    try { await input.onWorkspaceFilesChanged() }
    catch {
      if (request.isCurrent() && ticket === refreshTicketRef.current) setRefreshError(studioT("studio.files.loadCurrentFailed"))
    } finally {
      if (request.isCurrent() && ticket === refreshTicketRef.current) setRefreshing(false)
    }
  }, [input.onWorkspaceFilesChanged, workspaceId])

  const onPreviewReplacement = useCallback(async () => {
    if (!workspaceId) return
    const selections = buildCodevalancheStudioSearchReplaceSelections({ state, dirtyPaths })
    if (selections.length === 0) {
      dispatch({ type: "failed", error: studioT("studio.search.selectMatch") })
      return
    }

    const request = openRequest()
    const ticket = ++previewTicketRef.current
    const key = previewKey
    const isLatest = () => ticket === previewTicketRef.current && previewKeyRef.current === key
    dispatch({ type: "planStarted" })
    try {
      const plan = await postSearchReplace({
        workspaceId,
        signal: request.signal,
        body: {
          action: "plan",
          query: state.query,
          replacement: state.replacement,
          selections,
          dirtyPaths,
        },
      })
      if (!request.isCurrent() || !isLatest() || plan.action !== "plan") return
      dispatch({ type: "planSucceeded", plan: plan.plan })
    } catch (error) {
      if (!request.isCurrent()) return
      if (!isLatest()) return
      dispatch({ type: "failed", error: readErrorMessage(error, studioT("studio.search.replaceFailed")) })
    }
  }, [dirtyPaths, state, workspaceId])

  const onApplyReplacement = useCallback(async () => {
    const plan = state.plan
    if (!workspaceId || !plan) return
    const selections = buildCodevalancheStudioSearchReplaceSelections({ state, dirtyPaths })

    const request = openRequest()
    const showApplied = (result: AppliedReplacement, unverified = false) => {
      // A case-insensitive search may select text already equal to the
      // replacement. Keep the engine's full path set for the undo receipt.
      const changed = result.plan.files.filter(file => file.preimageSha256 !== file.postimageSha256)
      dispatch({
        type: "applySucceeded",
        sourceReport: state.report,
        applied: {
          unverified,
          runId: result.runId,
          undoSnapshotId: result.undoSnapshotId,
          changedPaths: result.changedPaths,
          fileCount: changed.length,
          matchCount: selections.filter(item => item.matchText !== state.replacement).length,
        },
      })
    }
    dispatch({ type: "applyStarted" })
    try {
      const applied = await postSearchReplace({
        workspaceId,
        signal: request.signal,
        body: {
          action: "apply",
          query: state.query,
          replacement: state.replacement,
          selections,
          dirtyPaths,
          expectedPlanSha256: plan.planSha256,
        },
      })
      if (!request.isCurrent() || applied.action !== "apply") return
      showApplied(applied.result)
      await onRetryWorkspaceRead()
    } catch (error) {
      if (!request.isCurrent()) return
      // Something failed after the files changed: they are shown as changed, with their undo.
      if (error instanceof SearchReplaceRequestError && error.applied) {
        showApplied(error.applied, true)
        void onRetryWorkspaceRead()
      }
      dispatch({ type: "failed", error: readErrorMessage(error, studioT("studio.search.replaceFailed")) })
    }
  }, [dirtyPaths, onRetryWorkspaceRead, state, workspaceId])

  const onUndoReplacement = useCallback(async (
    undoInput: { acknowledgeExternalChanges?: boolean } = {},
  ) => {
    const applied = state.applied
    if (!workspaceId || !applied) return

    const request = openRequest()
    const reviewed = undoInput.acknowledgeExternalChanges ? state.undoReviewedState : null
    searchReadRef.current?.abort()
    previewTicketRef.current++
    dispatch({ type: "undoStarted" })
    try {
      const undone = await postSearchReplace({
        workspaceId,
        signal: request.signal,
        changedPaths: applied.changedPaths,
        body: {
          action: "undo",
          undoSnapshotId: applied.undoSnapshotId,
          acknowledgeExternalChanges: reviewed !== null,
          ...(reviewed ? { reviewedStateSha256: reviewed } : {}),
        },
      })
      if (!request.isCurrent() || undone.action !== "undo") return
      dispatch({ type: "undoSucceeded", restoredPaths: undone.result.restoredPaths })
      await onRetryWorkspaceRead()
    } catch (error) {
      if (!request.isCurrent()) return
      if (error instanceof SearchReplaceRequestError && error.code === "undo_stale") {
        dispatch({ type: "undoRefusedAsStale", confirmed: reviewed !== null, divergedPaths: error.divergedPaths, reviewedState: error.reviewedState })
        return
      }
      dispatch({ type: "failed", error: readErrorMessage(error, studioT("studio.search.replaceFailed")) })
    }
  }, [onRetryWorkspaceRead, state.applied, state.undoReviewedState, workspaceId])

  return {
    state,
    dispatch,
    selectedMatchCount: countCodevalancheStudioSearchReplaceSelectedMatches({ state, dirtyPaths }),
    dirtyPaths,
    revealTarget,
    onSubmitSearch,
    onOpenMatch,
    onPreviewReplacement,
    onApplyReplacement,
    onUndoReplacement,
    refreshError,
    refreshing,
    onRetryWorkspaceRead,
  }
}

class SearchReplaceRequestError extends Error {
  readonly code: string
  readonly divergedPaths: string[]
  readonly reviewedState: string | null
  /** The replacement that was written although the request failed. */
  readonly applied: AppliedReplacement | null

  constructor(message: string, code: string, divergedPaths: string[], reviewedState: string | null, applied: AppliedReplacement | null) {
    super(message)
    this.name = "SearchReplaceRequestError"
    this.code = code
    this.divergedPaths = divergedPaths
    this.reviewedState = reviewedState
    this.applied = applied
  }
}

async function postSearchReplace(input: {
  workspaceId: string
  body: ReplacementRequest
  changedPaths?: readonly string[]
  signal?: AbortSignal
}) {
  // The workspace travels in the query string, not the body: the body is a
  // strict discriminated union that the service functions are spread from,
  // and a routing field has no business inside a replacement request.
  const { path, method } = codevalancheWorkspaceSearchReplaceRequests.POST(input.workspaceId)
  const response = await requestRouteWithin(
    `${path}?${CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD}=${encodeURIComponent(input.workspaceId)}`,
    {
      method,
      headers: { "Content-Type": "application/json" },
      signal: input.signal,
      body: JSON.stringify(input.body),
    },
  )
  const payload: unknown = await readResponseBody(response)
  const reply = readWorkspaceReplacement(payload, response.ok, input.workspaceId, input.body, input.changedPaths)
  if (!reply || reply.action === "failed") {
    const review = reply && "review" in reply ? reply.review : null
    throw new SearchReplaceRequestError(
      reply?.error ?? studioT("studio.search.replaceFailed"),
      reply?.code ?? "unknown",
      review?.divergedPaths ?? [],
      review?.reviewedStateSha256 ?? null,
      reply && "applied" in reply ? reply.applied ?? null : null,
    )
  }
  return reply
}

function readErrorMessage(error: unknown, fallback: string) {
  // eslint-disable-next-line no-console -- the raw cause stays in the log; the person sees the localized sentence
  console.warn("Codevalanche search or replacement failed", error)
  const cause = error instanceof CodevalancheStudioRequestError
    ? { code: error.code, error: error.detail, message: error.message }
    : error
  return localizeCodevalancheFailure(cause, `${fallback} ${studioT("studio.failure.retryHint")}`, studioT, { files: true })
}
