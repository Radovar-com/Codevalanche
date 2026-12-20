"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { Compass, Pin, PinOff, Settings  } from "@/components/ui/icons"
import { CodevalancheStudioProjectSettingsWindow } from "./project-settings/CodevalancheStudioProjectSettingsWindow"
import { Button } from "@/components/ui/button"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { ProjectsCoordinatorSummary } from "@/lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import { isCodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { cn } from "@/lib/utils"
import { CodevalancheConversationOptionsMenu } from "./CodevalancheConversationOptionsMenu"
import { formatConversationUpdatedAt, formatConversationUpdatedAtTitle } from "./codevalancheStudioConversationData"
import { CodevalancheStudioSidebarCardBody, sidebarCardDataAttributes, sidebarCardSignalLabel, useCodevalancheStudioSidebarCardCooling } from "./CodevalancheStudioSidebarCard"
import { deriveSidebarGoalSignal, isCodevalancheStudioMissionClosed, shortSidebarModelLabel } from "./codevalancheStudioSidebarCardModel.ts"
import { useCodevalancheStudioNoAi } from "./codevalancheStudioNoAiSignal.ts"
import { isSidebarCardClosed, useCodevalancheStudioSidebarCardEnvironment } from "./codevalancheStudioSidebarCardContext"
import { useCodevalancheConversationPin } from "./useCodevalancheConversationPin.ts"
import { useCodevalancheStudioMissionClose } from "./CodevalancheStudioMissionClose"

type Workspace = CodevalancheWorkspaceSummary & { coordinatorSummary?: ProjectsCoordinatorSummary }
type CoordinatorMenuActivation =
  | { kind: "closed" }
  | { kind: "trigger" }
  | { kind: "context"; at: { x: number; y: number } }
// Lives on its own so Project settings can open the Coordinator without importing this card (no import cycle).
export { openProjectCoordinatorConversation } from "./codevalancheStudioOpenProjectCoordinator.ts"
/** A goal's card shows the name the person gave it, else the goal itself. */
function coordinatorCardTitle(summary: ProjectsCoordinatorSummary | undefined, conversation: CodevalancheWorkspaceConversationSummary | null) {
  if (conversation?.titleSource === "user" && conversation.title.trim()) return conversation.title.trim()
  return summary?.goal?.trim() || t("studio.coordinator.sidebar.goalFallback")
}

/**
 * A goal (its Lead and every agent the Lead started) as ONE sidebar card, the
 * same card a conversation gets (Maintainer, 31 Oct 2026): title and one state on the
 * first row, branch and the Lead's exact model on the second. A question that
 * waits on the person is a yellow state here and its full text is in the hover
 * title; it is answered in the Lead's window, never blindly from the sidebar.
 */
