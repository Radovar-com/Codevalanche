import type { CSSProperties } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import {
  DRAFT_WORKSPACE_CONVERSATION_ID,
  isDraftWorkspaceConversationId,
  type CodevalancheWorkspaceConversationSummary,
} from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { displayCodevalancheStudioConversationTitle } from "./codevalancheStudioConversationTitleDisplay"
import { resolveCodevalancheStudioSettingsWorkspace } from "./codevalancheStudioSettingsScope"
import { resolveTasksHomeWorkspace } from "./codevalancheStudioSidebarOrganizerModel"
import { codevalancheStudioUnofferedPaneKinds, isCodevalancheStudioDraftWithoutFolder } from "./codevalancheStudioSideChatAvailability"
import type { CodevalancheStudioShellProps } from "./codevalancheStudioShellProps"

type StudioShellWorkspace = CodevalancheStudioShellProps["workspaces"][number]

export function projectCodevalancheStudioShellSelection({
  selected, selectedWorkspace, startRailWorkspace, workspaces,
}: {
  selected: CodevalancheStudioShellProps["selected"]
  selectedWorkspace: StudioShellWorkspace | null
  startRailWorkspace: StudioShellWorkspace | null
  workspaces: CodevalancheStudioShellProps["workspaces"]
}) {
  const settingsWorkspace = resolveCodevalancheStudioSettingsWorkspace({
    selectedWorkspace, startRailWorkspace, workspaces,
  })
  const selectedPath = selected?.selectedPath || null
  const filesPanelSelectedPath = selected?.selectedPathRequested ? selectedPath : null
  const selectedConversationId = selected?.selectedConversationId || DRAFT_WORKSPACE_CONVERSATION_ID
  const conversationSummaries = selected?.conversationSummaries || []
  const selectedConversationArchived = selected?.selectedConversationArchived === true

  return {
    settingsWorkspace, selectedPath, filesPanelSelectedPath,
    selectedConversationId, conversationSummaries, selectedConversationArchived,
  }
}

export function projectCodevalancheStudioShellConversation({
  activePendingConversationNavigation, activePendingWorkspaceNavigation,
  effectiveSelectedConversationId, conversationSummaries, selectedConversationId, routePending,
  selectedWorkspace, workspaces, rememberedTasksHomeWorkspaceId,
}: {
  activePendingConversationNavigation: { title: string } | null
  activePendingWorkspaceNavigation: { workspaceId: string } | null
  effectiveSelectedConversationId: string
  selectedConversationId: string
  conversationSummaries: readonly CodevalancheWorkspaceConversationSummary[]
  routePending: boolean
  selectedWorkspace: StudioShellWorkspace | null
  workspaces: CodevalancheStudioShellProps["workspaces"]
  rememberedTasksHomeWorkspaceId: string | null
}) {
  const isDraftConversation = isDraftWorkspaceConversationId(effectiveSelectedConversationId)
  const selectedConversation = isDraftConversation
    ? null
    : conversationSummaries.find((conversation) => conversation.id === effectiveSelectedConversationId)
      || conversationSummaries[0]
      || null
  const selectedConversationTitle = activePendingConversationNavigation?.title ||
    (isDraftConversation ? studioT("studio.core.newConversation") : displayCodevalancheStudioConversationTitle(selectedConversation?.title || ""))
  const isOpeningConversation = Boolean(activePendingConversationNavigation)
  const isOpeningWorkspace = Boolean(activePendingWorkspaceNavigation) || routePending
  const conversationDetailBlendStyle = !isDraftConversation
    ? ({ "--codevalanche-studio-app-bg": "var(--codevalanche-studio-sidebar-bg)" } as CSSProperties)
    : undefined
  // The tab keeps the settled conversation ID while the header previews the incoming title.
  const taskTabConversationTitle = activePendingConversationNavigation
    ? displayCodevalancheStudioConversationTitle(conversationSummaries.find((row) => row.id === selectedConversationId)?.title || "")
    : selectedConversationTitle
  const unofferedKinds = codevalancheStudioUnofferedPaneKinds(conversationSummaries.find((row) => row.id === selectedConversationId), {
    draftWithoutFolder: isCodevalancheStudioDraftWithoutFolder({
      isDraftConversation,
      workspace: selectedWorkspace,
      tasksHomeWorkspaceId: selectedWorkspace ? resolveTasksHomeWorkspace(workspaces, rememberedTasksHomeWorkspaceId)?.id : null,
    }),
  })

  return {
    isDraftConversation, selectedConversation, selectedConversationTitle, taskTabConversationTitle,
    isOpeningConversation, isOpeningWorkspace, conversationDetailBlendStyle, unofferedKinds,
  }
}
