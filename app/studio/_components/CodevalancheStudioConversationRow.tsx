"use client"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import { readStudioMixProtection } from "./codevalancheStudioMixProtection.ts"
import { requestCodevalancheStudioSideChatOpen } from "./codevalancheStudioSideChatOpenRequest.ts"
import type { CodevalancheStudioConversationLabel } from "./codevalancheStudioSidebarOrganizerModel.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization";

import { CodevalancheStudioConversationRowView } from "./CodevalancheStudioConversationRowView";
import { useCodevalancheConversationPin } from "./useCodevalancheConversationPin.ts"



import { useRouter } from "next/navigation";
import type { FocusEvent as ReactFocusEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pin, PinOff, Star } from "@/components/ui/icons";

import { Button } from "@/components/ui/button";

import { CodevalancheConversationHoverCard } from "@/app/studio/_components/CodevalancheConversationHoverCard";
import { CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT, readCodevalancheStudioComposerDraftPersistedDetail, readStoredComposerDraftState, type StudioComposerDraftStorageSubject } from "@/app/studio/_components/containers/studioComposerDraftStorage";
import { subscribeToCodevalancheWake } from "@/lib/ui/codevalancheWakeSignal";
import { resolveCodevalancheModelProviderDriverId } from "@/lib/ai/providerIdentity.ts";
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts";
import { CodevalancheConversationOptionsContextMenu, CodevalancheConversationOptionsMenu } from "@/app/studio/_components/CodevalancheConversationOptionsMenu";
import { buildStudioConversationHref, formatConversationUpdatedAt, formatConversationUpdatedAtTitle, mutateConversation } from "@/app/studio/_components/codevalancheStudioConversationData";
import * as ContextMenu from "@/components/ui/context-menu"
import { isWorkspaceConversationUnread, type CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts";
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts";

import type { CodevalancheComposerExecutionContext } from "@/lib/codevalanche/workspace/workspaceExecutionContext.ts";
import { useCodevalancheConversationAgentId, useCodevalancheConversationModelLabel, useCodevalancheStudioSidebarBranch } from "./codevalancheStudioSidebarCardData";
import { deriveSidebarConversationSignal, shortSidebarModelLabel, sidebarCardNeedsYou } from "./codevalancheStudioSidebarCardModel.ts";
import { isSidebarCardClosed, readSidebarCardAttention, readSidebarCardLabels, useCodevalancheStudioSidebarCardEnvironment } from "./codevalancheStudioSidebarCardContext";
import { projectSidebarBranchLabel, projectSidebarPlaceOf, useCodevalancheStudioProjectCardSource } from "./CodevalancheStudioProjectSidebarCardParts";
import { tellCoordinatorOwnerAction, type CodevalancheStudioOwnerAgentAction } from "./codevalancheStudioTellCoordinator.ts";
import { useCodevalancheStudioProjectSidebarCardSelection } from "./CodevalancheStudioProjectSidebarSelection";
import { usePrepareStudioVisibleRead } from "./boot/CodevalancheStudioStaticNavigationProvider.tsx";


/** The row whose keyboard pin is still settling; it keeps focus across the move. */
let pinFocusClaim: string | null = null

export function ConversationRow(input: {
  conversation: CodevalancheWorkspaceConversationSummary
  isActive: boolean
  isRouteActive: boolean
  isRunning: boolean
  isRecentlyCompleted: boolean
  isAwaitingApproval: boolean
  workspaceId: string
  workspace: CodevalancheWorkspaceSummary
  conversations: CodevalancheWorkspaceConversationSummary[]
  /**
   * Lets the row answer "which agent is this conversation on". The live answer
   * lives in the conversation's composer draft, which is the same value the
   * model picker shows and writes.
   */
  composerDraftStorageSubject?: StudioComposerDraftStorageSubject
  /**
   * The row's place in the sidebar's single tab stop. Supplied by the sidebar,
   * which is the only thing that can know which row currently holds it; when
   * absent the row falls back to the selected conversation being the stop, so
   * a row rendered outside the sidebar behaves as it always did.
   */
  rovingTabIndex?: number
  onNavigateConversation?: (conversation: CodevalancheWorkspaceConversationSummary) => void
  /**
   * Asked on click, before the row navigates. Returning true means the caller
   * has opened the conversation itself (the shell's client-side switch, which
   * also writes the URL), so the row must NOT push a server navigation for it.
   */
  onOpenConversation?: (conversation: CodevalancheWorkspaceConversationSummary) => boolean
  /**
   * Report 5: the row can be reordered inside its list. There is no handle: the
   * whole row is the drag source (the caller's pointer wiring around the row
   * starts a drag once the pointer moves a few pixels, and a plain click still
   * opens the conversation), and the leading icon stays put on hover. The
   * keyboard path (Alt+ArrowUp/Down) is handled by the caller around the row
   * and announced on the link.
   */
  remoteReadOnlyPresentation?: boolean
  reorderable?: boolean
  /** A task of no project under the new bar: the pin reads as a favorite. */
  favoriteMode?: boolean
  /** One line on Home, led by the provider's mark. */
  homeRow?: boolean
  /** On the Tasks page: the card of a column. */
  boardCard?: boolean
  /**
   * A side chat listed under the conversation it was copied from (owner, 2 Nov
   * 2026): the row is indented under it, and opening it opens that
   * conversation with the side chat in the pane beside it.
   */
  sideChatSource?: CodevalancheWorkspaceConversationSummary | null
}) {
  const router = useRouter()
  const prepareVisibleRead = usePrepareStudioVisibleRead()
  const keyboardActionsRef = useRef<((action: "rename" | "archive") => void) | null>(null)
  const [optimisticReadAt, setOptimisticReadAt] = useState<string | null | undefined>(undefined)
  const [isNavigating, setIsNavigating] = useState(false)
  const pin = useCodevalancheConversationPin({ workspaceId: input.workspaceId, conversationId: input.conversation.id, pinned: input.conversation.pinned })
  const isPinned = pin.pinned
  // Pinning moves the row to another group of the list, which can mount a new
  // row and drops focus. Take it back in the same commit, so a second
  // Ctrl+Shift+P pressed right away still reaches this row and not the page.
  useLayoutEffect(() => {
    if (input.boardCard || pinFocusClaim !== input.conversation.id) return
    const active = document.activeElement
    if (active && active !== document.body) return
    document.querySelector<HTMLAnchorElement>(`[data-codevalanche-sidebar-row="${CSS.escape(input.conversation.id)}"]`)?.focus()
  })
  // One value for both of the row's controls. The link is the list's stop in
  // the tab sequence; the row's options button used to be a SECOND, always-on
  // stop, which is why twenty conversations cost forty Tab presses and not
  // twenty. Giving the button the row's own value leaves the whole list with
  // two stops - the roved row, then its menu - instead of one per row.
  const rowTabIndex = input.boardCard ? -1 : input.rovingTabIndex ?? (input.isActive ? 0 : -1)
  const readAt = optimisticReadAt !== undefined ? optimisticReadAt : input.conversation.readAt
  const durableUnread = isWorkspaceConversationUnread(input.conversation)
  const isUnread = isWorkspaceConversationUnread(input.conversation, readAt)
  const forkLineageTitle = input.conversation.forkedFromConversationId
    ? input.conversation.forkedFromRunId
      ? studioT("studio.componentCopy.forkRun", { conversation: input.conversation.forkedFromConversationId, run: input.conversation.forkedFromRunId })
      : studioT("studio.componentCopy.fork", { conversation: input.conversation.forkedFromConversationId })
    : null
  const agent = useConversationAgent({
    conversation: input.conversation,
    workspaceId: input.workspaceId,
    ...(input.composerDraftStorageSubject
      ? { composerDraftStorageSubject: input.composerDraftStorageSubject }
      : {}),
  })
  const agentDriverId = agent.driverId
  const environment = useCodevalancheStudioSidebarCardEnvironment()
  const [menuOpen, setMenuOpen] = useState(false)
  // Inside a project the list says what it knows about this card; an agent's own checkout names its branch.
  const projectSource = useCodevalancheStudioProjectCardSource(input.conversation.id)
  const branch = projectSidebarBranchLabel(useCodevalancheStudioSidebarBranch({ workspace: input.remoteReadOnlyPresentation ? null : input.workspace,
    environment: agent.environment ?? (projectSource?.worktreePath ? { kind: "existing-worktree", path: projectSource.worktreePath } : null) }))
  const projectSelect = useCodevalancheStudioProjectSidebarCardSelection(input.conversation.id)
  const tell = (what: CodevalancheStudioOwnerAgentAction, note?: string) => void tellCoordinatorOwnerAction({ workspaceId: input.workspaceId, agent: projectSource?.task, what, note })
  const projectMenu = projectSource && projectSelect ? { onSelectCard: projectSelect.toggle,
    viewChanges: projectSource.agent ? () => router.push(`${conversationHref}&tab=changes`) : undefined,
    // Deleting is told to the Coordinator by the app itself, once (Maintainer, 13 Nov 2026).
    onRenamed: (title: string) => tell("renamed", title) } : undefined
  const projectCard = projectSource ? { status: projectSource.status, fast: projectSource.fast, select: projectSelect,
    recap: projectSource.status === "stopped" && projectSource.stoppedWithCoordinator ? studioT("studio.projectSettings.window.barStoppedWithCoordinator")
      // n10 D2-1: a verifier says whose work it checks, in place of its own recap.
      : projectSource.verifierOf ? studioT("studio.projectSettings.window.barVerifierFor", { agent: projectSource.verifierOf }) : undefined,
    place: projectSidebarPlaceOf({ source: projectSource, branch, forked: !!input.conversation.forkedFromConversationId }) } : null
  const closed = isSidebarCardClosed(environment, input.workspaceId, input.conversation.id) || projectSource?.closed === true
  // An agent the project list calls working burns too, even between its runs (SPEC-BARA-STANGA "Card").
  const signal = closed ? null : deriveSidebarConversationSignal({ isRunning: input.isRunning || projectSource?.status === "working", isAwaitingApproval: input.isAwaitingApproval,
    attention: readSidebarCardAttention(environment, input.workspaceId, input.conversation.id) })
  const stillWorking = !input.conversation.archived && (input.isRunning || input.isAwaitingApproval || projectSource?.status === "working" || projectSource?.status === "queued")
  const closedToggle = environment.setClosed && !input.conversation.archived
    ? { closed, onToggle: () => { environment.setClosed!(input.workspaceId, input.conversation.id, !closed); tell(closed ? "reopened" : "closed") },
        // f47: snoozing hides the card until tomorrow morning. It is not a close: the
        // Coordinator is not told, so the agent keeps its copy and resumes after a restart
        // (SNOOZE-24n). a card that waits on the person cannot be snoozed.
        onSnooze: !closed && environment.snooze && !sidebarCardNeedsYou(signal) ? () => environment.snooze!(input.workspaceId, input.conversation.id) : undefined } : undefined
  // f47 labels: the coloured dots after the title, and "Label >" in both menus.
  const labels = readSidebarCardLabels(environment, input.workspaceId, input.conversation.id)
  const labelToggle = environment.toggleLabel && !input.conversation.archived
    ? { active: labels, onToggle: (label: CodevalancheStudioConversationLabel) => environment.toggleLabel!(input.workspaceId, input.conversation.id, label) } : undefined

  useEffect(() => {
    setOptimisticReadAt(undefined)
  }, [input.conversation.id, input.conversation.lastActivityId, input.conversation.readAt])

  useEffect(() => {
    if (input.isActive) setIsNavigating(false)
  }, [input.isActive])

  useEffect(() => {
    if (input.remoteReadOnlyPresentation || !input.isRouteActive || !durableUnread) return
    let cancelled = false
    let reading = false

    async function markConversationRead(signal?: AbortSignal) {
      if (reading || document.visibilityState !== "visible" || !document.hasFocus()) return
      if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], dialog[open]')) return
      reading = true
      const now = new Date().toISOString()
      setOptimisticReadAt(now)
      try {
        const read = prepareVisibleRead?.(input.workspaceId, input.conversation.id)
        const confirmation = await mutateConversation({
          workspaceId: input.workspaceId,
          conversationId: input.conversation.id,
          body: { read: true, readActivity: { id: input.conversation.lastActivityId, order: input.conversation.lastActivityOrder } },
          // Chained from the wake slot so an expired slot cancels the PATCH
          // instead of being handed on while it is still in flight (owner
          // review of plan P3). A read-marking PATCH is the one kind that may
          // be cancelled: the next wake issues it again.
          signal,
          listRevision: read?.revision,
        })
        if (read) read.refresh(confirmation)
        else router.refresh()
      } catch {
        reading = false
        if (!cancelled) setOptimisticReadAt(undefined)
      }
    }

    void markConversationRead()
    // ONE WAKE, ONE REFRESH (plan P3, criterion 3). `handleFocus` was
    // registered for `focus` AND `visibilitychange`, so a resume ran it twice
    // and each run is a conversation PATCH followed by `router.refresh()` —
    // which re-renders the whole `/studio` document lane L3 measured at ~190 ms
    // plus ~145 ms of file tree. Two of those, for one resume, on the loopback
    // origin where the browser has six connections to spend. The census at
    // `c0cb79e0e` counted it as the third redundant network call of a wake
    // (`_build/plan-20260912/p3/wake-burst-census.json`).
    // The promise is returned so this read takes, and holds, one of the wake
    // signal's admission slots: a discarded promise frees its slot at once and
    // the ceiling admits everything (see `codevalancheWakeSignal.ts`).
    const unsubscribeWake = subscribeToCodevalancheWake(({ signal }) => markConversationRead(signal))
    return () => {
      cancelled = true
      unsubscribeWake()
    }
  }, [input.conversation.id, input.conversation.lastActivityId, input.conversation.lastActivityOrder, input.isRouteActive, input.workspaceId, input.remoteReadOnlyPresentation, durableUnread, prepareVisibleRead, router])

  const conversation = isPinned === input.conversation.pinned && readAt === input.conversation.readAt
    ? input.conversation
    : { ...input.conversation, pinned: isPinned, readAt }
  // A side chat opens where it lives: its conversation, with the side chat beside it.
  const openTarget = input.sideChatSource ?? conversation
  const conversationHref = buildStudioConversationHref(input.workspaceId, openTarget.id)

  function canHandlePrimaryNavigation(event: MouseEvent<HTMLAnchorElement> | ReactPointerEvent<HTMLAnchorElement>) {
    return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
  }

  function startOptimisticConversationNavigation() {
    if (input.sideChatSource) {
      requestCodevalancheStudioSideChatOpen({ workspaceId: input.workspaceId, sourceConversationId: input.sideChatSource.id, sideChatConversationId: conversation.id })
    }
    if (input.isActive) return
    setIsNavigating(true)
    input.onNavigateConversation?.(openTarget)
  }

  function handleConversationPointerDown(event: ReactPointerEvent<HTMLAnchorElement>) {
    // Defer optimistic navigation until click if it could discard a recording.
    if (!input.isRouteActive && readStudioMixProtection()?.text) return
    if (canHandlePrimaryNavigation(event)) startOptimisticConversationNavigation()
  }

  function handleConversationNavigation(event: MouseEvent<HTMLAnchorElement>) {
    // Inside a project, Ctrl/Shift+click picks the card instead of opening it (SPEC-BARA-STANGA "Selection").
    if (projectSource && projectSelect && event.button === 0 && (event.ctrlKey || event.metaKey || event.shiftKey)) {
      event.preventDefault()
      projectSelect.toggle()
      return
    }
    if (!canHandlePrimaryNavigation(event)
      || (input.isActive && `${window.location.pathname}${window.location.search}` === conversationHref)) return
    event.preventDefault()
    if (input.isRouteActive === false && !mayLeaveStudioConversation()) return
    startOptimisticConversationNavigation()
    // The shell answers true when it switched to this conversation from its
    // own memory and put the URL in place itself; a server navigation on top
    // of that would only re-render what is already on screen.
    if (input.onOpenConversation?.(openTarget)) return
    router.push(conversationHref)
  }

  const pinLabel = studioT(input.favoriteMode ? isPinned ? "studio.boards.removeFavorite" : "studio.boards.addFavorite"
    : isPinned ? "studio.remaining.unpinChat" : "studio.remaining.pinChat")

  async function requestPin(next: boolean, source?: HTMLElement | null) {
    if (!await pin.setPinned(next)) return
    router.refresh()
    requestAnimationFrame(() => {
      if (!source) return
      if (document.activeElement !== source && (source.isConnected || document.activeElement !== document.body)) return
      if (input.boardCard) {
        source.closest("[data-board-card]")?.querySelector<HTMLAnchorElement>("a.cv-tb")?.focus()
        return
      }
      document.querySelector<HTMLAnchorElement>(`[data-codevalanche-sidebar-row="${CSS.escape(conversation.id)}"]`)?.focus()
    })
  }

  const row = <CodevalancheStudioConversationRowView
    onKeyDown={input.remoteReadOnlyPresentation ? undefined : (event) => {
      if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || !(event.target instanceof HTMLElement) || !event.target.hasAttribute("data-codevalanche-sidebar-row")) return
      const action = event.key === "F2" ? "rename" : event.key === "Delete" ? "archive" : null
      if (!action) return
      event.preventDefault()
      event.stopPropagation()
      keyboardActionsRef.current?.(action)
    }}
    presentation={{ homeRow: input.homeRow, boardCard: input.boardCard, sideChatNested: Boolean(input.sideChatSource), conversation, href: conversationHref, tabIndex: rowTabIndex, isActive: input.isActive, isNavigating, isPinned, isUnread,
      isAwaitingApproval: input.isAwaitingApproval, isRunning: input.isRunning, reorderable: input.reorderable, forkLineageTitle, agentDriverId, agentId: agent.agentId,
      signal, branch, modelLabel: agent.modelLabel, ultra: agent.ultra, menuOpen, projectCard, labels,
      onPointerDown: handleConversationPointerDown, onClick: handleConversationNavigation,
      isRouteActive: input.isRouteActive,
      notice: pin.error ? <p role="alert" className="text-platform-caption text-[var(--cv-warning)]">{studioT("studio.conversation.pinFailed")}</p> : null,
      ...(input.remoteReadOnlyPresentation ? {} : {
        keyShortcuts: ["F2 Delete", !conversation.archived ? "Control+Shift+P" : ""].filter(Boolean).join(" "),
        onLinkBlur: (event: ReactFocusEvent<HTMLAnchorElement>) => { if (event.relatedTarget && pinFocusClaim === conversation.id) pinFocusClaim = null },
        onLinkKeyDown: (event: ReactKeyboardEvent<HTMLAnchorElement>) => {
          if (!conversation.archived && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "p") {
            event.preventDefault()
            event.stopPropagation()
            if (!input.boardCard) pinFocusClaim = conversation.id
            void requestPin(!pin.pinned, event.currentTarget)
          }
        },
      }),
      renderLink: input.remoteReadOnlyPresentation || input.boardCard ? undefined : link => <CodevalancheConversationHoverCard conversation={conversation} workspace={input.workspace} branch={branch} modelDriverId={agentDriverId} agentId={agent.agentId}
        updatedLabel={formatConversationUpdatedAt(conversation.updatedAt)} updatedTitle={formatConversationUpdatedAtTitle(conversation.updatedAt)}>{link}</CodevalancheConversationHoverCard>,
      actions: input.remoteReadOnlyPresentation ? null : <div data-testid="conversation-row-menu" className="cv-sbc-acts">
            <Button variant="native" size="unstyled" type="button"
              data-testid={isPinned ? "conversation-row-unpin" : "conversation-row-pin"}
              tabIndex={rowTabIndex}
              onClick={event => void requestPin(!isPinned, event.currentTarget)}
              className="cv-sbc-act"
              title={pinLabel}
              aria-label={pinLabel}
            >
              {input.favoriteMode ? <Star aria-hidden="true" fill={isPinned ? "currentColor" : "none"} /> : isPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
            </Button>
            <CodevalancheConversationOptionsMenu
              rowMenu
              keyboardActionsRef={keyboardActionsRef}
              workspaceId={input.workspaceId}
              workspace={input.workspace}
              conversations={input.conversations}
              conversation={conversation}
              isActive={input.isActive}
              triggerClassName="cv-sbc-act h-6 w-6 rounded-[var(--cv-radius-control)]"
              triggerIconClassName="size-[var(--cv-icon)]"
              triggerTabIndex={rowTabIndex}
              align="end"
              onOpenChange={setMenuOpen}
              closedToggle={closedToggle}
              labels={labelToggle}
              stillWorking={stillWorking}
              project={projectMenu}
              favoriteMode={input.favoriteMode}
              onPinRequest={pinned => requestPin(pinned, document.querySelector<HTMLAnchorElement>(`${input.boardCard ? "[data-board-card] " : ""}[data-codevalanche-sidebar-row="${CSS.escape(conversation.id)}"]`))}
              onReadAtChange={setOptimisticReadAt}
            />
          </div>,
    }} />
  return input.remoteReadOnlyPresentation ? row : (
    <ContextMenu.Root><ContextMenu.Trigger asChild>{row}</ContextMenu.Trigger>
      <CodevalancheConversationOptionsContextMenu
        workspaceId={input.workspaceId}
        workspace={input.workspace}
        conversations={input.conversations}
        conversation={conversation}
        isActive={input.isActive}
        closedToggle={closedToggle}
        labels={labelToggle}
        stillWorking={stillWorking}
        project={projectMenu}
        favoriteMode={input.favoriteMode}
        onPinRequest={pinned => requestPin(pinned, document.querySelector<HTMLAnchorElement>(`${input.boardCard ? "[data-board-card] " : ""}[data-codevalanche-sidebar-row="${CSS.escape(conversation.id)}"]`))}
        onReadAtChange={setOptimisticReadAt}
      />
    </ContextMenu.Root>
  )
}

