"use client"
import Link from "next/link"
import type { CodevalancheStudioConversationLabel } from "./codevalancheStudioSidebarOrganizerModel.ts"
import type { ComponentProps, FocusEvent, KeyboardEvent, ReactElement, ReactNode } from "react"
import { GitBranch, MessagesSquare } from "@/components/ui/icons"
import { ProviderIcon } from "./ProviderIcon"
import { CODEVALANCHE_STUDIO_SIDEBAR_REORDER_KEYS } from "./codevalancheStudioSidebarManualOrder.ts"
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts"
import type { CodevalancheWorkspaceConversationTitleSource } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { cn } from "@/lib/utils"
import { formatConversationUpdatedAt, formatConversationUpdatedAtTitle } from "./codevalancheStudioConversationData"
import { displayCodevalancheStudioListedConversationTitle, displayCodevalancheStudioTaskBoardTitle } from "./codevalancheStudioConversationTitleDisplay"
import { CodevalancheStudioSidebarCardBody, sidebarCardDataAttributes, useCodevalancheStudioSidebarCardCooling } from "./CodevalancheStudioSidebarCard"
import { CodevalancheStudioTaskBoardBody } from "./CodevalancheStudioTaskBoardBody"
import { deriveSidebarConversationSignal, sidebarCardNeedsYou, type SidebarCardSignal } from "./codevalancheStudioSidebarCardModel.ts"
import type { CodevalancheStudioProjectCardFacts } from "./CodevalancheStudioProjectSidebarCardParts"

export type ConversationRowPresentation = {
  conversation: { id: string; title: string; titleSource?: CodevalancheWorkspaceConversationTitleSource; updatedAt?: string; sideChat?: boolean; forkedFromConversationId?: string | null; lastReplyRecap?: string; reasoningEffort?: string | null }
  /** A side chat drawn under its conversation, joined to it by a line (owner, 2 Nov 2026). */
  sideChatNested?: boolean
  href: string; tabIndex: number; isActive: boolean
  isNavigating?: boolean; isPinned?: boolean; isUnread?: boolean; isAwaitingApproval?: boolean; isRunning?: boolean; reorderable?: boolean
  forkLineageTitle?: string | null; agentDriverId?: CodevalancheProviderDriverId | null
  /** The agent program the conversation runs in (Antigravity), which draws its own mark. */
  agentId?: string | null
  /** The one state in the top right corner; derived from isRunning/isAwaitingApproval when absent. */
  signal?: SidebarCardSignal | null
  /** The exact model, without the vendor word the icon already shows ("Opus 5.5"). */
  modelLabel?: string | null
  branch?: string | null
  ultra?: boolean
  onPointerDown?: ComponentProps<typeof Link>["onPointerDown"]; onClick: ComponentProps<typeof Link>["onClick"]
  renderLink?: (link: ReactElement) => ReactNode; actions?: ReactNode
  /** Astra 100: the row is the open route (aria-current), its own shortcuts (F2, Delete, Ctrl+Shift+P), a pin failure notice. */
  isRouteActive?: boolean; keyShortcuts?: string; notice?: ReactNode
  onLinkBlur?: (event: FocusEvent<HTMLAnchorElement>) => void; onLinkKeyDown?: (event: KeyboardEvent<HTMLAnchorElement>) => void
  /** The ⋯ menu is open: the hover actions stay on screen. */
  menuOpen?: boolean
  /** One line on Home: the provider's mark where a project has its icon. */
  homeRow?: boolean
  /** On the Tasks page: the card of a column. */
  boardCard?: boolean
  /** Inside a project: the status icon, the place row and the 2-line recap (SPEC-BARA-STANGA). */
  projectCard?: CodevalancheStudioProjectCardFacts | null
  /** f47 labels: the labels the person put on the card. */
  labels?: readonly CodevalancheStudioConversationLabel[]
}

/**
 * A conversation as a sidebar card (Maintainer, 31 Oct 2026): the title and its one
 * state or time on the first row, a recap of the agent's last reply under it
 * (8 Nov 2026), the branch and the exact model on the last. Hovering swaps the
 * state for Pin and ⋯.
 */
