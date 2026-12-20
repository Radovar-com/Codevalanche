"use client"
import Link from "next/link"
import type { MouseEvent } from "react"
import { ArrowUpRight, Compass } from "@/components/ui/icons"
import { EventLine } from "@/components/ui/event-line"
import { TimelineSurface } from "./CodevalancheResponseTimelinePrimitives"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheProjectsActionPresentation } from "../../../lib/projects/codevalancheProjectsActionPresentation.ts"
import { useCodevalancheStudioProjectsNavigation } from "./codevalancheStudioProjectsNavigation.tsx"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { CodevalancheStudioProjectsAgentMark } from "./CodevalancheStudioProjectsAgentMark.tsx"
import { coordinatorTaskTone } from "./codevalancheStudioCoordinatorPresentation.ts"
import { describeCodevalancheCoordinatorAgentRow } from "./codevalancheCoordinatorAgentRowModel.ts"

/** Existing Studio thread surface, shared by coordinator transcript and activity. Display never grants an action. */
export function CodevalancheStudioProjectsActionCard(input: {
  action: CodevalancheProjectsActionPresentation; workspaceId: string; timestamp?: string; transcriptAnchorId?: string
}) {
  const { t } = useCodevalancheStudioLocalization(), action = input.action
  const openThread = useCodevalancheStudioProjectsNavigation()
  const coordinator = useCodevalancheStudioCoordinator()
  const task = coordinator?.conversationId === action.coordinatorConversationId
    ? coordinator.overview?.tasks?.find(item => item.conversationId === action.conversationId && item.activeAssignment)
      ?? coordinator.overview?.tasks?.find(item => item.conversationId === action.conversationId) : undefined
  const title = task?.title || action.title
  // Plan in chat 5.4: the agent's row says its counter and its state ("1 of 4 · waiting for your approval").
  const row = task ? describeCodevalancheCoordinatorAgentRow(task) : null
  const rowWords = row ? [row.counter, row.state].filter(Boolean).join(" · ") : ""
  const label = t(`studio.projects.action.${action.action}`)
  const query = new URLSearchParams({ workspaceId: input.workspaceId, conversationId: action.conversationId })
  const link = { href: `/studio?${query}`, "aria-label": `${t("studio.projects.action.openThread")}: ${title}`,
    onClick(event: MouseEvent<HTMLAnchorElement>) {
      if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
        && openThread?.({ workspaceId: input.workspaceId, conversationId: action.conversationId })) event.preventDefault()
    } }
  if (input.transcriptAnchorId) return <EventLine id={input.transcriptAnchorId} data-testid="projects-action-card"
    data-projects-action={action.action} data-chat-row="line" icon={<Compass />} time={input.timestamp}>
    <bdi>{label}</bdi>{" · "}
    <Link {...link} className="rounded-[var(--cv-radius-control)] font-medium text-[var(--cv-fg)] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
      <bdi>{title}</bdi>
    </Link>
    {rowWords ? <span data-testid="projects-action-agent-row" className={task ? coordinatorTaskTone(task.state) : undefined}>{" · "}{rowWords}</span> : null}
  </EventLine>
  return <section data-testid="projects-action-card" data-projects-action={action.action} aria-label={label}>
    <TimelineSurface tone="neutral" stacked>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <p className="text-platform-body-lg font-medium text-[var(--cv-fg)]">{label}</p>
        {input.timestamp ? <time className="text-platform-body-lg text-[var(--cv-fg-muted)]">{input.timestamp}</time> : null}
      </div>
      <Link {...link}
        className="inline-flex min-h-[var(--cv-control-lg)] min-w-11 max-w-full items-center gap-2 break-words text-platform-body-lg text-[var(--cv-fg)] underline decoration-[var(--cv-border-subtle)] underline-offset-4 hover:decoration-current focus-visible:rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
        {task ? <CodevalancheStudioProjectsAgentMark providerId={task.providerId} state={task.state} working={task.nativeWorking} /> : null}
        <bdi className="line-clamp-2 min-w-0 break-words">{title}</bdi><ArrowUpRight aria-hidden className="size-[var(--cv-icon)] shrink-0" />
      </Link>
      {action.modelLabel || task ? <p className="break-words text-platform-body-lg text-[var(--cv-fg-secondary)]">
        {action.modelLabel ? <bdi>{action.modelLabel}</bdi> : null}{action.modelLabel && rowWords ? " · " : null}
        {task && rowWords ? <span data-testid="projects-action-agent-row" className={coordinatorTaskTone(task.state)}>{rowWords}</span> : null}</p> : null}
      {action.effort ? <p className="break-words text-platform-body-lg text-[var(--cv-fg-muted)]">{action.effort.selection === "native_default"
        ? t("studio.projects.action.defaultEffort") : <>{t("studio.projects.action.effort")} <bdi>{action.effort.value}</bdi></>}</p> : null}
      {action.fastMode === true ? <p className="text-platform-body-lg text-[var(--cv-fg-muted)]">{t("studio.projects.action.fastMode")}</p> : null}
    </TimelineSurface>
  </section>
}
