"use client"

import { useEffect, useSyncExternalStore } from "react"
import { Banner } from "@/components/ui/banner"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { readCodevalancheStudioClosedRequest, readCodevalancheStudioRequestRun } from "./codevalancheStudioClosedRequest.ts"
import { readCodevalancheStudioMissingRequest, setCodevalancheStudioMissingRequest, subscribeCodevalancheStudioMissingRequest } from "./codevalancheStudioMissingRequest.ts"
import { followCodevalancheStudioRequestAnchor, studioRunRef } from "./codevalancheStudioRequestAnchor.ts"
import { useCodevalancheStudioAgentWindowCoordinator } from "./CodevalancheStudioAgentWindowCoordinator.tsx"

const none = () => null
/** One click goes to its place once: coming back to the conversation later leaves it where the person has it. */
const placed = new WeakSet<object>()

/** "The question closed in the meantime", over the conversation that holds its history. */
export function CodevalancheStudioClosedRequestNotice({ conversationId, className }: { conversationId?: string; className?: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const project = useCodevalancheStudioAgentWindowCoordinator()
  const request = useSyncExternalStore(subscribeCodevalancheStudioMissingRequest, readCodevalancheStudioMissingRequest, none)
  const here = project && request?.workspaceId === project.workspaceId && request.conversationId === conversationId ? request : null
  const askedBy = here && project?.overview && readCodevalancheStudioClosedRequest(here, project.overview) ? readCodevalancheStudioRequestRun(here, project.overview) : null
  // P03: the card is gone, but what the agent wrote around it is not: the thread goes there, however old it is.
  useEffect(() => {
    if (here && askedBy && !here.moved && !placed.has(here)) return followCodevalancheStudioRequestAnchor({ workspaceId: here.workspaceId, conversationId: here.conversationId, requestEventRef: studioRunRef(askedBy), quiet: true, onDone: () => { placed.add(here) } })
  }, [here, askedBy])
  if (!project || request?.workspaceId !== project.workspaceId || request.conversationId !== conversationId) return null
  const dismiss = { onDismiss: () => setCodevalancheStudioMissingRequest(null), dismissLabel: t("studio.core.close") }
  // A message is not a request that closed: the thread is open, at its end, and says that the message is not in it.
  // So does an earlier attempt; the latest one that left no message has its place at the end.
  const run = request.ref.startsWith("run:") ? request.ref.slice(4) : null
  if (run !== null && project.overview?.tasks?.some(task => task.lastRunId === run)) return null
  if (run !== null || request.ref.startsWith("message:") || request.ref.startsWith("owner-run:")) return <Banner tone="info" role="status" data-testid="missing-message" className={className} {...dismiss}>
    {t("studio.coordinator.team.messageMissing")}</Banner>
  if (!project.overview) return null
  const closed = readCodevalancheStudioClosedRequest(request, project.overview)
  if (!closed) return null
  const outcome = closed.outcome ? `studio.coordinator.closedRequest.${closed.outcome}` as CodevalancheStudioLocaleKey : null
  return <Banner tone="info" role="status" data-testid="closed-request" data-outcome={closed.outcome ?? undefined} className={className} {...dismiss}>
    {[t("studio.coordinator.closedRequest.title"), outcome ? t(outcome) : null].filter(Boolean).join(" ")}
  </Banner>
}
