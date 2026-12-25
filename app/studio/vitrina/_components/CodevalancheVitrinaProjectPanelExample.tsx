"use client"

import { useMemo, useState, type ReactNode } from "react"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTabs } from "@/app/studio/_components/CodevalancheStudioPaneChrome"
import { CodevalancheStudioTeamPanel } from "@/app/studio/_components/CodevalancheStudioTeamPanel"
import { buildCodevalancheStudioTeam, CODEVALANCHE_STUDIO_TEAM_NO_FILTER } from "@/app/studio/_components/codevalancheStudioTeamModel"
import { formatCodevalancheStudioNumber, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheVitrinaPaneSample } from "./CodevalancheVitrinaFilePaneExamples"

const AT = "2026-11-01T12:00:00.000Z", MODEL = "sample-model"
type TeamInput = Parameters<typeof buildCodevalancheStudioTeam>[0]
/** File names, so the sample reads the same in every language: one thread for each state the panel tells apart. */
const threads = [
  { id: "README.md", state: "waiting_on_you", ownerStatus: { group: "needs_owner", ownerNeed: "answer" } },
  { id: "mail.ts", state: "error", nativeError: { outcome: "failed" } },
  { id: "orders.csv", state: "working", steps: [true, true, false, false].map(done => ({ title: "", done })) },
  { id: "index.html", state: "queued", queueReason: "waiting_dependency", after: [{ title: "orders.csv" }] },
  { id: "login.ts", state: "reported", ownerStatus: { group: "to_check" } },
  { id: "logo.svg", state: "verified", ownerStatus: { group: "can_close" }, merge: { state: "merged" } },
].map(({ id, ownerStatus = { group: "working" }, ...more }) => ({ assignmentId: id, conversationId: id, title: id, updatedAt: AT, modelId: MODEL, ownerStatus, ...more }))
const SAMPLE = { workspaceId: "vitrina", overview: { tasks: threads, coordinatorConversationId: "coordinator" },
  view: { waiting: [], waitingConversationIds: ["README.md"] },
  running: [{ runId: "sample", workspaceId: "vitrina", conversationId: "orders.csv", liveness: "live", currentStepTitle: "", lastTs: AT }] }

function Threads({ controls }: { controls: ReactNode }) {
  const { t } = useCodevalancheStudioLocalization()
  const [filter, setFilter] = useState(CODEVALANCHE_STUDIO_TEAM_NO_FILTER)
  const title = t("studio.coordinator.title")
  const team = useMemo(() => buildCodevalancheStudioTeam({ ...SAMPLE, coordinatorTitle: title } as unknown as TeamInput), [title])
  const tabs = [{ id: "threads", label: t("studio.coordinator.team.threads"), count: team?.counts.decide }]
  return <>
    <CodevalancheStudioPaneHeader controls={controls}>
      <CodevalancheStudioPaneTabs testId="vitrina-project-panel-tabs" ariaLabel={t("studio.coordinator.team.panel")} tabs={tabs} activeId="threads"
        formatCount={formatCodevalancheStudioNumber} onSelect={() => {}} />
    </CodevalancheStudioPaneHeader>
    <CodevalancheStudioTeamPanel team={team} filter={filter} onFilter={setFilter} top={0} row={null} onLeave={() => {}} failed={false} staleSinceMs={null} onRetry={() => {}}
      models={[{ id: MODEL, label: MODEL }]} modelLabel={id => id} hrefOf={row => `#${row.conversationId}`} onOpen={event => event.preventDefault()} />
  </>
}

/** The project panel's list of threads, with one thread in each state. */
export function CodevalancheVitrinaProjectPanelExample() {
  const { t } = useCodevalancheStudioLocalization()
  return <CodevalancheVitrinaPaneSample kind="chat" testId="vitrina-project-panel" title={t("studio.coordinator.team.panel")} fixedHeight visibleTitle>
    {controls => <Threads controls={controls} />}
  </CodevalancheVitrinaPaneSample>
}
