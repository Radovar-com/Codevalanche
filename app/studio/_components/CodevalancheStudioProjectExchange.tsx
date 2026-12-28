"use client"

import { useId, useState } from "react"
import { Compass } from "@/components/ui/icons"
import { FromBox } from "@/components/ui/from-box"
import { EventLine } from "@/components/ui/event-line"
import { ShowMore } from "@/components/ui/show-more"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { ProjectsExchange, ProjectsOverviewView } from "@/lib/projects/codevalancheProjectsView"
import { CHAT_META_CLASS, CHAT_TEXT_CLASS } from "@/lib/ui/conversation-styles"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext"

type ExchangeSources = NonNullable<ProjectsOverviewView["answerSources"]>[number]["sources"]
type ExchangeQuestion = Extract<ProjectsExchange, { kind: "asked" }>

function clock(atMs: number) {
  const at = new Date(atMs)
  if (!Number.isFinite(at.getTime())) return null
  const locale = typeof document === "undefined" ? undefined : document.documentElement.lang || undefined
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(at)
}

function ProjectQuestion({ project, atMs, exchange }: { project: string; atMs: number; exchange: ExchangeQuestion }) {
  const { t } = useCodevalancheStudioLocalization()
  const [expanded, setExpanded] = useState<string | null>(null)
  const open = expanded === exchange.message
  const id = useId(), time = clock(atMs)
  return <div data-chat-row="line" className="min-w-0">
    <EventLine icon={<Compass />} data-testid="project-asked">
      <ShowMore open={open} aria-controls={id} onClick={() => setExpanded(open ? null : exchange.message)}>
        <bdi>{t("studio.coordinator.projectMessage.asked", { project })}</bdi>{time && <> · <time>{time}</time></>}
      </ShowMore>
    </EventLine>
    {open && <div id={id} className={`grid min-w-0 gap-2 whitespace-pre-wrap [overflow-wrap:anywhere] ${CHAT_TEXT_CLASS}`}>
      <div><p className={CHAT_META_CLASS}>{t("studio.coordinator.projectMessage.question")}</p><p dir="auto">{exchange.message}</p></div>
      {exchange.answers.map((answer, index) => <div key={index}>
        <p className={CHAT_META_CLASS}>{t("studio.coordinator.projectMessage.answer")}</p><p dir="auto">{answer}</p>
      </div>)}
    </div>}
  </div>
}

/** Only delivered, structured messages are shown. Never copy a model's wake prompt into the conversation. */
export function ProjectMessageRows({ sources }: { sources: ExchangeSources }) {
  const { t } = useCodevalancheStudioLocalization()
  return <>{sources.map(({ title, atMs, projectMessage: exchange }, index) => {
    if (!title || !exchange || exchange.kind === "sent") return null
    const key = `${atMs}-${title}-${index}`
    if (exchange.kind === "asked") return <ProjectQuestion key={key} project={title} atMs={atMs} exchange={exchange} />
    return <FromBox key={key} data-testid="project-from" icon={<Compass />} lines={3} disclosureBelow
      from={<bdi>{t("studio.coordinator.projectMessage.from", { project: title })}</bdi>} time={clock(atMs)}
      showAllLabel={t("studio.coordinator.fromBox.showAll")} showLessLabel={t("studio.coordinator.fromBox.showLess")}>
      <bdi className="[overflow-wrap:anywhere]">{exchange.message}</bdi>
    </FromBox>
  })}</>
}

export function ProjectMessageWake({ runId, conversationId }: { runId: string; conversationId?: string | null }) {
  const surface = useCodevalancheStudioCoordinator()
  if (!surface || surface.conversationId !== conversationId) return null
  const sources = surface.overview?.answerSources?.find(row => row.runId === runId)?.sources
  return sources?.length ? <ProjectMessageRows sources={sources} /> : null
}

export function ProjectAnswerReceipts({ sources }: { sources: ExchangeSources }) {
  const { t } = useCodevalancheStudioLocalization()
  return <>{sources.map(({ title, projectMessage }, index) => projectMessage?.kind === "sent" && title
    ? <p key={index} data-testid="project-sent" className={CHAT_META_CLASS}><bdi>{t("studio.coordinator.projectMessage.sent", { project: title })}</bdi></p>
    : null)}</>
}
