"use client"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { presentCodevalancheFailure, toCodevalancheFailureNotice, type CodevalancheFailureText } from "../../../lib/agent/codevalancheUserFacingFailure.ts"
import { runCodevalancheStudioBackgroundRead } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { useEffect, useMemo, useState } from "react"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { fetchWorkspaceConversationBodySearch, fetchWorkspaceConversationList, type CodevalancheWorkspaceConversationSearchHit } from "./codevalancheStudioConversationData"

const CHAT_BODY_SEARCH_DEBOUNCE_MS = 250
export type SidebarSearchPhaseOutcome = {
  status: "pending" | "provided" | "success" | "failed" | "not_requested"
  count?: number
  /** More matches exist on the server than one search reads. */
  limited?: true
  statusCode?: number
  failure?: CodevalancheFailureText
}
type Outcomes = Record<string, SidebarSearchPhaseOutcome>
type SearchAnswers<T> = { key: string; data: Record<string, T[]>; outcomes: Outcomes }

function failedOutcome(error: unknown, sentence: string): SidebarSearchPhaseOutcome {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined
  return {
    status: "failed",
    ...(typeof status === "number" ? { statusCode: status } : {}),
    failure: presentCodevalancheFailure(error, sentence),
  }
}

// Include queue time and body parsing. A bridge can ignore an abort until
// its body settles. In that case release the UI but keep the shared slot
// occupied until the physical read finishes.
async function readSearchPhase<T>(
  ids: readonly string[],
  lifetime: AbortSignal,
  read: (id: string, signal: AbortSignal) => Promise<T[]>,
  fallback: () => string,
) {
  if (!ids.length || lifetime.aborted) return []
  const batch = new AbortController()
  const stop = () => batch.abort()
  lifetime.addEventListener("abort", stop, { once: true })
  const timer = window.setTimeout(() => batch.abort(new DOMException("", "TimeoutError")), 35_000)
  const stopped = new Promise<never>((_, reject) => {
    batch.signal.addEventListener("abort", () => reject(batch.signal.reason), { once: true })
  })
  try {
    return await Promise.all(ids.map(async workspaceId => {
      try {
        const queued = runCodevalancheStudioBackgroundRead(() => read(workspaceId, batch.signal), batch.signal)
        const values = await Promise.race([queued, stopped])
        return { workspaceId, values, outcome: { status: "success", count: values.length } as SidebarSearchPhaseOutcome }
      } catch (error) {
        return { workspaceId, values: [], outcome: failedOutcome(error, fallback()) }
      }
    }))
  } finally {
    window.clearTimeout(timer)
    lifetime.removeEventListener("abort", stop)
  }
}

