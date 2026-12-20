"use client"

import { useEffect, useState } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { CodevalancheStudioNewHubDialog } from "./CodevalancheStudioNewHubDialog"
import { holdCodevalancheStudioNewProjectWindow } from "./codevalancheStudioNewProjectDoor"
import { openCodevalancheStudioBoardProject } from "./codevalancheStudioHomeBoardsStore.ts"
import type { StudioComposerDraftStorageSubject } from "./containers/studioComposerDraftStorage.ts"

export const CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT = "codevalanche:studio-project-created"

/**
 * Mounts the one "New project" dialog at the Shell root so every door (Home
 * boards, Composer shelf, Open page, Fresh profile / Empty state, collapsed
 * sidebar) opens the exact same window instead of falling back to an OS folder
 * picker when the sidebar is unmounted.
 */
export function CodevalancheStudioNewProjectHost(input: {
  subject: StudioComposerDraftStorageSubject | undefined
  onNavigateWorkspace: (navigation: {
    workspaceId: string
    workspaceName: string
    conversationId: string
    conversationTitle: string
  }) => void
  router: { push: (href: string) => void; refresh: () => void }
}) {
  const [open, setOpen] = useState(false)
  useEffect(() => holdCodevalancheStudioNewProjectWindow(() => setOpen(true)), [])
  return (
    <CodevalancheStudioNewHubDialog
      variant="project"
      open={open}
      onOpenChange={setOpen}
      subject={input.subject}
      openCoordinator={(workspaceId, signal) =>
        import("./ProjectCoordinatorRow").then((module) => module.openProjectCoordinatorConversation(workspaceId, signal))}
      onCreated={(created) => {
        window.dispatchEvent(new Event(CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT))
        openCodevalancheStudioBoardProject(created.workspaceId)
        input.onNavigateWorkspace({
          workspaceId: created.workspaceId,
          workspaceName: created.name,
          conversationId: created.conversationId,
          conversationTitle: studioT(
            created.conversationId === DRAFT_WORKSPACE_CONVERSATION_ID
              ? "studio.core.newConversation"
              : "studio.coordinator.title",
          ),
        })
        input.router.push(created.href)
        input.router.refresh()
      }}
    />
  )
}
