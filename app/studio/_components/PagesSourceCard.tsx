"use client"

import { cloneElement, useEffect, useRef, useState, type ReactElement, type ComponentProps, type Dispatch, type SetStateAction } from "react"
import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import type { CardButton } from "@/components/ui/card"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { isRecord } from "../../../lib/isRecord.ts"
import { studioConversationsPath } from "./codevalancheStudioConversationData.ts"
import { displayCodevalancheStudioConversationTitle } from "./codevalancheStudioConversationTitleDisplay"
import { artifactAgentLabel } from "./codevalancheStudioArtifactTargets"
import type { CodevalancheStudioPageOrBoard } from "./codevalancheStudioPagesBoardModel"

type SourceConversation = { id: string; title: string; archived?: boolean }
export type PagesOrigin = {
  conversationsForWorkspace?: (workspaceId: string) => readonly SourceConversation[] | null
  onOpenConversation?: (workspaceId: string, conversationId: string) => void
}

const read = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

// A sidebar can still be on its first page, or omit archived conversations.
// Only a successful complete list can establish that a conversation is gone.
export async function findConversation(workspaceId: string, id: string, signal: AbortSignal): Promise<SourceConversation | "deleted" | null> {
  const response = await read(studioConversationsPath(workspaceId) + "?archived=include", { method:"GET", cache:"no-store", signal })
  if (!response.ok) return null
  const body: unknown = await response.json()
  if (!isRecord(body) || body.ok !== true || !Array.isArray(body.conversations)) return null
  const listed: unknown[] = body.conversations
  const rows = listed.filter(isRecord).filter(row => row.workspaceId === workspaceId && typeof row.id === "string" && row.id)
  const chat = rows.find(row => row.id === id)
  if (!chat) return id === "default" || body.nextCursor || rows.length < listed.length ? null : "deleted"
  return typeof chat.title === "string" && typeof chat.archived === "boolean" ? { id, title: chat.title, archived: chat.archived } : null
}

function Source({item, conversationsForWorkspace, onOpenConversation, focusCard, close}: PagesOrigin & {
  item: CodevalancheStudioPageOrBoard
  focusCard: () => void
  close: () => void
}) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const { conversationId, workspaceId, createdAt } = item
  const known = conversationId && conversationsForWorkspace?.(workspaceId)?.find(row => row.id === conversationId)
  const [verified, setVerified] = useState<SourceConversation | "deleted" | null>(null)
  useEffect(() => {
    if (!conversationId || known || !conversationsForWorkspace) return
    const controller = new AbortController()
    void findConversation(workspaceId, conversationId, controller.signal).then(result => {
      if (!controller.signal.aborted) setVerified(result)
    }, () => { if (!controller.signal.aborted) setVerified(null) })
    return () => controller.abort()
  }, [conversationId, workspaceId, known, conversationsForWorkspace])
  const conversation = known || verified
  const agent = artifactAgentLabel(("file" in item ? item.file.agent : item.kind === "page" ? item.page.createdBy?.agent
    : item.kind === "board" ? item.board.createdBy?.agent : null)?.trim())
  const created = createdAt && Number.isFinite(Date.parse(createdAt)) ? new Intl.DateTimeFormat(translator.formattingLocale,
    {dateStyle:"medium", timeStyle:"short"}).format(new Date(createdAt)) : null
  return <div className="space-y-1 text-platform-caption text-[var(--cv-fg-muted)] [overflow-wrap:anywhere]"
    onKeyDown={event => {
      if (event.key === "Escape" || (event.key === "Tab" && event.shiftKey)) {
        event.preventDefault()
        focusCard()
        close()
      } else if (event.key === "Tab") {
        // Resume the grid's normal tab order from the card, not from the portal.
        focusCard()
        close()
      }
    }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close() }}>
    <p className="font-semibold text-[var(--cv-fg)]"><bdi>{item.title}</bdi></p>
    {conversation === "deleted" ? <p>{t("studio.boards.deletedChat")}</p>
      : conversation?.title ? <p><bdi>{t("studio.boards.fromChat",{conversation:displayCodevalancheStudioConversationTitle(conversation.title)})}</bdi></p> : null}
    <p><bdi>{[item.projectName && t("studio.boards.fromProject",{project:item.projectName}), agent && t("studio.boards.byAgent",{agent})].filter(Boolean).join(" · ")}</bdi></p>
    {created ? <time className="block" dateTime={createdAt ?? undefined}>{created}</time> : null}
    {conversation && conversation !== "deleted" && onOpenConversation ?
      <Button variant="outline" type="button" size="sm" className="mt-2" onClick={() => {
        close()
        onOpenConversation(workspaceId, conversation.id)
      }}>{t("studio.transfer.open")}</Button> : null}
  </div>
}

export function PagesSourceCard({item, children, shown, show, ...origin}: PagesOrigin & {
  item: CodevalancheStudioPageOrBoard
  children: ReactElement<ComponentProps<typeof CardButton>>
  shown: string | null
  show: Dispatch<SetStateAction<string | null>>
}) {
  const trigger = useRef<HTMLButtonElement | null>(null)
  function change(open: boolean) {
    const card = trigger.current
    if (!open && card && document.getElementById(card.getAttribute("aria-controls") || "")?.contains(document.activeElement)) {
      card.focus({preventScroll:true})
    }
    show(current => open ? item.key : current === item.key ? null : current)
  }
  if (children.props.disabled) return children
  return <AnchoredPopover side="bottom" testId="page-source" label={item.title}
    open={shown === item.key} onOpenChange={change}
    className="max-w-[var(--cv-size-pages-source-max-w)] p-3"
    content={({close}) => <Source {...origin} key={item.conversationId} item={item} focusCard={() => trigger.current?.focus({preventScroll:true})} close={close} />}>
    {cloneElement(children, {
      title: shown === item.key ? undefined : children.props.title,
      onPointerEnter: event => { trigger.current = event.currentTarget },
      onFocus: event => {
        trigger.current = event.currentTarget
        show(item.key)
      },
      onBlur: event => {
        const panel = document.getElementById(event.currentTarget.getAttribute("aria-controls") || "")
        if (!panel?.contains(event.relatedTarget)) show(null)
      },
      onClick: event => {
        event.preventDefault()
        show(null)
        children.props.onClick?.(event)
      },
      onKeyDown: event => {
        const card = event.currentTarget
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          card.click()
        } else if (event.key === "Tab" && !event.shiftKey) {
          const action = document.getElementById(card.getAttribute("aria-controls") || "")?.querySelector("button")
          if (action) { event.preventDefault(); action.focus() }
        }
      },
    })}
  </AnchoredPopover>
}
