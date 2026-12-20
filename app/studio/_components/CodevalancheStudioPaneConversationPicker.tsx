"use client"

import { ChevronDown } from "@/components/ui/icons"
import { useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { AgentStatusDot, type AgentState } from "@/components/ui/status"
import { cn } from "@/lib/utils"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { omitCodevalancheStudioPickerCoordinator, resolveCodevalancheStudioPickerRows, useCodevalancheStudioTaskOrder, type CodevalancheStudioTaskOrderRow } from "./codevalancheStudioTaskOrder.ts"
import { useCodevalancheRunningWork } from "./useCodevalancheRunningWork"

const runningFields = ["conversationId", "needsAttention", "liveness"] as const

/** The picker's rows (the Coordinator first, then TASKS order) and each one's state, from the running-work feed. */
export function useCodevalancheStudioPanePickerRows(input: {
  workspaceId: string
  coordinatorId: string | null
  conversations: readonly CodevalancheWorkspaceConversationSummary[] | null | undefined
  enabled: boolean
  /**
   * The Coordinator is already open in the other pane (Maintainer, 22 Nov 2026): the list leaves it out.
   * With one pane it stays first, as the way back to it.
   */
  coordinatorShownBeside?: boolean
}) {
  const published = useCodevalancheStudioTaskOrder(input.workspaceId)
  const all = input.coordinatorId ? resolveCodevalancheStudioPickerRows({ published, coordinatorId: input.coordinatorId,
    coordinatorTitle: t("studio.coordinator.title"), conversations: input.conversations ?? [] }) : []
  const rows = omitCodevalancheStudioPickerCoordinator(all, input.coordinatorId, input.coordinatorShownBeside === true)
  const running = useCodevalancheRunningWork({ enabled: input.enabled && !!input.coordinatorId, workspaceId: input.workspaceId, fields: runningFields })
  const stateOf = (conversationId: string): AgentState => {
    const items = running.items.filter(item => item.conversationId === conversationId)
    return items.some(item => item.needsAttention) ? "waiting" : items.some(item => item.liveness === "live") ? "working" : "idle"
  }
  return { rows, stateOf }
}

/**
 * The task pane's title (SPEC-DECISIONS §4, Maintainer 14 Nov 2026): plain text as before; on hover a ⌄
 * beside it and the task card's own "···". The title or the ⌄ open the list under the header: the
 * Coordinator first, then the project's conversations in TASKS order, a check on the one shown.
 * Arrows, Enter and Esc come with the library's menu.
 */
export function CodevalancheStudioPaneConversationPicker(input: {
  title: string
  currentId: string
  rows: readonly CodevalancheStudioTaskOrderRow[]
  stateOf: (conversationId: string) => AgentState
  onChoose: (conversationId: string) => void
  /** The task card's "···" (the same component and options as on the left). */
  menu?: ReactNode
  menuOpen?: boolean
}) {
  const [open, setOpen] = useState(false)
  // The list hangs from the header's bottom edge, wherever the title sits in it.
  const triggerRef = useRef<HTMLButtonElement>(null), [offset, setOffset] = useState(6)
  const onOpenChange = (next: boolean) => {
    const trigger = triggerRef.current, header = trigger?.closest(".cv-studio-panel-header, [data-conversation-header]")
    if (next && trigger && header) setOffset(Math.max(0, Math.round(header.getBoundingClientRect().bottom - trigger.getBoundingClientRect().bottom)))
    setOpen(next)
  }
  return <div className="cv-pane-picker group/pane-picker flex min-w-0 items-center gap-1" data-testid="pane-conversation-picker"
    data-open={open || input.menuOpen || undefined}>
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button ref={triggerRef} variant="unstyled" size="unstyled" type="button" data-testid="pane-conversation-picker-trigger"
          aria-label={`${input.title}, ${t("studio.decisions.switchConversation")}`} title={input.title}
          className="flex h-[var(--cv-control-sm)] min-w-0 items-center gap-1 rounded-[var(--ui-radius-sm)] px-2 text-platform-label text-[var(--cv-fg)]">
          <span className="min-w-0 truncate">{input.title}</span>
          <span aria-hidden data-testid="pane-conversation-picker-chevron" className="cv-pane-picker-reveal flex shrink-0 text-[var(--cv-fg-muted)]"><ChevronDown className="size-[var(--cv-icon)]" /></span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={offset} presentation="compact" data-testid="pane-conversation-picker-list"
        className="cv-pane-picker-list max-h-[min(420px,70vh)] min-w-[260px] max-w-[360px] overflow-y-auto" style={{ borderStartStartRadius: 0, borderStartEndRadius: 0 }}>
        {input.rows.map(row => <DropdownMenuCheckboxItem key={row.id} checked={row.id === input.currentId} data-testid="pane-conversation-picker-row"
          data-conversation-id={row.id} onSelect={() => { if (row.id !== input.currentId) input.onChoose(row.id) }}>
          <AgentStatusDot state={input.stateOf(row.id)} decorative />
          <span className="min-w-0 truncate">{row.title}</span>
        </DropdownMenuCheckboxItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
    {input.menu ? <span className={cn("cv-pane-picker-reveal flex shrink-0 items-center")} data-testid="pane-conversation-picker-menu">{input.menu}</span> : null}
  </div>
}
