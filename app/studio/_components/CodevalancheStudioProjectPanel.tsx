"use client"

import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react"
import dynamic from "next/dynamic"
import { formatCodevalancheStudioNumber, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { Banner } from "@/components/ui/banner"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTabs } from "./CodevalancheStudioPaneChrome"
import { CodevalancheStudioProjectPauseButton, CodevalancheStudioProjectPauseNotice } from "./CodevalancheStudioProjectPause"
import { CodevalancheStudioTeamPanel } from "./CodevalancheStudioTeamPanel"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { studioRunRef } from "./codevalancheStudioRequestAnchor.ts"
import { studioCoordinatorDecisionRef } from "./codevalancheStudioCoordinatorDecisionOpen.ts"
import { getDecisionRequestRef } from "./CodevalancheStudioSidebarDecisions"
import { codevalancheConversationModelLabel } from "./codevalancheStudioSidebarCardData.ts"
import { useCodevalancheStudioTeam } from "./codevalancheStudioTeamContext.tsx"
import type { TeamRow } from "./codevalancheStudioTeamModel.ts"
import { useCodevalancheStudioTeamPlace } from "./codevalancheStudioTeamPlace.ts"
import type { TeamDestination } from "./codevalancheStudioTeamPlacesRecord.ts"

const ProjectContext = dynamic(() => import("./CodevalancheStudioProjectContext").then(module => module.CodevalancheStudioProjectContext), { ssr: false })

/**
 * The project panel (mandate, section 2): Threads, Results and Context in the one right-hand pane, one at a time.
 * Results are the existing results pane (`results`), Context is what Project settings already shows: nothing is copied.
 */
export function CodevalancheStudioProjectPanel(input: { controls: ReactNode; results: ReactNode
  /** The thread that was open here and is not in the project any more, by name. */
  gone?: string | null; onNoticed?(): void
  /** The Coordinator's own conversation is asked for: a panel that covers it steps aside. */
  onShowCoordinator?(): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const surface = useCodevalancheStudioCoordinator(), source = useCodevalancheStudioTeam()
  const workspaceId = surface?.workspaceId ?? ""
  const [place, setPlace] = useCodevalancheStudioTeamPlace(workspaceId)
  const [query, setQuery] = useState({ workspaceId, text: "" })
  const words = query.workspaceId === workspaceId ? query.text : ""
  const filter = useMemo(() => ({ ...place.filter, query: words }), [place.filter, words])
  const modelIds = [...new Set(source?.team?.rows.flatMap(row => row.modelId ? [row.modelId] : []) ?? [])]
  const models = modelIds.map(id => ({ id, label: codevalancheConversationModelLabel(id) })).sort((a, b) => a.label.localeCompare(b.label))
  // A model nobody in the project uses any more, or an agent that left it, would hide every row for a reason the menu cannot show.
  const goneModel = !!source?.team && place.filter.model !== null && !modelIds.includes(place.filter.model)
  const goneAgent = !!source?.team && place.filter.agent !== null && !source.team.rows.some(row => row.assignmentId === place.filter.agent)
  useEffect(() => {
    if (goneModel || goneAgent) setPlace({ filter: { ...place.filter, ...(goneModel ? { model: null } : {}), ...(goneAgent ? { agent: null } : {}) } })
  }, [goneModel, goneAgent, place.filter, setPlace])
  if (!surface || !source) return null
  const open = (event: MouseEvent<HTMLAnchorElement>, row: TeamRow) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button !== 0) return
    event.preventDefault()
    const { decision } = row
    // The Coordinator's own question and an action with an unknown outcome are answered in the Activity list, not in a conversation.
    const listed = decision?.kind === "coordinator_question" ? `coordinator_question:${decision.question.requestId}` : row.key.startsWith("unknown-action:") ? "settle:" : null
    if (listed && surface.openThread(surface.conversationId, studioCoordinatorDecisionRef(listed)) !== false) return
    if (row.conversationId === surface.conversationId) input.onShowCoordinator?.()
    if (!listed) surface.openThread(row.conversationId,
      decision && decision.kind !== "group" ? getDecisionRequestRef(decision) ?? undefined : row.runId ? studioRunRef(row.runId) : undefined)
  }
  const tabs = [{ id: "threads", label: t("studio.coordinator.team.threads"), count: source.team?.counts.decide },
    { id: "results", label: t("studio.coordinator.team.results") }, { id: "context", label: t("studio.coordinator.team.context") }]
  // Beside the filter in Threads; the other destinations have no toolbar, so it stands above them.
  const pauseButton = source.team && !source.team.pause ? <CodevalancheStudioProjectPauseButton workspaceId={workspaceId} onChanged={surface.refresh} /> : null
  const pauseNotice = source.team?.pause ? <CodevalancheStudioProjectPauseNotice workspaceId={workspaceId} pause={source.team.pause} onChanged={surface.refresh} /> : null
  return <div data-testid="project-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden">
    <CodevalancheStudioPaneHeader controls={input.controls}>
      <CodevalancheStudioPaneTabs testId="project-panel-tabs" ariaLabel={t("studio.coordinator.team.panel")} tabs={tabs} activeId={place.destination} formatCount={formatCodevalancheStudioNumber}
        onSelect={id => setPlace({ destination: id as TeamDestination })} />
    </CodevalancheStudioPaneHeader>
    {input.gone ? <Banner tone="info" role="status" data-testid="project-panel-gone" className="mx-3 mt-2" onDismiss={input.onNoticed} dismissLabel={t("studio.core.close")}>{t("studio.coordinator.team.gone", { title: input.gone })}</Banner> : null}
    {place.destination === "threads" ? null : pauseNotice ? <div className="shrink-0 pt-2">{pauseNotice}</div>
      : pauseButton ? <div className="flex shrink-0 justify-end px-3 pt-2">{pauseButton}</div> : null}
    <div role="tabpanel" aria-label={tabs.find(tab => tab.id === place.destination)?.label} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {place.destination === "results" ? input.results
        : place.destination === "context" ? <ProjectContext key={workspaceId} workspaceId={workspaceId} conversationId={surface.conversationId} />
          : <CodevalancheStudioTeamPanel key={workspaceId} team={source.team} filter={filter}
            onFilter={next => { setQuery({ workspaceId, text: next.query }); setPlace({ filter: { ...next, query: "" }, top: 0, row: null }) }}
            top={place.top} row={place.row} onLeave={setPlace} models={models} modelLabel={codevalancheConversationModelLabel}
            hrefOf={row => buildStudioConversationHref(workspaceId, row.conversationId)} onOpen={open}
            failed={source.failed} staleSinceMs={source.staleSinceMs} onRetry={source.retry}
            actions={pauseButton}
            notice={pauseNotice ??
              (source.team?.coordinatorStop ? <p data-testid="coordinator-stop-effect" className="px-4 pb-2 text-platform-caption text-[var(--cv-fg-secondary)]">
                {t("studio.coordinator.why.coordinatorStop", { stopped: formatCodevalancheStudioNumber(source.team.coordinatorStop.stopped), working: formatCodevalancheStudioNumber(source.team.coordinatorStop.working) })}</p> : null)} />}
    </div>
  </div>
}
