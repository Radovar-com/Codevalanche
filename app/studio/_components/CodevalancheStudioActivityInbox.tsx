"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { Component, createRef, useEffect, useState, type ReactNode, type RefObject } from "react"
import { useRouter } from "next/navigation"
import { StatusPending, ChevronRight, ErrorNotice } from "@/components/ui/icons"
import type { CodevalancheActivityInboxItem, CodevalancheActivityInboxReport } from "@/lib/codevalanche/workspace/workspaceActivityInbox.ts"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { mutateConversation } from "./codevalancheStudioConversationData"
import { useCodevalancheStudioUiStateOverride } from "./containers/codevalancheStudioUiStateOverride"
import { CodevalancheStudioActivityRow } from "./CodevalancheStudioActivityRow"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const ACTIVITY_INBOX_REFRESH_MS = 5_000

/** Activity surfaces unresolved questions and unread failures in other conversations. */
export function CodevalancheStudioActivityInbox(input: {
  open: boolean
  currentWorkspaceId: string
  currentConversationId: string
  emptyListFocusRef?: RefObject<HTMLButtonElement | null>
  onClose: () => void
}) {
  const router = useRouter()
  const [report, setReport] = useState<CodevalancheActivityInboxReport | null>(null)
  const [reportContext, setReportContext] = useState<string | null>(null)
  const context = `${input.currentWorkspaceId}:${input.currentConversationId}`
  const inboxOverride = useCodevalancheStudioUiStateOverride()?.activityInbox ?? null

  useEffect(() => {
    if (!input.open) return
    if (inboxOverride) {
      setReport(inboxOverride.state === "ready" ? inboxOverride.report ?? null : null)
      setReportContext(context)
      return
    }
    let cancelled = false
    let controller: AbortController | null = null
    const load = async () => {
      controller?.abort()
      controller = new AbortController()
      const search = new URLSearchParams({
        currentWorkspaceId: input.currentWorkspaceId,
        currentConversationId: input.currentConversationId,
        workspaceId: input.currentWorkspaceId,
        scope: "other-conversations",
        limit: "40",
      })
      try {
        const response = await requestCodevalancheRoute(`${codevalancheRoutePath("/api/codevalanche/activity-inbox")}?${search.toString()}`, {
          cache: "no-store", signal: controller.signal,
        })
        const payload = await response.json().catch(() => null) as
          | ({ ok?: boolean } & Partial<CodevalancheActivityInboxReport>)
          | null
        if (cancelled || !response.ok || payload?.ok !== true || !Array.isArray(payload.items)) return
        setReport({
          items: payload.items,
          unreadCount: typeof payload.unreadCount === "number" ? payload.unreadCount : 0,
          generatedAt: typeof payload.generatedAt === "string" ? payload.generatedAt : new Date().toISOString(),
          truncated: payload.truncated === true,
        })
        setReportContext(context)
      } catch {
        // An attention-only list has no failure placeholder; keep its last report.
        return
      }
    }
    const cancelPoll = startVisibleCompletionScheduledBrowserPoll(load, ACTIVITY_INBOX_REFRESH_MS)
    return () => { cancelled = true; controller?.abort(); cancelPoll() }
  }, [input.currentConversationId, input.currentWorkspaceId, input.open, context, inboxOverride])

  const openTask = async (item: CodevalancheActivityInboxItem) => {
    if (item.unread) {
      setReport((current) => current ? markConversationRead(current, item) : current)
      try {
        await mutateConversation({ workspaceId: item.workspaceId, conversationId: item.conversationId, body: { read: true } })
      } catch {
        // Read marking is best effort; opening the waiting conversation still works.
      }
    }
    router.push(item.href)
    input.onClose()
  }

  if (!input.open || reportContext !== context) return null
  const items = selectInboxRows(report?.items ?? [], input.currentWorkspaceId, input.currentConversationId)
  return <CodevalancheStudioActivityInboxRows key={context}
    items={items} onOpen={openTask} emptyListFocusRef={input.emptyListFocusRef} />
}

export function CodevalancheStudioActivityInboxRows(input: {
  items: readonly CodevalancheActivityInboxItem[]
  onOpen: (item: CodevalancheActivityInboxItem) => void
  emptyListFocusRef?: RefObject<HTMLButtonElement | null>
}) {
  const { items } = input
  return (
    <InboxRows conversations={new Set(items.map(item => item.conversationId))} emptyListFocusRef={input.emptyListFocusRef}>
      {items.map((item) => {
        const reason = studioT(item.waitingFor === "input" ? "studio.core.runningQuestionPending" : "studio.steps.status.failed")
        return <CodevalancheStudioActivityRow
          key={item.conversationId} data-inbox-conversation={item.conversationId} onClick={() => input.onOpen(item)}
          aria-label={`${item.conversationTitle} — ${reason}`}
          title={item.conversationTitle} icon={item.waitingFor === "input" ? <StatusPending /> : <ErrorNotice />} label={item.conversationTitle} wrapLabel
          value={<>
            <span className={item.waitingFor === "input"
              ? "inline-flex max-w-[9rem] items-center gap-1 truncate rounded-full bg-[color-mix(in_srgb,var(--cv-warning)_14%,transparent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--cv-warning)]"
              : "inline-flex max-w-[9rem] items-center gap-1 truncate rounded-full bg-[color-mix(in_srgb,var(--cv-danger)_14%,transparent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--cv-danger)]"} title={reason}>{reason}</span>
            <ChevronRight aria-hidden className="size-[var(--cv-icon)] shrink-0 rtl:rotate-180 opacity-0 group-hover/activity:opacity-100 group-focus-within/activity:opacity-100" />
          </>}
        />
      })}
    </InboxRows>
  )
}