/**
 * The agent a conversation is on, as a provider driver id.
 *
 * PRECEDENCE, and why. The conversation's composer draft wins: it is what the
 * model picker writes the instant the user chooses a model, so the row agrees
 * with the picker rather than lagging a page load behind it. The server-stamped
 * `conversation.modelId` is the fallback for conversations this device has
 * never opened. When neither exists the answer is null — the conversation has
 * no recorded model, and drawing the workspace default here would put a
 * provider's logo on a row that has never used it.
 *
 * The draft is re-read on the persisted event rather than polled, so switching
 * models updates the row without a timer and without the sidebar reaching into
 * the composer's state.
 */
function useConversationAgent(input: {
  conversation: CodevalancheWorkspaceConversationSummary
  workspaceId: string
  composerDraftStorageSubject?: StudioComposerDraftStorageSubject
}): { driverId: CodevalancheProviderDriverId | null; agentId: string | null; modelLabel: string | null; ultra: boolean; environment: CodevalancheComposerExecutionContext["environment"] | null } {
  const { composerDraftStorageSubject, workspaceId } = input
  const conversationId = input.conversation.id
  const [draft, setDraft] = useState<{ modelId: string | null; connectionId: string | null; effort: string | null; environment: CodevalancheComposerExecutionContext["environment"] | null }>({ modelId: null, connectionId: null, effort: null, environment: null })

  useEffect(() => {
    if (!composerDraftStorageSubject) {
      setDraft({ modelId: null, connectionId: null, effort: null, environment: null })
      return
    }
    const readDraft = () => {
      const stored = readStoredComposerDraftState(
        composerDraftStorageSubject,
        workspaceId,
        conversationId,
        "",
      )
      const next = { modelId: stored?.modelId?.trim() || null, connectionId: stored?.modelChoice?.connectionId ?? null, effort: stored?.reasoningEffort ?? null, environment: stored?.executionContext?.environment ?? null }
      // Every keystroke is announced; one that changes none of these leaves the row alone.
      setDraft((shown) => shown.modelId === next.modelId && shown.connectionId === next.connectionId && shown.effort === next.effort && shown.environment === next.environment ? shown : next)
    }
    readDraft()
    const handlePersisted = (event: Event) => {
      const detail = readCodevalancheStudioComposerDraftPersistedDetail(event)
      if (!detail) return
      if (detail.workspaceId !== workspaceId || detail.conversationId !== conversationId) return
      // The event names the model; the rest of the draft is read again from storage.
      readDraft()
    }
    window.addEventListener(CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT, handlePersisted)
    return () => {
      window.removeEventListener(CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT, handlePersisted)
    }
  }, [composerDraftStorageSubject, workspaceId, conversationId])

  const modelId = draft.modelId || input.conversation.modelId
  const connectionId = draft.connectionId || input.conversation.modelPreference?.modelChoice.connectionId
  const modelLabel = useCodevalancheConversationModelLabel(modelId, connectionId)
  const agentId = useCodevalancheConversationAgentId(connectionId)
  const effort = draft.effort || input.conversation.reasoningEffort
  return {
    driverId: modelId ? resolveCodevalancheModelProviderDriverId(modelId) : null,
    agentId,
    modelLabel: modelLabel ? shortSidebarModelLabel(modelLabel) : null,
    ultra: effort === "ultra",
    environment: draft.environment,
  }
}