export function useCodevalancheStudioSidebarSearch(workspaceIds: readonly string[], selectedWorkspaceId: string, searchOpen: boolean, searchQuery: string) {
  const [retryKey, setRetryKey] = useState(0)
  const scopeKey = JSON.stringify(workspaceIds)
  const allWorkspaceIds = useMemo(() => JSON.parse(scopeKey) as string[], [scopeKey])
  const query = searchQuery.trim()
  const summaryKey = JSON.stringify([scopeKey, selectedWorkspaceId, searchOpen])
  const bodyKey = JSON.stringify([scopeKey, query, searchOpen])
  const [summaries, setSummaries] = useState<SearchAnswers<CodevalancheWorkspaceConversationSummary>>({ key: "", data: {}, outcomes: {} })
  const [bodies, setBodies] = useState<SearchAnswers<CodevalancheWorkspaceConversationSearchHit>>({ key: "", data: {}, outcomes: {} })

  useEffect(() => {
    if (!searchOpen) return
    const controller = new AbortController()
    const otherIds = allWorkspaceIds.filter(id => id !== selectedWorkspaceId)
    const provided: Outcomes = { [selectedWorkspaceId]: { status: "provided" } }
    setSummaries(current => ({ key: summaryKey, data: current.key === summaryKey ? current.data : {}, outcomes: {
      ...provided, ...Object.fromEntries(otherIds.map(id => [id, { status: "pending" }])),
    } }))
    void (async () => {
      const entries = await readSearchPhase(otherIds, controller.signal,
        (workspaceId, signal) => fetchWorkspaceConversationList({ workspaceId, signal }),
        () => studioT("studio.search.chatLoadFailed"))
      if (controller.signal.aborted) return
      setSummaries(current => ({
        key: summaryKey,
        data: Object.fromEntries(entries.map(entry => [entry.workspaceId, entry.outcome.status === "failed" && current.key === summaryKey ? current.data[entry.workspaceId] ?? [] : entry.values])),
        outcomes: { ...provided, ...Object.fromEntries(entries.map(entry => [entry.workspaceId, entry.outcome])) },
      }))
    })()
    return () => controller.abort()
  }, [allWorkspaceIds, searchOpen, selectedWorkspaceId, summaryKey, retryKey])

  useEffect(() => {
    if (!searchOpen) return
    const controller = new AbortController()
    setBodies(current => ({ key: bodyKey, data: current.key === bodyKey ? current.data : {}, outcomes: Object.fromEntries(allWorkspaceIds.map(id => [
      id, { status: query ? "pending" : "not_requested" },
    ])) }))
    if (!query) return () => controller.abort()
    const timer = window.setTimeout(() => {
      void (async () => {
        const limited = new Set<string>()
        const entries = await readSearchPhase(allWorkspaceIds, controller.signal,
          (workspaceId, signal) => fetchWorkspaceConversationBodySearch(workspaceId, query, { signal, onLimited: () => limited.add(workspaceId) }),
          () => studioT("studio.search.messagesFailed"))
        if (controller.signal.aborted) return
        setBodies(current => ({
          key: bodyKey,
          data: Object.fromEntries(entries.map(entry => [entry.workspaceId, entry.outcome.status === "failed" && current.key === bodyKey ? current.data[entry.workspaceId] ?? [] : entry.values])),
          outcomes: Object.fromEntries(entries.map(entry => [entry.workspaceId, limited.has(entry.workspaceId) && entry.outcome.status === "success" ? { ...entry.outcome, limited: true } : entry.outcome])),
        }))
      })()
    }, CHAT_BODY_SEARCH_DEBOUNCE_MS)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [searchOpen, query, allWorkspaceIds, bodyKey, retryKey])

  const summaryOutcomes = summaries.key === summaryKey ? summaries.outcomes : {}
  const bodyOutcomes = bodies.key === bodyKey ? bodies.outcomes : {}
  const failures = [...Object.values(summaryOutcomes), ...Object.values(bodyOutcomes)].filter(value => value.status === "failed")
  const unauthorizedWorkspaceIds = useMemo(() => allWorkspaceIds.filter(id =>
    [summaryOutcomes[id], bodyOutcomes[id]].some(outcome => outcome?.statusCode === 401 || outcome?.statusCode === 403)), [allWorkspaceIds, summaryOutcomes, bodyOutcomes])
  const withoutUnauthorized = <T,>(data: Record<string, T[]>) => Object.fromEntries(
    Object.entries(data).filter(([id]) => !unauthorizedWorkspaceIds.includes(id)))
  const isSearchLoading = searchOpen && allWorkspaceIds.some(id => !summaryOutcomes[id] || summaryOutcomes[id]?.status === "pending")
  const isBodySearchLoading = searchOpen && Boolean(query) && allWorkspaceIds.some(id => !bodyOutcomes[id] || bodyOutcomes[id]?.status === "pending")
  const isSearchCoverageComplete = allWorkspaceIds.every(id =>
    ["success", "provided"].includes(summaryOutcomes[id]?.status ?? "") &&
    (!query || bodyOutcomes[id]?.status === "success"))
  const isSearchIncomplete = failures.length > 0
  const isSearchLimited = Object.values(bodyOutcomes).some(outcome => outcome.limited)
  const totalBodyFailure = Boolean(query) && allWorkspaceIds.length > 0 &&
    allWorkspaceIds.every(id => bodyOutcomes[id]?.status === "failed")
  const failure = totalBodyFailure ? bodyOutcomes[allWorkspaceIds[0]!]?.failure : failures[0]?.failure
  const searchLoadError = failure ? toCodevalancheFailureNotice(totalBodyFailure ? failure : {
    ...failure, sentence: studioT("studio.search.incomplete"),
  }) : null

  const bodySearchHits = useMemo(
    () => withoutUnauthorized(bodies.key === bodyKey ? bodies.data : {}),
    [bodies, bodyKey, unauthorizedWorkspaceIds],
  )
  const crossWorkspaceConversations = useMemo(
    () => withoutUnauthorized(summaries.key === summaryKey ? summaries.data : {}),
    [summaries, summaryKey, unauthorizedWorkspaceIds],
  )
  return {
    retrySearch: () => setRetryKey(key => key + 1),
    bodySearchHits, crossWorkspaceConversations,
    isBodySearchLoading, isSearchLoading, searchLoadError,
    summaryOutcomes, bodyOutcomes, unauthorizedWorkspaceIds, isSearchCoverageComplete, isSearchIncomplete, isSearchLimited,
  }
}