export function CodevalancheStudioConversationRowView({ presentation: input, ...rootProps }: { presentation: ConversationRowPresentation } & ComponentProps<"div">) {
  const { conversation: source, isPinned, isUnread, isNavigating, forkLineageTitle, agentDriverId, agentId } = input
  // Never leak the machine-readable envelope in the last-reply line or its tooltip.
  const conversation = source.lastReplyRecap && /^ARCADE_BUILD_[a-f0-9-]{36}(?:\s|$)/.test(source.lastReplyRecap)
    ? { ...source, lastReplyRecap: "Companion Arcade" } : source
  const rowTabIndex = input.boardCard ? -1 : input.tabIndex
  const signal = input.signal !== undefined ? input.signal
    : deriveSidebarConversationSignal({ isRunning: !!input.isRunning, isAwaitingApproval: !!input.isAwaitingApproval, attention: null })
  const working = signal?.kind === "working"
  const cooling = useCodevalancheStudioSidebarCardCooling(working)
  const updatedLabel = conversation.updatedAt ? formatConversationUpdatedAt(conversation.updatedAt) : ""
  const updatedTitle = conversation.updatedAt ? formatConversationUpdatedAtTitle(conversation.updatedAt) : ""
  const boardTitle = input.boardCard ? displayCodevalancheStudioTaskBoardTitle(conversation) : null
  const link = (<Link
              data-needs-you={input.boardCard && sidebarCardNeedsYou(signal) ? "" : undefined}
              data-sidebar-reorder-link=""
              href={input.href}
              // A roving tabindex: the sidebar's whole conversation list holds
              // ONE stop in the tab sequence, and the arrow keys move within it.
              data-codevalanche-sidebar-row={conversation.id}
              tabIndex={rowTabIndex}
              aria-current={input.isRouteActive ? "page" : undefined}
              aria-keyshortcuts={[input.keyShortcuts, input.reorderable ? CODEVALANCHE_STUDIO_SIDEBAR_REORDER_KEYS : ""].filter(Boolean).join(" ") || undefined}
              aria-busy={isNavigating || undefined}
              onBlur={input.onLinkBlur}
              onKeyDown={input.onLinkKeyDown}
              draggable={false}
              // No prefetch: /studio is force-dynamic with no loading boundary, so a
              // prefetch returns nothing renderable; a same-project switch is served
              // from the shell's in-memory copy instead (see onOpenConversation).
              prefetch={false}
              onPointerDown={input.onPointerDown}
              onClick={input.onClick}
              {...sidebarCardDataAttributes({ selected: input.isActive || isNavigating, unread: isUnread, signal, ultra: input.ultra, cooling })}
              data-testid="sidebar-conversation-card"
              className={cn(input.boardCard ? "cv-tb" : "cv-sbc", "group/task-item select-none", !input.boardCard && PLATFORM_FOCUS_RING_INSET_CLASS)}
            >
              {isPinned ? <span className="sr-only">{studioT("studio.core.pinnedConversations")}</span> : null}
              {boardTitle ? <CodevalancheStudioTaskBoardBody title={boardTitle.title}
                recap={boardTitle.fromRecap ? null : conversation.lastReplyRecap} signal={signal} unread={isUnread} branch={input.branch} labels={input.labels}
                time={updatedLabel ? { label: updatedLabel, title: updatedTitle, dateTime: conversation.updatedAt } : null}
                model={{ provider: agentDriverId ?? null, agentId, label: input.modelLabel ?? "", effort: conversation.reasoningEffort }} />
              : <CodevalancheStudioSidebarCardBody
                title={displayCodevalancheStudioListedConversationTitle(conversation)}
                signal={signal}
                unread={isUnread}
                cooling={cooling}
                ultra={input.ultra}
                time={updatedLabel ? { label: updatedLabel, title: updatedTitle, dateTime: conversation.updatedAt } : null}
                branch={input.branch}
                recap={conversation.lastReplyRecap}
                project={input.projectCard}
                labels={input.labels}
                model={input.modelLabel ? { provider: agentDriverId ?? null, agentId, label: input.modelLabel } : null}
                // A fork keeps its lineage mark in front of the title: the rarer, more surprising fact about a row.
                leading={input.homeRow ? <span className="cv-sb-task-icon" data-testid="sidebar-task-icon">
                  {agentDriverId ? <ProviderIcon provider={agentDriverId} agentId={agentId} className="size-[var(--cv-icon)]" /> : <MessagesSquare className="size-[var(--cv-icon)]" aria-hidden="true" />}
                </span> : forkLineageTitle && !input.sideChatNested ? <span className="inline-flex size-[var(--cv-icon)] shrink-0 items-center justify-center text-[var(--cv-fg-muted)]"
                  title={forkLineageTitle} aria-label={forkLineageTitle} data-testid="codevalanche-conversation-fork-lineage">
                  <GitBranch className="size-[var(--cv-icon)]" />
                </span> : null}
              />}
            </Link>)
  return <div className="cv-sbc-wrap group/conversation select-none" data-menu-open={input.menuOpen || undefined} data-home-row={input.homeRow ? "" : undefined} data-board-card={input.boardCard ? "" : undefined} data-side-chat-nested={input.sideChatNested ? "" : undefined} {...rootProps}>
    {input.notice}
    {input.renderLink ? input.renderLink(link) : link}
    {input.actions}
  </div>
}
