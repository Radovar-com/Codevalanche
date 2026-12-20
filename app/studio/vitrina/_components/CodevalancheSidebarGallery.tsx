"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Compass } from "@/components/ui/icons"
import { Switch } from "@/components/ui/switch"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioConversationRowView } from "../../_components/CodevalancheStudioConversationRowView"
import { projectSidebarStatusLabel } from "../../_components/CodevalancheStudioProjectSidebarCardParts"
import {
  CodevalancheStudioSidebarCardBody,
  sidebarCardDataAttributes,
  sidebarCardSignalLabel,
} from "../../_components/CodevalancheStudioSidebarCard"
import {
  deriveSidebarConversationSignal,
  type SidebarCardSignal,
  type SidebarConversationAttention,
} from "../../_components/codevalancheStudioSidebarCardModel"
import type { ProjectSidebarStatus } from "../../_components/codevalancheStudioProjectSidebarGroupsModel"

const TASK_STATUS = {
  idle: true, working: true, waiting: true, queued: true,
  done: true, verified: true, stopped: true, error: true,
} satisfies Record<ProjectSidebarStatus, true>

const statusExamples: readonly { status: ProjectSidebarStatus; attention?: SidebarConversationAttention }[] = [
  ...(Object.keys(TASK_STATUS) as ProjectSidebarStatus[]).map(status => ({ status })),
  { status: "waiting", attention: "question" },
  { status: "waiting", attention: "approval" },
]

const coordinatorSignals = {
  working: { kind: "working" },
  progress: { kind: "progress", verified: 2, total: 5 },
  asks: { kind: "asks" },
  permission: { kind: "permission" },
  waiting: { kind: "waiting", count: 2 },
  stopped: { kind: "stopped" },
  limit: { kind: "limit" },
  noAi: { kind: "noAi" },
  verified: { kind: "verified", verified: 5, total: 5 },
  partial: { kind: "partial" },
} as const satisfies { [K in SidebarCardSignal["kind"]]: Extract<SidebarCardSignal, { kind: K }> }

const coordinatorExamples: readonly (SidebarCardSignal | null)[] = [
  null, ...Object.values(coordinatorSignals), { kind: "progress", verified: 2, total: 5, finished: true },
]
const ANCHOR = "#sidebar-states"

export function CodevalancheSidebarGallery() {
  const { t } = useCodevalancheStudioLocalization()
  const [selected, setSelected] = useState<string | null>(null)
  const [unread, setUnread] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [multiSelect, setMultiSelect] = useState(false)
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())

  function toggleChecked(id: string) {
    setChecked(current => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  return (
    <section id="sidebar-states" aria-labelledby="vitrina-sidebar-title" className="grid min-w-0 scroll-mt-[var(--cv-space-8)] gap-4">
      <h2 id="vitrina-sidebar-title" className="text-platform-title font-semibold">{t("studio.core.tasks")}</h2>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-platform-caption">
        <label className="flex items-center gap-2">
          <Switch checked={unread} onCheckedChange={setUnread} data-testid="vitrina-sidebar-unread" />
          {t("studio.core.unreadConversation")}
        </label>
        <label className="flex items-center gap-2">
          <Switch checked={pinned} onCheckedChange={setPinned} />
          {t("studio.core.pinnedConversations")}
        </label>
        <label className="flex items-center gap-2">
          <Switch checked={multiSelect} onCheckedChange={setMultiSelect} data-testid="vitrina-sidebar-multiselect" />
          {t("studio.projectSettings.window.barSelectHint")}
        </label>
      </div>
      <div className="grid min-w-0 items-start gap-4 md:grid-cols-2">
        <Card className="cv-studio-sidebar">
          <div className="cv-sb grid gap-2">
            <h3 className="text-platform-label font-semibold">{t(pinned ? "studio.core.pinnedConversations" : "studio.core.tasks")}</h3>
            {statusExamples.map(({ status, attention }) => {
              const id = attention ?? status
              const isActive = selected === id
              const signal = deriveSidebarConversationSignal({
                isRunning: status === "working",
                isAwaitingApproval: false,
                attention: attention ?? null,
              })
              return <CodevalancheStudioConversationRowView key={id} presentation={{
                conversation: { id, title: attention && signal ? sidebarCardSignalLabel(signal) : projectSidebarStatusLabel(status) },
                href: ANCHOR,
                tabIndex: 0,
                isActive,
                isRouteActive: isActive,
                isUnread: unread,
                isPinned: pinned,
                signal,
                projectCard: {
                  status,
                  place: { kind: "branch", full: "main" },
                  select: { active: multiSelect, checked: checked.has(id), toggle: () => toggleChecked(id) },
                },
                onClick: event => { event.preventDefault(); setSelected(id) },
              }} />
            })}
          </div>
        </Card>
        <Card className="cv-studio-sidebar">
          <div className="cv-sb grid gap-2">
            <h3 className="text-platform-label font-semibold">{t("studio.coordinator.title")}</h3>
            {coordinatorExamples.map(signal => {
              const id = signal?.kind === "progress" && signal.finished ? "finished" : signal?.kind ?? "coordinator-idle"
              return <div key={id} className="cv-sbc-wrap cv-sbc-wrap--coordinator">
                <Button
                  variant="native"
                  size="unstyled"
                  className="cv-sbc w-full"
                  data-card-role="coordinator"
                  aria-pressed={selected === `coordinator-${id}`}
                  onClick={() => setSelected(`coordinator-${id}`)}
                  {...sidebarCardDataAttributes({ selected: selected === `coordinator-${id}`, signal })}
                >
                  <CodevalancheStudioSidebarCardBody
                    title={t("studio.coordinator.title")}
                    signal={signal}
                    leading={<Compass aria-hidden className="cv-sbc-coordinator-icon" />}
                    twoLineRecap
                  />
                </Button>
              </div>
            })}
          </div>
        </Card>
      </div>
    </section>
  )
}