export function ProjectCoordinatorRow(input: {
  displayModel?: { providerId: string | null; label: string }
  workspace: Workspace; selected: boolean
  /** The Lead's own conversation, when this project's list has been read. */
  conversation?: CodevalancheWorkspaceConversationSummary | null
  conversations?: CodevalancheWorkspaceConversationSummary[]
  onOpen(conversationId: string, requestEventRef?: string): void
  onOpenModel?(): void
  onError?(message: string | null): void
}) {
  const router = useRouter(), summary = input.workspace.coordinatorSummary
  const environment = useCodevalancheStudioSidebarCardEnvironment()
  const [menu, setMenu] = useState<CoordinatorMenuActivation>({ kind: "closed" }), [settingsOpen, setSettingsOpen] = useState(false)
  const menuOpen = menu.kind !== "closed"
  const menuAt = menu.kind === "context" ? menu.at : null
  const conversationId = summary?.coordinatorConversationId || null
  const conversation = input.conversation ?? null
  const pin = useCodevalancheConversationPin({ workspaceId: input.workspace.id, conversationId: conversationId ?? "", pinned: !!conversation?.pinned })
  const noAi = useCodevalancheStudioNoAi()
  const signal = deriveSidebarGoalSignal(summary, { noAi })
  const working = signal?.kind === "working" || signal?.kind === "progress"
  const cooling = useCodevalancheStudioSidebarCardCooling(working)
  const missionClose = useCodevalancheStudioMissionClose({ workspaceId: input.workspace.id, title: coordinatorCardTitle(summary, input.conversation ?? null),
    closed: isCodevalancheStudioMissionClosed(summary), onClosed: () => router.refresh() })
  if (!summary || !conversationId) return null
  const closed = isSidebarCardClosed(environment, input.workspace.id, conversationId)
  const active = summary.lifecycle === "active"
  const model = input.displayModel ?? { providerId: summary.providerId, label: summary.modelLabel ?? "" }
  const provider = model.providerId && isCodevalancheProviderDriverId(model.providerId) ? model.providerId : null
  const title = coordinatorCardTitle(summary, conversation)
  const attentionText = active && summary.waitingCount > 0 ? summary.oldestAttention?.label ?? "" : ""
  const hoverTitle = [summary.goal ? summary.goal : title, signal ? sidebarCardSignalLabel(signal) : null, attentionText].filter(Boolean).join("\n")
  function handleMenuOpenChange(open: boolean) {
    setMenu((current) => {
      if (!open) return current.kind === "closed" ? current : { kind: "closed" }
      return current.kind === "closed" ? { kind: "trigger" } : current
    })
  }
  async function togglePin() {
    if (await pin.setPinned(!pin.pinned)) router.refresh()
  }
  // SPEC-BARA-STANGA "Menus": no model change or goal rename here; settings open on the Coordinator tab.
  const coordinatorMenu = { settings: <DropdownMenuItem data-testid="coordinator-menu-settings" onSelect={() => setSettingsOpen(true)}>
    <Settings className="size-[var(--cv-icon)]" />{t("studio.projectSettings.window.coordinatorSettings")}
  </DropdownMenuItem>, stop: missionClose.item }
  const open = () => input.onOpen(conversationId)
  return <div data-testid="project-coordinator-row" data-workspace-id={input.workspace.id}
    className="cv-sbc-wrap cv-sbc-wrap--coordinator" data-menu-open={menuOpen || undefined}
    onContextMenu={conversation ? event => { event.preventDefault(); setMenu({ kind: "context", at: { x: event.clientX, y: event.clientY } }) } : undefined}>
    <Button variant="native" size="unstyled" type="button" data-testid="coordinator-card" onClick={open}
      aria-label={t("studio.coordinator.openFor", { name: input.workspace.name })} title={hoverTitle || undefined}
      {...sidebarCardDataAttributes({ selected: input.selected, signal, cooling })}
      data-coordinator-lifecycle={summary.lifecycle}
      data-card-role="coordinator"
      className={cn("cv-sbc w-full", PLATFORM_FOCUS_RING_INSET_CLASS)}>
      {/* SPEC-BARA-STANGA "Coordinator card": compass + "Coordinator", its state on the right, the recap on up to
          2 lines, then the model's icon and name; no goal title, no effort, no branch. The goal is in the hover text. */}
      <CodevalancheStudioSidebarCardBody title={t("studio.coordinator.title")} signal={signal} cooling={cooling}
        leading={<Compass aria-hidden="true" className="cv-sbc-coordinator-icon" data-testid="coordinator-card-icon" />}
        recap={conversation?.lastReplyRecap ?? null} twoLineRecap
        time={summary.lastActivityAt ? { label: formatConversationUpdatedAt(summary.lastActivityAt), dateTime: summary.lastActivityAt,
          title: formatConversationUpdatedAtTitle(summary.lastActivityAt) } : null}
        model={model.label ? { provider, label: shortSidebarModelLabel(model.label) } : null} />
    </Button>
    {conversation ? <div className="cv-sbc-acts">
      <Button variant="native" size="unstyled" type="button" className="cv-sbc-act" data-testid="coordinator-card-pin"
        onClick={() => void togglePin()}
        title={t(pin.pinned ? "studio.coordinator.sidebar.unpinGoal" : "studio.coordinator.sidebar.pinGoal")}
        aria-label={t(pin.pinned ? "studio.coordinator.sidebar.unpinGoal" : "studio.coordinator.sidebar.pinGoal")}>
        {pin.pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
      </Button>
      <CodevalancheConversationOptionsMenu workspaceId={input.workspace.id} workspace={input.workspace}
        conversations={input.conversations ?? [conversation]} conversation={{ ...conversation, pinned: pin.pinned }}
        open={menuOpen} openAt={menuAt} onOpenChange={handleMenuOpenChange}
        triggerClassName="cv-sbc-act h-6 w-6 rounded-[var(--cv-radius-control)]" triggerIconClassName="size-[var(--cv-icon)]"
        triggerLabel={t("studio.coordinator.sidebar.goalOptions", { name: title })} align="end"
        onPinRequest={async pinned => { if (await pin.setPinned(pinned)) router.refresh() }}
        closedToggle={environment.setClosed ? { closed, onToggle: () => environment.setClosed!(input.workspace.id, conversationId, !closed) } : undefined}
        goal={{ items: null, coordinator: coordinatorMenu }} />
    </div> : null}
    {missionClose.dialog}
    {settingsOpen ? <CodevalancheStudioProjectSettingsWindow open onOpenChange={setSettingsOpen} initialTab="coordinator"
      workspace={{ id: input.workspace.id, name: input.workspace.name, rootDir: input.workspace.rootDir ?? null, coordinatorSummary: summary }} /> : null}
  </div>
}
