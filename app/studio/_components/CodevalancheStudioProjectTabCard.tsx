"use client"

import { useEffect, useMemo, useState, type Ref } from "react"
import { StudioActionError } from "./StudioActionError"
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
  cardRef?: Ref<HTMLDivElement>
  onClose?: () => void
}) {
  const { t: studioT, translator } = useCodevalancheStudioLocalization()
  const [result, setResult] = useState<{ workspaceId: string; conversations: readonly CodevalancheWorkspaceConversationSummary[] | null }>()
  const [attempt, setAttempt] = useState(0)
  const conversations = result?.workspaceId === input.workspaceId ? result.conversations : undefined
  const failed = conversations === null
  useEffect(() => {
    const controller = new AbortController()
    const { workspaceId } = input
    const finish = (conversations: readonly CodevalancheWorkspaceConversationSummary[] | null) => {
      if (!controller.signal.aborted) setResult({ workspaceId, conversations })
    }
    void fetchWorkspaceConversationList({ workspaceId, signal: controller.signal }).then(finish, () => finish(null))
    return () => controller.abort()
  }, [input.workspaceId, attempt])
  const { running, unread, workspaceId, openConversationId } = input
  const card = useMemo(() => buildCodevalancheStudioProjectTabCard({ workspaceId, running, unread, conversations: conversations ?? [], openConversationId }),
    [conversations, openConversationId, running, unread, workspaceId])
  const locale = translator.formattingLocale
  const lastActivity = formatCodevalancheStudioTimeAgo(card.lastActivityAt, Date.now(), locale)
  const hasDetails = Boolean(failed || input.problem || card.waiting.length || card.working.length || card.openTitle || lastActivity)
  return (
    <div
      ref={input.cardRef}
      className="fixed z-[var(--cv-layer-tooltip)] w-max max-w-[min(calc(var(--cv-u)*216),calc(100vw-32px))] space-y-1 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-[var(--cv-space-2)] text-start text-platform-caption leading-[calc(var(--cv-u)*16)] text-[var(--cv-fg)] shadow-md"
      data-testid="project-tab-card"
      data-codevalanche-floating-layer="card"
      role={failed ? "group" : "tooltip"}
      onPointerLeave={failed ? undefined : input.onClose}
      aria-label={failed ? input.name : undefined}
      style={{ insetInlineStart: input.left, top: input.top }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <CodevalancheStudioProjectIcon workspaceId={input.workspaceId} size={14} fallbackName={input.name} />
        <span className="min-w-0 flex-1 truncate font-semibold">{input.name}</span>
      </div>
      {hasDetails ? (
        <div className="space-y-0.5 border-t border-[var(--cv-border-subtle)] pt-1 text-[var(--cv-fg-secondary)]">
          {failed ? <StudioActionError message={studioT("studio.conversations.loadFailed")}
            onRetry={() => setAttempt(current => current + 1)}
            onDismiss={() => {
              setResult({ workspaceId, conversations: [] })
              input.onClose?.()
            }} /> : null}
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