function selectInboxRows(items: CodevalancheActivityInboxItem[], workspaceId: string, conversationId: string) {
  const actionable = items.filter(item =>
    (item.waitingFor === "input" || (item.status === "error" && item.unread === true)) &&
    item.workspaceId === workspaceId && item.conversationId && item.conversationId !== conversationId &&
    item.href === `/studio?${new URLSearchParams({ workspaceId, conversationId: item.conversationId })}`,
  ).sort((left, right) =>
    Number(right.waitingFor === "input") - Number(left.waitingFor === "input") ||
    Number(Boolean(right.unread)) - Number(Boolean(left.unread)) ||
    compareInboxText(right.occurredAt ?? "", left.occurredAt ?? "") ||
    compareInboxText(left.conversationId, right.conversationId),
  )
  const conversations = new Map<string, CodevalancheActivityInboxItem>()
  for (const row of actionable) {
    if (!conversations.has(row.conversationId)) conversations.set(row.conversationId, row)
  }
  return [...conversations.values()]
}

function compareInboxText(left: string, right: string) {
  if (left === right) return 0
  return left < right ? -1 : 1
}

type InboxSnapshot = {
  focusId: string | undefined
  focusPanel?: true
  anchor?: { conversationId: string; viewport: HTMLElement; offset: number }
}

function findScrollViewport(list: HTMLElement) {
  for (let parent = list.parentElement; parent; parent = parent.parentElement) {
    if (["auto", "scroll"].includes(getComputedStyle(parent).overflowY)) return parent
  }
  return null
}

// Read the old layout immediately before React moves rows, even when a poll
// resolves during another render. Pixel positions alone cannot identify a row.
class InboxRows extends Component<{
  conversations: Set<string>
  emptyListFocusRef?: RefObject<HTMLButtonElement | null>
  children: ReactNode
}> {
  private list = createRef<HTMLElement>()

  override getSnapshotBeforeUpdate(): InboxSnapshot | null {
    const list = this.list.current
    if (!list) return null
    const rows = [...list.querySelectorAll<HTMLButtonElement>("button[data-inbox-conversation]")]
    const focused = rows.find(row => row === document.activeElement)
    if (!this.props.conversations.size) return focused ? { focusId: undefined, focusPanel: true } : null
    const stays = (row: HTMLButtonElement) => this.props.conversations.has(row.dataset.inboxConversation ?? "")
    const replacementFor = (row: HTMLButtonElement) => {
      if (stays(row)) return row.dataset.inboxConversation
      const index = rows.indexOf(row)
      const neighbor = rows.slice(index + 1).find(stays) ?? rows.slice(0, index).findLast(stays)
      const next = [...this.props.conversations]
      return neighbor?.dataset.inboxConversation ?? next[Math.min(index, next.length - 1)]
    }
    const focusId = focused && replacementFor(focused)
    const viewport = findScrollViewport(list)
    if (!viewport || (!focused && viewport.scrollTop === 0)) return { focusId }
    const box = viewport.getBoundingClientRect()
    const visible = rows.filter(row => {
      const rect = row.getBoundingClientRect()
      return rect.bottom > box.top && rect.top < box.bottom
    })
    const row = focused && visible.includes(focused) ? focused : (visible.find(stays) ?? visible[0])
    const conversationId = row && replacementFor(row)
    return row && conversationId
      ? { focusId, anchor: { conversationId, viewport, offset: row.getBoundingClientRect().top - box.top } }
      : { focusId }
  }

  override componentDidUpdate(_props: typeof this.props, _state: unknown, snapshot: InboxSnapshot | null) {
    if (!snapshot) return
    const list = this.list.current
    if (!list) {
      if (snapshot.focusPanel && document.activeElement === document.body) {
        this.props.emptyListFocusRef?.current?.focus({ preventScroll: true })
      }
      return
    }
    const { focusId, anchor } = snapshot
    const rows = [...list.querySelectorAll<HTMLButtonElement>("button[data-inbox-conversation]")]
    if (focusId && document.activeElement === document.body) {
      rows.find(row => row.dataset.inboxConversation === focusId)?.focus({ preventScroll: true })
    }
    const anchored = anchor && rows.find(row => row.dataset.inboxConversation === anchor.conversationId)
    if (anchor && anchored) {
      const actualOffset = anchored.getBoundingClientRect().top - anchor.viewport.getBoundingClientRect().top
      anchor.viewport.scrollTop += actualOffset - anchor.offset
    }
  }

  override render() {
    return this.props.conversations.size
      ? <section ref={this.list} className="mt-2 border-t border-[var(--cv-border-subtle)]/75 pt-2" aria-live="polite">
          <p className="px-2 pt-0.5 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.045em] text-[var(--cv-fg-muted)]">{studioT("studio.activity.otherTasks")}</p>
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)]">{this.props.children}</div>
        </section>
      : null
  }
}

function markConversationRead(report: CodevalancheActivityInboxReport, selected: CodevalancheActivityInboxItem): CodevalancheActivityInboxReport {
  const items = report.items.map((item) => item.workspaceId === selected.workspaceId && item.conversationId === selected.conversationId ? { ...item, unread: false } : item)
  return { ...report, items, unreadCount: items.filter((item) => item.unread).length }
}
