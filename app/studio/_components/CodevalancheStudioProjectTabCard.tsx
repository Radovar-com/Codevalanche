"use client"

import { useEffect, useMemo, useState } from "react"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheRunningWorkItem } from "@/lib/agent/codevalancheAgentRunningWork.ts"
import { fetchWorkspaceConversationList } from "./codevalancheStudioConversationData"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { buildCodevalancheStudioProjectTabCard, formatCodevalancheStudioDuration, formatCodevalancheStudioTimeAgo } from "./codevalancheStudioProjectTabCardModel.ts"
import { Banner } from "@/components/ui/banner"

/** Over a project tab, after a short rest of the pointer: what is in there and what happens now. */
export function CodevalancheStudioProjectTabCard(input: {
  workspaceId: string
  name: string
  left: number
  top: number
  problem: string
  running: readonly CodevalancheRunningWorkItem[]
  unread: readonly { workspaceId: string; conversationId: string; title: string; updatedAt: string }[]
  openConversationId: string | null
}) {
  const { t: studioT, translator } = useCodevalancheStudioLocalization()
  const [conversations, setConversations] = useState<readonly CodevalancheWorkspaceConversationSummary[]>([])
  useEffect(() => {
    const controller = new AbortController()
    void fetchWorkspaceConversationList({ workspaceId: input.workspaceId, signal: controller.signal }).then(setConversations).catch(() => {})
    return () => controller.abort()
  }, [input.workspaceId])
  const { running, unread, workspaceId, openConversationId } = input
  const card = useMemo(() => buildCodevalancheStudioProjectTabCard({ workspaceId, running, unread, conversations, openConversationId }),
    [conversations, openConversationId, running, unread, workspaceId])
  const locale = translator.formattingLocale
  const lastActivity = formatCodevalancheStudioTimeAgo(card.lastActivityAt, Date.now(), locale)
  const hasDetails = Boolean(input.problem || card.waiting.length || card.working.length || card.openTitle || lastActivity)
  return (
    <div
      className="pointer-events-none fixed z-[var(--cv-layer-tooltip)] w-max max-w-[min(calc(var(--cv-u)*216),calc(100vw-32px))] space-y-1 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-[var(--cv-space-2)] text-start text-platform-caption leading-[calc(var(--cv-u)*16)] text-[var(--cv-fg)] shadow-md"
      data-testid="project-tab-card"
      data-codevalanche-floating-layer="card"
      role="tooltip"
      style={{ insetInlineStart: input.left, top: input.top }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <CodevalancheStudioProjectIcon workspaceId={input.workspaceId} size={14} fallbackName={input.name} />
        <span className="min-w-0 flex-1 truncate font-semibold">{input.name}</span>
      </div>
      {hasDetails ? (
        <div className="space-y-0.5 border-t border-[var(--cv-border-subtle)] pt-1 text-[var(--cv-fg-secondary)]">
          {input.problem ? <Banner tone="danger">{input.problem}</Banner> : null}
          {card.waiting.length ? (
            <div className="min-w-0">
              <span className="text-[var(--cv-fg-muted)]">{studioT("studio.projectTabs.cardWaiting")}: </span>
              <span className="truncate">{card.waiting[0]}</span>
            </div>
          ) : null}
          {card.working.length ? (
            <div className="min-w-0 truncate">
              <span className="text-[var(--cv-fg-muted)]">{studioT("studio.projectTabs.cardWorking")}: </span>
              <span>{card.working[0]!.title}{card.working[0]!.elapsedMs === null ? null
                : <> · {studioT("studio.projectTabs.cardFor", { time: formatCodevalancheStudioDuration(card.working[0]!.elapsedMs, locale) })}</>}</span>
            </div>
          ) : null}
          {card.openTitle ? (
            <div className="min-w-0 truncate">
              <span className="text-[var(--cv-fg-muted)]">{studioT("studio.projectTabs.cardOpen")}: </span>
              <span>{card.openTitle}</span>
            </div>
          ) : null}
          {lastActivity ? (
            <div className="min-w-0 truncate text-[var(--cv-fg-muted)]">
              {studioT("studio.projectTabs.cardLastActivity")}: {lastActivity}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
